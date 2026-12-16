#!/usr/bin/env python3
"""gb-phone-bridge.py: the phone's notifications as native GNOME notifications, kept in sync both ways.

The GBOS Cast app (NotifListener + PhoneBridge.java) dials this on TCP 8093 and streams JSON lines:

  phone -> laptop                                   laptop -> phone
  {"t":"hello","v":1,"dev":"Pixel 7"}               {"t":"dismiss","key":K}     user closed it in GNOME
  {"t":"icon","pkg":P,"png":base64}                 {"t":"reply","key":K,"text":S}
  {"t":"snapshot","keys":[K,...]}  (after connect)  {"t":"callctl","key":K,"action":"answer|decline|hangup"}
  {"t":"notif","key":K,"pkg":P,"app":L,"title":T,"text":B,"reply":bool,"silent":bool,"ongoing":bool,
   "call":{"type":"incoming|ongoing|screening|other","caller":S,"answer":bool,"decline":bool,"hangup":bool}}
  {"t":"removed","key":K}                           {"t":"hb"}
  {"t":"hb"}                                        {"t":"dwctl","op":"providers|list|add|remove|tap|scroll|resize",...}
  {"t":"dwidget","id":N,"w":px,"h":px,"png":base64} (phone widgets for the desktop; see DeskWidgets.java)
  {"t":"dwproviders|dwlist|dwadded|dwremoved|dwerror",...}  (kept in desk-widgets/state.json, with "link": up or not)
  {"t":"dwopen","pkg":P,"key":"dw|P|token"}        (a tapped widget opens its app in a phone window; "dws|P|token":
  {"t":"dwsetup","pkg":P,"ok":bool}                  a widget being added shows its settings there, then dwsetup)
  ("call" is only there for a call notification, i.e. Android's CallStyle.)

Handshake: the phone first sends "GBPHONE1 <token>\\n" (the token the other phone->laptop channels use) and gets "OK\\n".

Behaviour (chosen 2026-11-29):
  * every notification is shown unless its package is in ~/.config/gbos/notification-blocklist (one per line, # comments);
  * clearing one anywhere clears it everywhere: GNOME dismiss -> phone cancels it (which also clears GBOS's mirror);
    phone removal -> closed here;
  * clicking one opens it Offstage (link daemon OPEN_NOTIF); "Reply" asks for text and sends it to the app's reply action;
  * the phone's quiet levels are kept: a silent phone notification goes to the tray without a banner (low urgency).
  * when this bridge starts (login, update), what the phone already had goes to the tray without banners: the phone
    replays it all before its first snapshot, and a dozen old banners in a row is noise. A ringing call still shows.
  * a call gets the phone's own call buttons (Answer / Decline, or Hang up) and the phone presses them; an incoming call
    is critical, so its banner stays up (and shows through Do Not Disturb) until it is answered, declined or missed.
    Closing a call banner here only hides it; the call itself is never touched by that.
  * with the phone connected to this PC over Bluetooth, the call buttons go over Bluetooth hands-free instead, and the
    call's sound follows where it was answered: here -> this PC's speakers and mic, on the phone -> stays on the phone,
    with "Talk here" on the banner to move it (gb_phone_calls.py).
"""
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "lib"))
import gbos_env  # noqa: E402
import gbos_files_tls  # noqa: E402  TLS for what the phone sends us
import gb_phone_extras  # noqa: E402  phone battery + Do Not Disturb sync
import gb_phone_media  # noqa: E402  phone now-playing as an MPRIS player
import gb_phone_calls  # noqa: E402  call buttons + call audio over Bluetooth hands-free
import gb_phone_contacts  # noqa: E402  the phone's contacts over Bluetooth phonebook access, for the Call dialog
import base64
import hashlib
import ipaddress
import json
import os
import re
import signal
import socket
import subprocess
import threading
import time

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

PORT = int(os.environ.get("GB_PHONE_BRIDGE_PORT", "8093"))
TOKEN = os.environ.get("GB_PHONE_TOKEN", "gbos-cast-v1")     # = CaptureService.INPUT_TOKEN on the phone
LINK_DAEMON = ("127.0.0.1", 8092)
BLOCKLIST = os.path.expanduser("~/.config/gbos/notification-blocklist")
NOTIF_SYNC_OFF = os.path.expanduser("~/.config/gbos/notif-sync-off")
ACTIVE_IDS_FILE = gbos_env.run_path("gb-phone-bridge-notifs.json")
ICON_DIR = os.path.join(gbos_env.STATE, "phone-icons")
DESK_DIR = os.path.join(gbos_env.STATE, "desk-widgets")      # phone widgets for the desktop: <id>.png + state.json
CONTROL_SOCK = gbos_env.run_path("gb-phone-bridge.sock")     # local senders of "dwctl" (the GNOME extension)
PHONE_SILENT_S = 10          # no heartbeat for this long = phone gone (its notifications stay until it says otherwise)

NOTIF_BUS, NOTIF_PATH, NOTIF_IFACE = "org.freedesktop.Notifications", "/org/freedesktop/Notifications", \
    "org.freedesktop.Notifications"
