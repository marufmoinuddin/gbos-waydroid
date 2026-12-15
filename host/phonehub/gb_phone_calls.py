"""Phone calls over Bluetooth hands-free (HFP), through PipeWire's org.pipewire.Telephony service.

When the phone is connected to this PC over Bluetooth, gb-phone-bridge hands the call banner's buttons to this module
first: Answer / Decline / Hang up go to the phone as Bluetooth hands-free commands, which work whatever the Wi-Fi link
is doing (MEASURED 2026-12-11: once the phone used Bluetooth for calls its Wi-Fi link to the PCs dropped mid-call, and
Hang up from the banner was lost). Without a Bluetooth call to act on, the bridge falls back to the phone link.

The call's sound follows where it was answered. This PC refuses the phone's call audio (RejectSCO) unless the call was
answered here, so a call answered on the phone stays on the phone; answered from the banner it plays on this PC's
speakers and mic (WirePlumber links the hands-free nodes by itself). "Talk here" on the banner of a call that is already
up on the phone moves it to this PC. When the phone has no calls left, refusing is switched back on.

Needs PipeWire with native HFP and its Telephony service (PipeWire 1.4 / WirePlumber 0.5 or later); without it every
method returns False and the bridge uses the phone link as before.
"""
import threading
import time

from gi.repository import Gio, GLib

SERVICE = "org.pipewire.Telephony"
ROOT = "/org/pipewire/Telephony"
OM = "org.freedesktop.DBus.ObjectManager"
PROPS = "org.freedesktop.DBus.Properties"
AG = "org.pipewire.Telephony.AudioGateway1"
TRANSPORT = "org.pipewire.Telephony.AudioGatewayTransport1"
CALL = "org.pipewire.Telephony.Call1"

BLUEZ = "org.bluez"
DEVICE = "org.bluez.Device1"
ADAPTER = "org.bluez.Adapter1"
HFP_AG_UUID = "0000111f-0000-1000-8000-00805f9b34fb"     # a phone's side of hands-free
AGENT_PATH = "/org/gbos/PairAgent"
AGENT_XML = """<node><interface name="org.bluez.Agent1">
<method name="Release"/>
<method name="RequestPinCode"><arg type="o" direction="in"/><arg type="s" direction="out"/></method>
<method name="DisplayPinCode"><arg type="o" direction="in"/><arg type="s" direction="in"/></method>
<method name="RequestPasskey"><arg type="o" direction="in"/><arg type="u" direction="out"/></method>
<method name="DisplayPasskey"><arg type="o" direction="in"/><arg type="u" direction="in"/><arg type="q" direction="in"/></method>
<method name="RequestConfirmation"><arg type="o" direction="in"/><arg type="u" direction="in"/></method>
<method name="RequestAuthorization"><arg type="o" direction="in"/></method>
<method name="AuthorizeService"><arg type="o" direction="in"/><arg type="s" direction="in"/></method>
<method name="Cancel"/>
</interface></node>"""
NOTIF = "org.freedesktop.Notifications"
CONFIRM_WAIT_S = 120      # how long the person has to compare the code on both screens

DIAL_GRACE_S = 10     # a number just dialled from here: how long its call may take to show up before we give up on it
RINGING = ("incoming", "waiting")
UP = ("active", "dialing", "alerting", "held")