REASON_DISMISSED = 2         # NotificationClosed reason: closed by the user
URGENCY_LOW, URGENCY_NORMAL, URGENCY_CRITICAL = 0, 1, 2
CALL_ACTIONS = {"call-answer": "answer", "call-decline": "decline", "call-hangup": "hangup"}
TALK_HERE = "call-talk-here"     # Bluetooth only: move a call that is up on the phone to this PC's speakers and mic
# The Phone Hub menu's call section reads this (the extension watches it); written only when it changes.
CALL_STATE = gbos_env.run_path("gb-phone-call.json")
CONTACTS_TTL_S = 600             # the Call dialog re-reads the phone's contacts at most every 10 minutes
MIC_CHOICE_S = 120               # the Call dialog's mic button holds for a call placed this soon after


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}][phone-bridge] {msg}", flush=True)


def private_peer(ip):
    try:
        a = ipaddress.ip_address(ip)
        return a.is_private or a.is_loopback
    except ValueError:
        return False


class Blocklist:
    def __init__(self, path):
        self.path, self.mtime, self.pkgs = path, None, set()
        if not os.path.exists(path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as f:
                f.write("# Phone apps whose notifications are NOT shown on this laptop. One package name per line.\n"
                        "# GBOS Cast's own \"casting\" status notification:\n"
                        "com.gbos.cast\n")

    def blocked(self, pkg):
        try:
            m = os.path.getmtime(self.path)
            if m != self.mtime:
                self.mtime = m
                with open(self.path) as f:
                    self.pkgs = {ln.split("#", 1)[0].strip() for ln in f} - {""}
        except OSError:
            self.pkgs = set()
        return pkg in self.pkgs


class Bridge:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.block = Blocklist(BLOCKLIST)
        self.lock = threading.Lock()
        self.send_lock = threading.Lock()
        self.by_key = {}          # phone key -> {"id": GNOME id, "sig": content signature, "pkg": pkg}
        self.by_id = {}           # GNOME id -> phone key
        self.last_notifs = {}     # phone key -> last notif payload (for instant replay when sync resumes)
        self.closing = set()      # GNOME ids we close ourselves (their NotificationClosed must not echo back)
        self.setup_windows = {}   # pkg -> its phone window was already open when a widget's settings went into it
        # GNOME ids the user clicked: GNOME follows ActionInvoked with NotificationClosed(reason=dismissed), and taking
        # that as "cleared" cancelled the phone's notification before the open arrived, so the app opened at its home
        # screen instead of the notification's own screen (MEASURED 2026-11-29 21:26: cancel 0.84 s ahead of the open).
        self.activated = set()
        self.notif_enabled = not os.path.exists(NOTIF_SYNC_OFF)
        self.quiet_replay = True  # until the first snapshot: the phone's replay of what it already had (no banners)
        self.conn = None          # the phone's socket
        self.state_lock = threading.Lock()      # state.json for the desktop widgets: one writer at a time
        self.peer = None          # and its address
        self.media = gb_phone_media.PhoneMedia(
            self.bus, self.send, log, playing_file=gbos_env.run_path("gb-phone-media-playing")
        )
        self.extras = gb_phone_extras.PhoneExtras(self.phone_ip, log)
        self.extras.start()
        self._call_since = {}     # call id -> when it went up (ms), for the call section's timer
        self._call_board = None   # what CALL_STATE holds
        self._mic_before_call = None  # this PC's mic mute from before a call talking here (None: no such call)
        self._mic_set_at = -1e9       # when the mic was last switched from here outside a call (Call dialog)
        self._mic_adopt = True        # a call already talking here at start: leave the mic as it is
        self._contacts, self._contacts_at, self._contacts_lock = None, 0.0, threading.Lock()
        self.calls = gb_phone_calls.HfpCalls(self.bus, log, self._redraw_calls, self._publish_calls)
        self._publish_calls()
        self._mic_adopt = False
        os.makedirs(ICON_DIR, exist_ok=True)
        self.bus.signal_subscribe(NOTIF_BUS, NOTIF_IFACE, "ActionInvoked", NOTIF_PATH, None,
                                  Gio.DBusSignalFlags.NONE, self._on_action)
        self.bus.signal_subscribe(NOTIF_BUS, NOTIF_IFACE, "NotificationClosed", NOTIF_PATH, None,
                                  Gio.DBusSignalFlags.NONE, self._on_closed)
        self._cleanup_persisted_ids()
        GLib.timeout_add_seconds(1, self._poll_notif_toggle)

    # ---- to the phone
    def send(self, obj):
        # One writer at a time: the heartbeat thread and the main loop (dismiss / reply) both send, and two concurrent
        # sendall() calls on one socket can interleave their bytes.
        data = (json.dumps(obj) + "\n").encode()
        with self.lock:
            c = self.conn
        if c is None:
            return False
        with self.send_lock:
            try:
                c.sendall(data)
                return True
            except OSError:
                return False

    # ---- GNOME notifications
    def _call_actions(self, call):
        """The phone's own call buttons, in the phone's order. A call that is ringing shows Answer / Decline; once it
        is up, Hang up - and Talk here, if its sound is still on a phone connected to this PC over Bluetooth. (Some
        apps give an incoming call only a hang-up intent for declining.)"""
        acts = []
        if call.get("answer"):
            acts += ["call-answer", "Answer"]
        if call.get("type") == "ongoing" or not call.get("answer"):
            if call.get("hangup") or call.get("decline"):
                acts += ["call-hangup", "Hang up"]
            if call.get("type") == "ongoing" and self.calls.can_talk_here():
                acts += [TALK_HERE, "Talk here"]
        elif call.get("decline") or call.get("hangup"):
            acts += ["call-decline", "Decline"]
        return acts

    def _notify(self, n, replaces_id, quiet=False):
        pkg = n.get("pkg", "")
        icon = os.path.join(ICON_DIR, pkg + ".png")
        call = n.get("call")
        # A call's "default" (clicking its body) does nothing: its content intent is the phone's in-call screen, and
        # opening that Offstage would take it off the phone in the middle of a call.
        actions = ["default", "Open"]
        if call:
            actions += self._call_actions(call)
        elif n.get("reply"):
            actions += ["reply", "Reply"]
        urgency = URGENCY_LOW if n.get("silent") else URGENCY_NORMAL
        if call and call.get("type") == "incoming" and not n.get("silent"):
            urgency = URGENCY_CRITICAL     # stays on screen until answered / declined / missed, and through DND
        elif call and call.get("type") == "ongoing" and self.calls.sound_here():
            # Talking on this PC: keep Hang up on screen until the call ends. As a normal banner it slid away after a
            # few seconds and Hang up was only in the clock menu (MEASURED 2026-12-12: hung up via the phone mirror).
            urgency = URGENCY_CRITICAL
        elif quiet:
            urgency = URGENCY_LOW
        # Resident: clicking keeps it in the panel (GNOME otherwise deletes a clicked notification, so one clicked while
        # GBOS was off was simply lost). The phone removes it once it is really opened, and remove() mirrors that.
        hints = {"urgency": GLib.Variant("y", urgency), "resident": GLib.Variant("b", True)}
        if call:
            hints["category"] = GLib.Variant("s", "call.incoming" if call.get("type") == "incoming" else "call")
        if os.path.exists(icon):
            hints["image-path"] = GLib.Variant("s", "file://" + icon)
        if n.get("silent") or n.get("ongoing"):
            hints["suppress-sound"] = GLib.Variant("b", True)
        title = n.get("title") or (call or {}).get("caller") or ""
        res = self.bus.call_sync(
            NOTIF_BUS, NOTIF_PATH, NOTIF_IFACE, "Notify",
            GLib.Variant("(susssasa{sv}i)", (n.get("app") or pkg, replaces_id, icon if os.path.exists(icon) else "",
                                             title, n.get("text") or "", actions, hints, -1)),
            GLib.VariantType("(u)"), Gio.DBusCallFlags.NONE, 5000, None)
        return res.unpack()[0]

    def _redraw_calls(self):
        """Redraw the banners of calls that are up (quietly: no new banner), so Talk here shows or goes."""
        for key, cur in list(self.by_key.items()):
            n = self.last_notifs.get(key)
            if cur.get("call") and n and (n.get("call") or {}).get("type") == "ongoing":
                self._notify(n, cur["id"], quiet=True)

    def _close(self, nid):
        self.closing.add(nid)
        try:
            self.bus.call_sync(NOTIF_BUS, NOTIF_PATH, NOTIF_IFACE, "CloseNotification", GLib.Variant("(u)", (nid,)),
                               None, Gio.DBusCallFlags.NONE, 5000, None)
        except GLib.Error:
            pass

    def _save_active_ids(self):
        try:
            tmp = ACTIVE_IDS_FILE + ".tmp"
            with open(tmp, "w") as f:
                json.dump(sorted(self.by_id.keys()), f)
            os.replace(tmp, ACTIVE_IDS_FILE)
        except OSError:
            pass

    def _cleanup_persisted_ids(self):
        try:
            with open(ACTIVE_IDS_FILE) as f:
                ids = json.load(f)
        except (OSError, ValueError):
            return
        if isinstance(ids, list):
            for nid in ids:
                if isinstance(nid, int) and nid > 0:
                    self._close(nid)
        self._save_active_ids()

    def close_all(self):
        nids = list(self.by_id.keys())
        self.by_key.clear()
        self.by_id.clear()
        self.activated.clear()
        for nid in nids:
            self._close(nid)
        self._save_active_ids()
        self._publish_calls()                        # call notifications are gone from the board with the rest

    def _poll_notif_toggle(self):
        enabled = not os.path.exists(NOTIF_SYNC_OFF)
        if enabled != self.notif_enabled:
            self.notif_enabled = enabled
            if not enabled:
                log("notification sync paused (flag file)")
                self.close_all()
            else:
                log("notification sync resumed")
                for n in list(self.last_notifs.values()):
                    self.show(n)
        return True

    def show(self, n):
        key, pkg = n.get("key"), n.get("pkg", "")
        if key:
            self.last_notifs[key] = n
        if not self.notif_enabled or not key or self.block.blocked(pkg):
            return
        call = n.get("call")
        sig = (n.get("title"), n.get("text"), n.get("reply"), n.get("silent"),
               json.dumps(call, sort_keys=True) if call else None)
        cur = self.by_key.get(key)
        if cur and cur["sig"] == sig:
            return                                   # unchanged (snapshot replay, ongoing refresh): no new banner
        ringing = bool(call) and call.get("type") == "incoming"
        quiet = self.quiet_replay and not cur and not ringing
        nid = self._notify(n, cur["id"] if cur else 0, quiet)
        was_call = bool(cur and cur.get("call"))
        self.by_key[key] = {"id": nid, "sig": sig, "pkg": pkg, "call": bool(call)}
        self.by_id[nid] = key
        self._save_active_ids()
        log(f"notif: {pkg} (id={nid}){' (replay, no banner)' if quiet else ''}")
        if call or was_call:                         # an update can stop being a call before it is removed
            self._publish_calls()

    def remove(self, key):
        self.last_notifs.pop(key, None)
        cur = self.by_key.pop(key, None)
        if cur:
            self.activated.discard(cur["id"])
            self.by_id.pop(cur["id"], None)
            self._close(cur["id"])
            self._save_active_ids()
            log(f"removed: {cur['pkg']} (id={cur['id']})")
            if cur.get("call"):
                self._publish_calls()

    def reconcile(self, keys):
        """After a reconnect: anything we still show that the phone no longer has was cleared while we were apart."""
        keep = set(keys)
        self.quiet_replay = False
        log(f"snapshot: {len(keys)} active")
        for k in [k for k in self.last_notifs if k not in keep]:
            self.last_notifs.pop(k, None)
        for k in [k for k in self.by_key if k not in keep]:
            self.remove(k)

    def _on_action(self, _c, _s, _p, _i, _sig, params):
        nid, action = params.unpack()
        key = self.by_id.get(nid)
        if key is None:
            return
        cur = self.by_key.get(key, {})
        pkg = cur.get("pkg", "")
        self.activated.add(nid)
        if action in CALL_ACTIONS or action == TALK_HERE:
            self.call_action(CALL_ACTIONS.get(action, "talk-here"), key)
        elif action == "default" and cur.get("call"):
            pass                       # the call's own screen stays on the phone (see _notify)
        elif action == "default":
            threading.Thread(target=self._open_or_prompt, args=(pkg, key), daemon=True).start()
        elif action == "reply":
            threading.Thread(target=self._ask_reply, args=(key,), daemon=True).start()

    # ---- calls: one path for the banner's buttons and the Phone Hub menu's call section
    def call_action(self, op, key=""):
        """answer | decline | hangup | talk-here | mic | mute | unmute | dial:<number> | tones:<digits>. Returns
        {"ok": bool, "error": str} (mic / mute / unmute also {"muted": bool}: this PC's mic as GNOME has it). Bluetooth first: it reaches the phone even when the Wi-Fi link is down, as it can be
        during a call; answer / decline / hangup fall back to the phone pressing its own call buttons."""
        if op == "mic":
            return {"ok": True, "muted": _mic_muted()}
        if op in ("mute", "unmute"):
            ok = _set_mic_muted(op == "mute")
            if self._mic_before_call is None:               # switched before a call: the Call dialog's mic button
                self._mic_set_at = time.monotonic()
            self._publish_calls()
            return {"ok": ok, "muted": _mic_muted()}
        if self.calls.act(op):
            verb = op.split(":")[0]
            log(f"call {verb} sent over Bluetooth")
            if verb in ("answer", "dial", "talk-here"):
                # Taking a call here means talking: the mic goes on now, before its sound arrives, unless the Call
                # dialog's mic button was set just before this call was placed from it.
                self._mic_call_start(keep=verb == "dial" and time.monotonic() - self._mic_set_at < MIC_CHOICE_S)
            if op == "talk-here":
                self._redraw_calls()                        # the same banner, without Talk here
            self._publish_calls()
            return {"ok": True}
        if op in ("answer", "decline", "hangup"):
            if not key:                                     # from the menu: the one call the phone shows
                keys = [k for k, n in self.last_notifs.items() if n.get("call") and k in self.by_key]
                key = keys[0] if len(keys) == 1 else ""
            ok = bool(key) and self.send({"t": "callctl", "key": key, "action": op})
            log(f"call {op} {'sent' if ok else 'NOT sent (phone not connected)'}")
            if not ok:
                _notify_info("Phone not connected", "The call is still on your phone: answer or decline it there.")
            return {"ok": ok, "error": "" if ok else "phone not connected"}
        if op.startswith("dial:"):
            return {"ok": False, "error": "Connect the phone to this PC over Bluetooth to call from here."}
        if op == "talk-here":
            _notify_info("Call not moved", "The phone is not connected to this PC over Bluetooth any more.")
        return {"ok": False, "error": "no call to act on"}

    def _call_entries(self):
        """The calls for the menu: from Bluetooth when the phone is connected for calls (state, number, where the sound
        is), else from the phone's call notifications. Names come from the notification, else from the contacts."""
        notif = [(k, n) for k, n in self.last_notifs.items() if n.get("call") and k in self.by_key]
        out = []
        hfp = self.calls.info()
        if hfp:
            for c in hfp:
                ringing = c["state"] in ("incoming", "waiting")
                match = [(k, n) for k, n in notif if (n["call"].get("type") == "incoming") == ringing]
                key, n = match[0] if len(match) == 1 else ("", {})
                state = {"incoming": "ringing"}.get(c["state"], c["state"])
                can = ["answer", "decline"] if ringing else ["hangup"]
                if not ringing:
                    can += ["mute"] if c["sound"] == "pc" else ["talk-here"]
                    if c["state"] == "active":
                        can += ["keypad"]
                out.append({"id": c["id"], "key": key, "state": state, "number": c["number"], "sound": c["sound"],
                            "name": n.get("title") or (n.get("call") or {}).get("caller") or c["name"]
                            or self._contact_name(c["number"]), "can": can})
        else:
            for k, n in notif:
                call = n["call"]
                ringing = call.get("type") == "incoming"
                can = ([a for a in ("answer", "decline") if call.get(a) or (a == "decline" and call.get("hangup"))]
                       if ringing else (["hangup"] if call.get("hangup") or call.get("decline") else []))
                out.append({"id": k, "key": k, "state": "ringing" if ringing else "active", "number": "",
                            "sound": "phone", "name": n.get("title") or call.get("caller") or "", "can": can})
        now = int(time.time() * 1000)
        live = {e["id"] for e in out if e["state"] in ("active", "held")}
        self._call_since = {i: t for i, t in self._call_since.items() if i in live}
        for e in out:
            e["since"] = self._call_since.setdefault(e["id"], now) if e["id"] in live else 0
        return out

    def _mic_call_start(self, keep=False):
        """A call's sound came to this PC: note the mic's mute and switch the mic on (keep: leave it as it is)."""
        if self._mic_before_call is not None:
            return
        self._mic_before_call = muted = _mic_muted()
        if muted and not (keep or self._mic_adopt):
            if _set_mic_muted(False):
                log("mic switched on for the call (it was muted; muted again when the call ends)")

    def _mic_call_end(self):
        """No call talks here any more: the mic goes back to how it was before the call."""
        before, self._mic_before_call = self._mic_before_call, None
        if before is not None and _mic_muted() != before:
            if _set_mic_muted(before):
                log(f"call over: mic {'muted again' if before else 'switched back on'} as it was before the call")

    def _publish_calls(self):
        entries = self._call_entries()
        # Sound on this PC for a call that is up (a ringing call can be "pc" only for the phone's in-band ring tone).
        if any(e["sound"] == "pc" and e["state"] not in ("ringing", "waiting") for e in entries):
            self._mic_call_start()                          # e.g. the phone sent the call's sound here itself
        elif self._mic_before_call is not None and not any(e["sound"] == "pc" for e in entries):
            self._mic_call_end()
        board = {"v": 1, "bt": self.calls.available(), "calls": entries,
                 "muted": _mic_muted() if any(e["sound"] == "pc" for e in entries) else False}
        if board != self._call_board:
            self._call_board = board
            try:
                tmp = CALL_STATE + ".tmp"
                with open(tmp, "w") as f:
                    json.dump(board, f)
                os.replace(tmp, CALL_STATE)
            except OSError:
                pass
        return False

    def contacts(self):
        """{"contacts": [{name, numbers}], "error": str}: the phone's contacts over Bluetooth, cached for a while."""
        with self._contacts_lock:
            if self._contacts is not None and time.time() - self._contacts_at < CONTACTS_TTL_S:
                return {"contacts": self._contacts}
            addr = self.calls.address()
            if not addr:
                return {"contacts": self._contacts or [], "error": "The phone is not connected over Bluetooth."}
            try:
                self._contacts, self._contacts_at = gb_phone_contacts.pull(addr), time.time()
                log(f"contacts: {len(self._contacts)} read from the phone over Bluetooth")
                return {"contacts": self._contacts}
            except gb_phone_contacts.ContactsError as e:
                log(f"contacts: {e}")
                return {"contacts": self._contacts or [], "error": "Allow contact access for this PC on the phone."}

    def _contact_name(self, number):
        tail = re.sub(r"\D", "", number or "")[-10:]
        if not tail or not self._contacts:
            return ""
        for p in self._contacts:
            if any(re.sub(r"\D", "", n)[-10:] == tail for n in p["numbers"]):
                return p["name"]
        return ""

    def _open_or_prompt(self, pkg, key, what="notification"):
        """A clicked phone notification (or a tapped desktop widget's app, what="widget"): open it in its own window on
        this PC (Offstage on the phone), never in GBOS's cast window, whether GBOS runs or not. GBOS's own cast is only
        for what is opened inside GBOS."""
        rep = open_notification(pkg, key)
        if rep.get("status") == "opened":
            return
        err = rep.get("error", "")
        if err == "phone_locked":
            # the same PIN prompt as the Phone Hub menu (the extension's dialog), then open it
            asked = gbos_env.ask_pin(f"this {what}")
            if asked is False:
                return                  # cancelled
            if asked:
                rep = open_notification(pkg, key)
                if rep.get("status") == "opened":
                    return
                err = rep.get("error", "")
        if err == "phone_locked":
            _notify_info("Your phone is locked", "Unlock it (or open a phone app from the Phone Hub menu, which asks "
                                                 f"for your PIN), then click the {what} again.")
        elif err == "helper_outdated":
            _notify_info("Could not open it on this PC", "The phone helper is out of date: press Re-arm in GBOS Cast, "
                                                         "then click again.")
        elif err == "offstage_full":
            _notify_info("Maximum phone windows reached",
                         f"Your phone can show {rep.get('max', 4)} windows at once. Close one of them, then click the "
                         f"{what} again.")
        else:
            _notify_info("Could not open it on this PC",
                         "The phone did not answer. Check that USB debugging is on, press Re-arm in GBOS Cast, then "
                         "click again.")

    def _on_closed(self, _c, _s, _p, _i, _sig, params):
        nid, reason = params.unpack()
        if nid in self.closing:
            self.closing.discard(nid)
            return
        key = self.by_id.pop(nid, None)
        if key is None:
            return
        cur = self.by_key.pop(key, None) or {}
        self._save_active_ids()
        if nid in self.activated:      # clicked, not cleared: the phone clears it itself once it's opened
            self.activated.discard(nid)
            return
        if cur.get("call"):
            return                     # hiding a call's banner is not declining or hanging up
        if reason == REASON_DISMISSED:
            self.send({"t": "dismiss", "key": key})   # cleared here -> cleared on the phone (and GBOS's mirror)

    def _ask_reply(self, key):
        title = "Reply"
        try:
            r = subprocess.run(["zenity", "--entry", "--title", title, "--text", "Reply from this laptop:",
                                "--ok-label", "Send"], capture_output=True, text=True, timeout=600)
        except Exception as e:
            log(f"reply box failed: {e}")
            return
        text = r.stdout.strip()
        if r.returncode == 0 and text:
            ok = self.send({"t": "reply", "key": key, "text": text})
            log(f"reply {'sent' if ok else 'NOT sent (phone not connected)'}")

    def phone_ip(self):
        """The connected phone's address, or None. (Not asked of the socket: self.conn is accept_link's local end.)"""
        return self.peer if self.conn is not None else None

    # ---- phone connection
    def serve(self, conn, addr):
        ip = addr[0]
        if not private_peer(ip):
            conn.close()
            return
        try:
            conn = gbos_files_tls.accept_link(conn)
        except OSError as e:
            log(f"refused {ip}: {e}")
            return
        conn.settimeout(PHONE_SILENT_S)
        f = conn.makefile("rb")
        try:
            if f.readline(256).decode("utf-8", "replace").strip() != f"GBPHONE1 {TOKEN}":
                log(f"refused {ip}: bad handshake")
                return
            if not gbos_env.trusted_phone(ip):
                # The handshake's password is shared and public: without this, anything on the network could post
                # notifications on the desktop and receive the replies typed to them.
                log(f"refused {ip}: not our phone")
                return
            conn.sendall(b"OK\n")
            with self.lock:
                old, self.conn = self.conn, conn
                self.peer = ip
            if old is not None:
                try:
                    old.close()
                except OSError:
                    pass
            log(f"phone connected from {ip}")
            self.set_link(True)
            threading.Thread(target=self._record_phone_ip, args=(ip,), daemon=True).start()
            threading.Thread(target=self._heartbeat, args=(conn,), daemon=True).start()
            for raw in f:
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                t = m.get("t")
                if t == "notif":
                    GLib.idle_add(self._main, self.show, m)
                elif t == "removed":
                    GLib.idle_add(self._main, self.remove, m.get("key"))
                elif t == "snapshot":
                    GLib.idle_add(self._main, self.reconcile, m.get("keys") or [])
                elif t == "icon":
                    self._save_icon(m.get("pkg", ""), m.get("png", ""))
                elif t == "media":
                    GLib.idle_add(self._main, self.media.update, m)
                elif t == "dwidget":
                    self._save_widget(m)
                elif t in ("dwproviders", "dwlist", "dwadded", "dwremoved", "dwerror"):
                    self._widget_event(m)
                elif t == "dwopen":
                    self._widget_open(m)
                elif t == "dwsetup":
                    self._widget_setup_done(m)
                elif t == "hello":
                    log(f"phone says hello: {m.get('dev', '?')} v{m.get('v')}")
                    if m.get("dev"):
                        self.media.identity = str(m["dev"])[:40]
        except (OSError, socket.timeout) as e:
            log(f"phone link ended: {type(e).__name__}")
        finally:
            with self.lock:
                gone = self.conn is conn
                if gone:
                    self.conn = None
            if gone:
                GLib.idle_add(lambda: (self.media.clear(), False)[1])
                self.set_link(False)
            try:
                conn.close()
            except OSError:
                pass

    @staticmethod
    def _record_phone_ip(ip):
        if gbos_env.record_phone_ip(ip, verify_helper=True):
            log(f"phone IP updated -> {ip}")

    @staticmethod
    def _main(fn, arg):
        try:
            fn(arg)
        except Exception as e:
            log(f"{fn.__name__} failed: {e}")
        return False

    def _heartbeat(self, conn):
        # Every 5 s (the phone gives up after 20 s; GBOS Cast 1.26 and older after 10 s). Each one wakes the phone's
        # radio, so not more often.
        while True:
            time.sleep(5)
            with self.lock:
                if self.conn is not conn:
                    return
            if not self.send({"t": "hb"}):
                return

    # ---- phone widgets on the desktop
    @staticmethod
    def _save_widget(m):
        try:
            wid = int(m.get("id"))
            data = base64.b64decode(m.get("png", ""), validate=True)
        except (TypeError, ValueError):
            return
        if not data.startswith(b"\x89PNG"):
            return
        os.makedirs(DESK_DIR, exist_ok=True)
        tmp = os.path.join(DESK_DIR, f"{wid}.png.tmp")
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, os.path.join(DESK_DIR, f"{wid}.png"))

    def _widget_event(self, m):
        """Keep the phone's answers (providers, list, added, removed, errors) in state.json for the desktop side."""
        t = m.get("t")
        if t == "dwerror":
            log(f"phone widget {m.get('op')}: {m.get('why')}")
        elif t in ("dwadded", "dwremoved"):
            log(f"phone widget {t[2:]}: {m.get('id')}")
        if t == "dwremoved":
            try:
                os.unlink(os.path.join(DESK_DIR, f"{int(m.get('id'))}.png"))
            except (OSError, TypeError, ValueError):
                pass
        self._write_state(t, {k: v for k, v in m.items() if k != "t"})

    def set_link(self, up):
        """Whether the phone is linked, so the desktop can show its widgets' pictures as old while it is not."""
        self._write_state("link", {"up": bool(up)})

    def _write_state(self, key, value):
        value["at"] = int(time.time() * 1000)      # ms: two answers of one kind within a second must both count
        with self.state_lock:
            os.makedirs(DESK_DIR, exist_ok=True)
            path = os.path.join(DESK_DIR, "state.json")
            try:
                with open(path) as f:
                    st = json.load(f)
            except (OSError, ValueError):
                st = {}
            st[key] = value
            tmp = path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(st, f)
            os.replace(tmp, path)

    def _widget_open(self, m):
        """A widget tapped on this desktop wants to open its app, or one being added wants its settings screen ("dws"
        key); the phone holds either under the key's token until the phone window shows it."""
        pkg, key = str(m.get("pkg", "")), str(m.get("key", ""))
        if not re.fullmatch(r"[A-Za-z0-9._]{1,256}", pkg):
            return
        if not re.fullmatch(rf"dws?\|{re.escape(pkg)}\|[0-9a-f]{{32}}", key):
            return
        if key.startswith("dws|"):
            # a window opened only for the settings closes again when they are done (dwsetup); one already open stays
            with self.lock:
                self.setup_windows[pkg] = os.path.exists(_offstage_ctrl_sock(pkg))
            log(f"phone widget settings open in {pkg}")
        else:
            log(f"phone widget opens {pkg}")
        threading.Thread(target=self._open_or_prompt, args=(pkg, key, "widget"), daemon=True).start()

    def _widget_setup_done(self, m):
        pkg = str(m.get("pkg", ""))
        with self.lock:
            was_open = self.setup_windows.pop(pkg, True)
        log(f"phone widget settings in {pkg} {'done' if m.get('ok') else 'cancelled'}")
        if was_open or not re.fullmatch(r"[A-Za-z0-9._]{1,256}", pkg):
            return
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(1.5)
                s.connect(_offstage_ctrl_sock(pkg))
                s.sendall(b"CLOSE\n")
                s.recv(64)          # its "OK": the window drops a command whose sender hung up before it
        except OSError:
            pass

    def control(self, conn):
        """One local client: JSON lines. {"t":"dwctl",...} is passed on to the phone ({"ok":bool});
        {"t":"callui","op":...,"key":...} acts on a call (see call_action); {"t":"contacts"} gives the phone's contacts."""
        with conn:
            f = conn.makefile("rwb")
            for raw in f:
                try:
                    m = json.loads(raw)
                except ValueError:
                    m = None
                t = m.get("t") if isinstance(m, dict) else None
                if t == "callui":
                    op = str(m.get("op", ""))
                    if op == "dial":
                        op = "dial:" + re.sub(r"[^0-9+*#]", "", str(m.get("number", "")))
                    elif op == "tones":
                        op = "tones:" + re.sub(r"[^0-9*#ABCD]", "", str(m.get("digits", "")))
                    # Placing a call (and the Call dialog opening) connects the phone first if it is not. That waits
                    # on the radio, so it runs on this client's own thread, not the main loop.
                    error = self.calls.connect_phone() if op == "connect" or op.startswith("dial:") else ""
                    if op in ("pairinfo", "pair"):
                        reply = self.pair_request(op)
                    elif error:
                        reply = {"ok": False, "error": error}
                    elif op == "connect":
                        reply = _on_main(lambda: self._publish_calls() or {"ok": True})
                    else:
                        reply = _on_main(lambda: self.call_action(op, str(m.get("key", ""))))
                elif t == "contacts":
                    reply = self.contacts()
                else:
                    reply = {"ok": bool(t == "dwctl" and self.send(m))}
                f.write(json.dumps(reply).encode() + b"\n")
                f.flush()

    def pair_request(self, op):
        """The dialer's Pair phone button. "pairinfo": is there an old pairing to forget. "pair" (after the person's
        yes): open the phone's Settings in a window here, then forget the old pairing. In that order, so a phone that
        cannot be reached or is locked leaves the pairing as it was."""
        try:
            phones = self.calls.paired_phones()
        except GLib.Error:
            return {"ok": False, "error": "Bluetooth is not available on this PC."}
        if op == "pairinfo":
            return {"ok": True, "paired": len(phones)}
        try:
            with socket.create_connection(("127.0.0.1", 8092), timeout=15) as s:
                s.sendall(b"OPEN_APP com.android.settings\n")
                opened = json.loads(s.recv(1024).decode() or "{}")
        except (OSError, ValueError):
            opened = {}
        if opened.get("status") != "opened":
            err = opened.get("error", "")
            return {"ok": False, "locked": err == "phone_locked", "error":
                    "Unlock your phone, then press Pair phone again." if err == "phone_locked" else
                    "Too many phone windows are open. Close one, then press Pair phone again." if err == "offstage_full"
                    else "Could not open your phone on this PC. Check that it is linked, then try again."}
        if len(phones) == 1:           # with several phones paired, which one is stale is for the person to say
            try:
                self.calls.forget(*phones[0])
            except GLib.Error as e:
                log(f"bluetooth: could not forget the old pairing: {e.message}")
        return {"ok": True}

    @staticmethod
    def _save_icon(pkg, b64):
        if not pkg or not b64 or "/" in pkg:
            return
        try:
            tmp = os.path.join(ICON_DIR, pkg + ".png.tmp")
            with open(tmp, "wb") as f:
                f.write(base64.b64decode(b64))
            os.replace(tmp, os.path.join(ICON_DIR, pkg + ".png"))
        except (OSError, ValueError):
            pass