class Progress:
    """One banner that is rewritten as a re-pair moves along (so the person is never left guessing what to do)."""

    def __init__(self, bus):
        self.bus, self.nid = bus, 0

    def show(self, text, seconds=0):
        try:
            self.nid = self.bus.call_sync(
                NOTIF, "/org/freedesktop/Notifications", NOTIF, "Notify",
                GLib.Variant("(susssasa{sv}i)", ("GBOS", self.nid, "bluetooth-symbolic", "Pairing with your phone", text,
                                                 [], {"urgency": GLib.Variant("y", 1)}, seconds * 1000 if seconds else -1)),
                GLib.VariantType("(u)"), Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
        except GLib.Error:
            pass


class PairAgent:
    """Answers BlueZ's "confirm this pairing code" while the dialer connects a phone whose saved key no longer matches.

    It exists only for the length of one connect, answers only for the phone being connected, and never accepts by
    itself: the 6-digit code goes up as a notification with Accept / Cancel, and no answer in CONFIRM_WAIT_S is a No."""

    def __init__(self, system, session, log, progress=None):
        self.system, self.session, self.log = system, session, log
        self.progress = progress or (lambda _t: None)
        self.devices = set()       # device paths this connect is for
        self.pending = None        # (callback(yes), notification id, timer) of the question on screen
        self.reg = None
        self.sub = None
        self.node = Gio.DBusNodeInfo.new_for_xml(AGENT_XML)

    def start(self, devices):
        self.devices = set(devices)
        try:
            self.reg = self.system.register_object(AGENT_PATH, self.node.interfaces[0], self._method_call, None, None)
            self.sub = [self.session.signal_subscribe(NOTIF, NOTIF, sig, "/org/freedesktop/Notifications", None,
                                                      Gio.DBusSignalFlags.NONE, self._on_notif)
                        for sig in ("ActionInvoked", "NotificationClosed")]
            for method, args in (("RegisterAgent", GLib.Variant("(os)", (AGENT_PATH, "DisplayYesNo"))),
                                 ("RequestDefaultAgent", GLib.Variant("(o)", (AGENT_PATH,)))):
                self.system.call_sync(BLUEZ, "/org/bluez", "org.bluez.AgentManager1", method, args, None,
                                      Gio.DBusCallFlags.NONE, 5000, None)
            return True
        except (GLib.Error, TypeError) as e:
            self.log(f"bluetooth: pairing prompt unavailable: {getattr(e, 'message', e)}")
            self.stop()
            return False

    def stop(self):
        self._answer(False)
        try:
            self.system.call_sync(BLUEZ, "/org/bluez", "org.bluez.AgentManager1", "UnregisterAgent",
                                  GLib.Variant("(o)", (AGENT_PATH,)), None, Gio.DBusCallFlags.NONE, 3000, None)
        except GLib.Error:
            pass
        for s in self.sub or []:
            self.session.signal_unsubscribe(s)
        self.sub = None
        if self.reg:
            self.system.unregister_object(self.reg)
            self.reg = None
        self.devices = set()

    # ---- BlueZ asks
    def _method_call(self, _conn, _sender, _path, _iface, method, params, inv):
        args = params.unpack()
        dev = args[0] if args and isinstance(args[0], str) else ""
        if method in ("Release", "DisplayPinCode", "DisplayPasskey"):
            inv.return_value(None)
        elif method == "Cancel":
            self._answer(False, reply=False)
            inv.return_value(None)
        elif dev not in self.devices:
            inv.return_dbus_error("org.bluez.Error.Rejected", "not the phone being connected")
        elif method == "AuthorizeService":      # a paired phone being connected on purpose, from here
            inv.return_value(None)
        elif method in ("RequestConfirmation", "RequestAuthorization"):
            self._ask(inv, args[1] if method == "RequestConfirmation" else None)
        else:                                   # a PIN or passkey typed here: not supported
            inv.return_dbus_error("org.bluez.Error.Rejected", "not supported")

    def _ask(self, inv, passkey):
        body = ("Your phone is showing a pairing request too. Check that the code is the same on both, then accept "
                f"on both. Accept the request on your phone as well.\n\nCode: {passkey:06d}" if passkey is not None
                else "Accept the pairing request on your phone as well as here.")

        def done(yes):
            if yes:
                inv.return_value(None)
            else:
                inv.return_dbus_error("org.bluez.Error.Rejected", "declined")
        if not self._show("Pair with your phone again", body, "Accept", done):
            inv.return_dbus_error("org.bluez.Error.Rejected", "no prompt")

    def question(self, title, body, yes_label, wait_s=CONFIRM_WAIT_S):
        """Ask the person something and wait (on the caller's thread, never the main loop). True only on `yes_label`."""
        got = threading.Event()
        result = []

        def done(yes):
            result.append(bool(yes))
            got.set()
        if not self._show(title, body, yes_label, done):
            return False
        got.wait(wait_s + 5)
        return bool(result and result[0])

    def _show(self, title, body, yes_label, done):
        self._answer(False)
        try:
            nid = self.session.call_sync(
                NOTIF, "/org/freedesktop/Notifications", NOTIF, "Notify",
                GLib.Variant("(susssasa{sv}i)", ("GBOS", 0, "bluetooth-symbolic", title, body,
                                                 ["accept", yes_label, "cancel", "Cancel"],
                                                 {"urgency": GLib.Variant("y", 2), "resident": GLib.Variant("b", True)},
                                                 -1)),
                GLib.VariantType("(u)"), Gio.DBusCallFlags.NONE, 5000, None).unpack()[0]
        except GLib.Error as e:
            self.log(f"bluetooth: could not show the pairing prompt: {e.message}")
            return False
        timer = GLib.timeout_source_new_seconds(CONFIRM_WAIT_S)
        timer.set_callback(lambda *_: self._answer(False) and False)
        timer.attach(None)
        self.pending = (done, nid, timer)
        return True

    def _on_notif(self, _c, _s, _p, _i, sig, params, *_):
        if not self.pending:
            return
        args = params.unpack()
        if args[0] != self.pending[1]:
            return
        if sig == "ActionInvoked":
            self._answer(args[1] == "accept")
        else:
            self._answer(False)

    def _answer(self, yes, reply=True):
        if not self.pending:
            return
        done, nid, timer = self.pending
        self.pending = None
        timer.destroy()
        if reply:
            done(yes)
        try:
            self.session.call_sync(NOTIF, "/org/freedesktop/Notifications", NOTIF, "CloseNotification",
                                   GLib.Variant("(u)", (nid,)), None, Gio.DBusCallFlags.NONE, 2000, None)
        except GLib.Error:
            pass
        self.log(f"bluetooth: pairing code {'accepted' if yes else 'not accepted'} here")


REPAIRING = ("Your phone needs to be paired again. Answer the notification, then open the dialer again "
             "once it says the phone is paired.")


class HfpCalls:
    def __init__(self, bus, log, on_talk_here_changed=None, on_calls_changed=None):
        self.bus = bus
        self.log = log
        self.here = set()          # audio gateways (phones) whose current call was answered or moved to this PC
        # The phone's call notification and the Bluetooth call state change separately, in either order; whoever draws
        # the banner is told when "Talk here" should appear or go, or the call's sound arrives here or leaves.
        self.on_talk_here_changed = on_talk_here_changed
        self.offered = (False, False)    # (Talk here offered, the call's sound is here) when last drawn
        self.on_calls_changed = on_calls_changed     # any change at all (the Phone Hub menu's call section)
        self.dialled = {}          # audio gateway -> when a number was dialled there from this PC (monotonic)
        self._connecting = threading.Lock()
        self._repairing = False        # a re-pair is waiting on the person; calls are not connected meanwhile
        self._no_repair_until = 0      # after a No (or no answer) to "Pair again?", not asked again for a while
        try:        # taken here, on the main loop, so BlueZ's questions to the pairing agent are answered there
            self.system = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        except GLib.Error:
            self.system = None
        for sig, iface in (("InterfacesAdded", OM), ("InterfacesRemoved", OM), ("PropertiesChanged", PROPS)):
            bus.signal_subscribe(SERVICE, iface, sig, None, None, Gio.DBusSignalFlags.NONE, self._on_change)
        GLib.idle_add(self._settle)

    # ---- reading the service
    def _managed(self, path):
        try:
            r = self.bus.call_sync(SERVICE, path, OM, "GetManagedObjects", None,
                                   GLib.VariantType("(a{oa{sa{sv}}})"), Gio.DBusCallFlags.NONE, 3000, None)
            return r.unpack()[0]
        except GLib.Error:
            return {}               # no Telephony service, or no phone connected

    def _objects(self):
        # The root lists the phones (audio gateways); each phone is an object manager of its own for its calls
        # (MEASURED 2026-12-12, PipeWire 1.4.2: /org/pipewire/Telephony/ag1/call1 only under ag1).
        objs = self._managed(ROOT)
        for ag in [p for p, ifs in objs.items() if AG in ifs]:
            objs.update(self._managed(ag))
        return objs

    @staticmethod
    def _owner(path, objs, iface):
        """The object with `iface` that `path` belongs to: itself or its nearest parent."""
        p = path
        while p and p != "/":
            if iface in objs.get(p, {}):
                return p
            p = p.rsplit("/", 1)[0]
        return None

    def _transports(self, objs, ag=None):
        return [p for p, ifs in objs.items() if TRANSPORT in ifs and (ag is None or p == ag or p.startswith(ag + "/")
                                                                      or ag.startswith(p + "/"))]

    def _calls(self, objs, states):
        found = [(p, ifs[CALL]) for p, ifs in objs.items() if CALL in ifs and ifs[CALL].get("State") in states]
        found.sort(key=lambda c: states.index(c[1].get("State")))      # the first-listed state wins
        return found

    def available(self):
        return any(AG in ifs for ifs in self._objects().values())

    def address(self):
        """The Bluetooth address of the (first) phone connected for calls, or None."""
        for _p, ifs in sorted(self._objects().items()):
            if AG in ifs and ifs[AG].get("Address"):
                return ifs[AG]["Address"]
        return None

    # ---- connecting (blocks for seconds: never call it on the main loop)
    def connect_phone(self):
        """Connect a paired phone for calls if none is. Returns "" once calls work, else what to tell the person.
        Only the hands-free profile is asked for: connecting everything would bring the phone's music here too."""
        with self._connecting:
            if self.available():
                return ""
            if self._repairing:
                return REPAIRING
            try:
                return self._connect()
            except GLib.Error as e:
                self.log(f"bluetooth: could not look for the phone: {e.message}")
                return "Bluetooth is not available on this PC."

    def _connect(self):
        system = self.system or Gio.bus_get_sync(Gio.BusType.SYSTEM, None)

        def call(path, iface, method, args, seconds):
            return system.call_sync(BLUEZ, path, iface, method, args, None, Gio.DBusCallFlags.NONE, seconds * 1000, None)

        objs = call("/", OM, "GetManagedObjects", None, 5).unpack()[0]
        phones = [(p, ifs[DEVICE]) for p, ifs in objs.items() if DEVICE in ifs and ifs[DEVICE].get("Paired")
                  and HFP_AG_UUID in ifs[DEVICE].get("UUIDs", [])]
        if not phones:
            return "Pair your phone with this PC in Settings → Bluetooth first."
        phones.sort(key=lambda d: (not d[1].get("Connected"), d[1].get("Icon") != "phone", d[0]))
        for adapter in {d["Adapter"] for _p, d in phones}:
            if not objs.get(adapter, {}).get(ADAPTER, {}).get("Powered"):
                try:
                    call(adapter, PROPS, "Set", GLib.Variant("(ssv)", (ADAPTER, "Powered", GLib.Variant("b", True))), 10)
                    self.log("bluetooth: switched on for a call")
                    time.sleep(1)
                except GLib.Error as e:
                    self.log(f"bluetooth: could not be switched on: {e.message}")
                    return "Bluetooth is off on this PC."
        self._progress = Progress(self.bus)
        agent = PairAgent(system, self.bus, self.log, self._progress.show) if self.system else None
        if agent and not agent.start([p for p, _d in phones]):
            agent = None
        self._owns_agent = False
        try:
            return self._connect_phones(call, phones, agent)
        finally:
            if agent and not self._owns_agent:
                agent.stop()

    def _repair(self, call, path, dev, agent):
        """The phone and this PC no longer agree on a pairing (the phone refused, or the saved key is missing). With the
        person's yes: forget it here, find the phone again, pair afresh through `agent` (the code is compared on both
        screens). Returns the phone's new device path, or an error message to show."""
        addr, adapter = dev.get("Address", ""), dev["Adapter"]
        if not agent.question(
                "Pair with your phone again?",
                "This PC and your phone no longer agree on their Bluetooth pairing. Pairing again forgets the old one "
                "here. Open Bluetooth settings on your phone and keep that screen open, then press Pair again.",
                "Pair again"):
            self._no_repair_until = time.monotonic() + 600
            return "The pairing with your phone is out of date. Pair again when asked, or connect it in Settings → Bluetooth."
        self.log("bluetooth: renewing the phone's pairing")
        agent.progress("Looking for your phone. Keep Bluetooth settings open on it.")
        try:
            call(adapter, "org.bluez.Adapter1", "RemoveDevice", GLib.Variant("(o)", (path,)), 10)
            call(adapter, ADAPTER, "StartDiscovery", None, 10)
        except GLib.Error as e:
            self.log(f"bluetooth: could not start the re-pair: {e.message}")
            return "Bluetooth could not start pairing. Connect the phone in Settings → Bluetooth."
        new = None
        try:
            for _ in range(60):
                objs = call("/", OM, "GetManagedObjects", None, 5).unpack()[0]
                new = next((p for p, ifs in objs.items()
                            if ifs.get(DEVICE, {}).get("Address") == addr and ifs[DEVICE].get("Adapter") == adapter), None)
                if new:
                    break
                time.sleep(1)
        finally:
            try:
                call(adapter, ADAPTER, "StopDiscovery", None, 5)
            except GLib.Error:
                pass
        if not new:
            return "Your phone was not found. Open Bluetooth settings on the phone, keep it open, and try again."
        agent.devices.add(new)
        agent.progress("Found your phone. A pairing request is coming: accept it on the phone, and the code here.")
        try:
            call(new, DEVICE, "Pair", None, 150)
            call(new, PROPS, "Set", GLib.Variant("(ssv)", (DEVICE, "Trusted", GLib.Variant("b", True))), 5)
        except GLib.Error as e:
            self.log(f"bluetooth: pairing again failed: {e.message}")
            return "Pairing with the phone was not completed."
        self.log("bluetooth: phone paired again")
        return new

    def _repair_task(self, call, path, dev, agent):
        try:
            new = self._repair(call, path, dev, agent)
            if new.startswith("/"):
                try:
                    call(new, DEVICE, "ConnectProfile", GLib.Variant("(s)", (HFP_AG_UUID,)), 60)
                except GLib.Error as e:
                    if not any(k in e.message for k in ("AlreadyConnected", "InProgress", "Already Connected")):
                        self.log(f"bluetooth: the phone did not connect after pairing: {e.message}")
                        new = "Paired, but the phone did not connect for calls. Try Call again."
                if new.startswith("/"):
                    new = "Your phone is paired again."
            self.log(f"bluetooth: re-pair finished: {new}")
            self._progress.show(new, 10)
        except Exception as e:      # never leave the dialer waiting on a flag
            self.log(f"bluetooth: re-pair failed: {e}")
        finally:
            agent.stop()
            self._repairing = False

    def _connect_phones(self, call, phones, agent):
        stale_key = False
        offered = False
        for path, dev in phones:
            try:
                # long enough for a person to compare a pairing code on both screens when the saved key is stale
                call(path, DEVICE, "ConnectProfile", GLib.Variant("(s)", (HFP_AG_UUID,)), 150 if agent else 30)
            except GLib.Error as e:
                if not any(k in e.message for k in ("AlreadyConnected", "InProgress", "Already Connected")):
                    self.log(f"bluetooth: the phone did not connect: {e.message}")
                    broken = any(k in e.message for k in ("key-missing", "connection-refused", "authentication"))
                    stale_key = stale_key or broken
                    if broken and agent and not offered and time.monotonic() >= self._no_repair_until:
                        offered = True
                        # The question is a notification, and the dialer (a modal window) would keep it from being
                        # clicked: so answer the dialer now, with its window closing, and carry on in the background.
                        self._repairing = self._owns_agent = True
                        threading.Thread(target=self._repair_task, args=(call, path, dev, agent), daemon=True).start()
                        return REPAIRING
                    else:
                        continue
            for _ in range(32):            # the call service shows the phone a moment after the link is up
                if self.available():
                    self.log("bluetooth: phone connected for calls")
                    return ""
                time.sleep(0.25)
            return "The phone connected, but not for calls. Allow Phone calls for this PC in its Bluetooth settings."
        if stale_key:                  # the phone holds another key for this adapter's address (GBOS paired with it)
            return "The pairing with your phone is out of date and was not renewed. Try again, or connect it once in Settings → Bluetooth."
        return "Your phone did not answer. Check that its Bluetooth is on and it is nearby."

    def info(self):
        """The phone's calls as the Phone Hub menu shows them: [{id, state, number, name, sound: "pc"|"phone"}]."""
        objs = self._objects()
        out = []
        for path, props in self._calls(objs, RINGING + UP):
            ag = self._owner(path, objs, AG) or path.rsplit("/", 1)[0]
            out.append({"id": path, "state": props.get("State", ""), "number": props.get("LineIdentification", ""),
                        "name": props.get("Name", ""),
                        "sound": "pc" if (ag in self.here or self._audio_here(objs, ag)) else "phone"})
        return out

    # ---- acting
    def _invoke(self, path, iface, method, args=None):
        try:
            self.bus.call_sync(SERVICE, path, iface, method, args, None, Gio.DBusCallFlags.NONE, 5000, None)
            return True
        except GLib.Error as e:
            self.log(f"bluetooth call: {method} on {path.rsplit('/', 1)[-1]} failed: {e.message}")
            return False

    def _reject_sco(self, objs, ag, reject):
        for t in self._transports(objs, ag):
            if objs[t][TRANSPORT].get("RejectSCO") == reject:
                continue
            try:
                self.bus.call_sync(SERVICE, t, PROPS, "Set",
                                   GLib.Variant("(ssv)", (TRANSPORT, "RejectSCO", GLib.Variant("b", reject))),
                                   None, Gio.DBusCallFlags.NONE, 3000, None)
            except GLib.Error as e:
                self.log(f"bluetooth call: RejectSCO={reject} failed: {e.message}")

    def _audio_here(self, objs, ag):
        return any(objs[t][TRANSPORT].get("State") in ("active", "pending") for t in self._transports(objs, ag))

    def _take_audio(self, objs, ag):
        """Accept the phone's call audio, and ask for it if the phone does not send it within a moment."""
        self.here.add(ag)
        self._reject_sco(objs, ag, False)

        def ask():
            cur = self._objects()
            up = any(self._owner(p, cur, AG) == ag for p, _ in self._calls(cur, UP))
            for t in self._transports(cur, ag):
                if up and cur[t][TRANSPORT].get("State") == "idle":
                    self._invoke(t, TRANSPORT, "Activate")
            return False
        GLib.timeout_add(1500, ask)

    def act(self, action):
        """A call banner button. True if it went to the phone over Bluetooth; False means there was no Bluetooth call
        to act on (or it failed), and the caller should use the phone link instead."""
        objs = self._objects()
        if action == "answer":
            calls = self._calls(objs, RINGING)
            if not calls:
                return False
            path, props = calls[0]
            ag = self._owner(path, objs, AG) or path.rsplit("/", 1)[0]
            # Answer first, then accept the audio. MEASURED 2026-12-12: accepting it while the call still rang let the
            # phone open its audio link for the ringtone, and the Answer sent during that failed ("Method call failed").
            # The audio is wanted here even if Answer fails: the bridge then answers over the phone link instead.
            self.here.add(ag)
            if props.get("State") == "waiting":
                ok = self._invoke(ag, AG, "HoldAndAnswer")   # a second call: keep the first one on hold
            else:
                ok = self._invoke(path, CALL, "Answer")
            self._take_audio(self._objects(), ag)
            return ok
        if action == "decline":
            calls = self._calls(objs, RINGING)
            return bool(calls) and self._invoke(calls[0][0], CALL, "Hangup")
        if action == "hangup":
            calls = self._calls(objs, UP)
            return bool(calls) and self._invoke(calls[0][0], CALL, "Hangup")
        if action.startswith("dial:"):
            number = action[5:]
            ags = sorted(p for p, ifs in objs.items() if AG in ifs)
            if not ags:
                return False
            self._take_audio(objs, ags[0])          # a call started here talks here
            # The phone reports the new call a moment after Dial returns; until then _settle must not take the
            # "no calls left" path (MEASURED in the fake: it gave the sound back to the phone before the call existed).
            self.dialled[ags[0]] = time.monotonic()
            if self._invoke(ags[0], AG, "Dial", GLib.Variant("(s)", (number,))):
                GLib.timeout_add_seconds(DIAL_GRACE_S + 1, self._settle)
                return True
            self.dialled.pop(ags[0], None)
            self.here.discard(ags[0])
            self._reject_sco(objs, ags[0], True)
            return False
        if action.startswith("tones:"):
            calls = self._calls(objs, UP)
            if not calls:
                return False
            ag = self._owner(calls[0][0], objs, AG) or calls[0][0].rsplit("/", 1)[0]
            return self._invoke(ag, AG, "SendTones", GLib.Variant("(s)", (action[6:],)))
        if action == "talk-here":
            calls = self._calls(objs, UP)
            if not calls:
                return False
            ag = self._owner(calls[0][0], objs, AG) or calls[0][0].rsplit("/", 1)[0]
            self._take_audio(objs, ag)
            return True
        return False

    def sound_here(self):
        """A call is up on a phone connected over Bluetooth and its sound is on this PC (or was taken here)."""
        objs = self._objects()
        for path, _props in self._calls(objs, UP):
            ag = self._owner(path, objs, AG) or path.rsplit("/", 1)[0]
            if ag in self.here or self._audio_here(objs, ag):
                return True
        return False

    def can_talk_here(self):
        """A call is up on a phone connected over Bluetooth, and its sound is not on this PC."""
        objs = self._objects()
        for path, _props in self._calls(objs, UP):
            ag = self._owner(path, objs, AG) or path.rsplit("/", 1)[0]
            if ag not in self.here and not self._audio_here(objs, ag):
                return True
        return False

    # ---- keeping the default: the phone keeps its call audio unless this PC took the call
    def _on_change(self, *_a):
        GLib.idle_add(self._settle)

    def _settle(self):
        objs = self._objects()
        for ag in [p for p, ifs in objs.items() if AG in ifs]:
            busy = any(self._owner(p, objs, AG) == ag for p, _ in self._calls(objs, RINGING + UP))
            if busy and self._audio_here(objs, ag) and any(self._owner(p, objs, AG) == ag for p, _ in self._calls(objs, UP)):
                self.here.add(ag)       # the call's sound is on this PC, however it got here: keep accepting it
            if busy:
                self.dialled.pop(ag, None)
            if busy and ag in self.here:
                self._reject_sco(objs, ag, False)   # keep accepting it, e.g. if the phone re-opens the audio link
                continue
            if ag in self.dialled and time.monotonic() - self.dialled[ag] < DIAL_GRACE_S:
                continue                            # dialled from here: its call has not shown up yet
            self.dialled.pop(ag, None)
            if not busy and ag in self.here:
                self.here.discard(ag)
                self.log("bluetooth call ended: the phone keeps its call audio again until a call is taken here")
            self._reject_sco(objs, ag, True)
        self.here &= {p for p, ifs in objs.items() if AG in ifs}   # a phone that went away
        offered = (self.can_talk_here(), self.sound_here())
        if offered != self.offered:
            self.offered = offered
            if self.on_talk_here_changed:
                self.on_talk_here_changed()
        if self.on_calls_changed:
            self.on_calls_changed()
        return False