def _on_main(fn, timeout=15):
    """Run fn on the main loop (where the D-Bus call state lives) and wait for its result."""
    box, done = {}, threading.Event()

    def run():
        try:
            box["r"] = fn()
        except Exception as e:           # noqa: BLE001  the control client gets an answer whatever happens
            box["r"] = {"ok": False, "error": str(e)}
        done.set()
        return False
    GLib.idle_add(run)
    return box["r"] if done.wait(timeout) else {"ok": False, "error": "timed out"}


def _mic_muted():
    try:
        r = subprocess.run(["wpctl", "get-volume", "@DEFAULT_AUDIO_SOURCE@"], capture_output=True, text=True, timeout=3)
        return "[MUTED]" in r.stdout
    except (OSError, subprocess.TimeoutExpired):
        return False


def _set_mic_muted(mute):
    """Mute or unmute this PC's microphone (the same switch as GNOME's own mic mute)."""
    try:
        return subprocess.run(["wpctl", "set-mute", "@DEFAULT_AUDIO_SOURCE@", "1" if mute else "0"],
                              capture_output=True, timeout=3).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def _notify_info(summary, body):
    subprocess.run(["notify-send", "-a", "GBOS", "-i", "phone-symbolic", summary, body], capture_output=True)


def _offstage_ctrl_sock(pkg):
    """The control socket of the phone window for `pkg` (gb-offstage-viewer; session id as gb-link-daemon names it)."""
    clean = re.sub(r"[^A-Za-z0-9._-]", "_", pkg.strip()) or "default"
    if len(clean) > 50:
        clean = f"{clean[:40]}-{hashlib.sha1(clean.encode('utf-8')).hexdigest()[:8]}"
    return os.path.join(gbos_env.run_path("offstage"), f"{clean}.sock")


def open_notification(pkg, key):
    """Ask the link daemon to open a phone notification in its own window; its JSON reply ({} if it did not answer)."""
    if not pkg:
        return {}
    try:
        with socket.create_connection(LINK_DAEMON, timeout=8) as s:
            s.sendall(f"OPEN_NOTIF {pkg} {base64.b64encode(key.encode('utf-8')).decode('ascii')}\n".encode())
            return json.loads(s.recv(512).decode("utf-8", "replace").strip() or "{}")
    except (OSError, ValueError) as e:
        log(f"open failed: {e}")
        return {}


def main():
    bridge = Bridge()
    bridge.set_link(False)              # until the phone connects
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", PORT))
    srv.listen(2)
    log(f"listening on :{PORT} (blocklist {BLOCKLIST})")

    def accept_loop():
        while True:
            c, a = srv.accept()
            threading.Thread(target=bridge.serve, args=(c, a), daemon=True).start()

    threading.Thread(target=accept_loop, daemon=True).start()

    try:
        os.unlink(CONTROL_SOCK)
    except OSError:
        pass
    ctl = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    ctl.bind(CONTROL_SOCK)          # inside the private runtime folder (mode 700): only this user can reach it
    os.chmod(CONTROL_SOCK, 0o600)
    ctl.listen(4)

    def control_loop():
        while True:
            c, _ = ctl.accept()
            threading.Thread(target=bridge.control, args=(c,), daemon=True).start()

    threading.Thread(target=control_loop, daemon=True).start()
    loop = GLib.MainLoop()

    def _on_stop():
        log("stopping: closing active mirrored notifications")
        bridge.close_all()
        bridge.set_link(False)
        loop.quit()
        return GLib.SOURCE_REMOVE

    for sig in (signal.SIGTERM, signal.SIGINT):
        GLib.unix_signal_add(GLib.PRIORITY_HIGH, sig, _on_stop)
    loop.run()


if __name__ == "__main__":
    main()
