"""The phone's contacts, read over Bluetooth phonebook access (PBAP) through BlueZ's OBEX service (obexd).

Used by gb-phone-bridge for the Phone Hub menu's Call dialog: names and numbers only, kept in the bridge's memory (never
written anywhere but obexd's own temporary transfer file, which is deleted at once). Android asks once on the phone
whether this PC may read contacts and call history; until that is allowed the pull fails and the dialog still dials
typed numbers.
"""
import os
import time

from gi.repository import Gio, GLib

OBEX = "org.bluez.obex"
OBEX_ROOT = "/org/bluez/obex"
CLIENT = "org.bluez.obex.Client1"
PBAP = "org.bluez.obex.PhonebookAccess1"
TRANSFER = "org.bluez.obex.Transfer1"
PROPS = "org.freedesktop.DBus.Properties"


class ContactsError(Exception):
    pass


def _unfold(text):
    out = []
    for line in text.replace("\r\n", "\n").split("\n"):
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def _unescape(v):
    return v.replace("\\,", ",").replace("\\;", ";").replace("\\n", " ").replace("\\\\", "\\").strip()


def parse_vcards(text):
    """[{"name": str, "numbers": [str, ...]}] for every card with at least one number, sorted by name."""
    people, name, nums = [], "", []
    for line in _unfold(text):
        key, _, value = line.partition(":")
        prop = key.split(";", 1)[0].upper()
        if prop == "BEGIN":
            name, nums = "", []
        elif prop == "FN":
            name = _unescape(value)
        elif prop == "TEL":
            n = value.strip()
            if n and n not in nums:
                nums.append(n)
        elif prop == "END" and nums:
            people.append({"name": name or nums[0], "numbers": nums})
    people.sort(key=lambda p: p["name"].casefold())
    return people


def pull(address, timeout=45):
    """The phone's contacts (see parse_vcards). Raises ContactsError with a short reason."""
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def call(path, iface, method, args, rtype=None, t=10000):
        return bus.call_sync(OBEX, path, iface, method, args, GLib.VariantType(rtype) if rtype else None,
                             Gio.DBusCallFlags.NONE, t, None)
    try:
        # A first pull waits for "Allow access?" on the phone: give the person time to answer it.
        session = call(OBEX_ROOT, CLIENT, "CreateSession",
                       GLib.Variant("(sa{sv})", (address, {"Target": GLib.Variant("s", "pbap")})), "(o)", 60000).unpack()[0]
    except GLib.Error as e:
        raise ContactsError(f"no phonebook access ({e.message})")
    fname = None
    try:
        call(session, PBAP, "Select", GLib.Variant("(ss)", ("int", "pb")))
        filters = {"Format": GLib.Variant("s", "vcard30"), "Fields": GLib.Variant("as", ["FN", "TEL"])}
        transfer, props = call(session, PBAP, "PullAll", GLib.Variant("(sa{sv})", ("", filters)),
                               "(oa{sv})").unpack()
        fname = props.get("Filename")
        end = time.time() + timeout
        status = "queued"
        while time.time() < end:
            try:
                status = call(transfer, PROPS, "Get", GLib.Variant("(ss)", (TRANSFER, "Status")), "(v)").unpack()[0]
            except GLib.Error:
                status = "complete"          # the transfer object goes away once it is done
            if status in ("complete", "error"):
                break
            time.sleep(0.2)
        if status != "complete" or not fname or not os.path.exists(fname):
            raise ContactsError(f"contacts transfer {status}")
        with open(fname, encoding="utf-8", errors="replace") as f:
            return parse_vcards(f.read())
    except GLib.Error as e:
        raise ContactsError(e.message)
    finally:
        if fname:
            try:
                os.unlink(fname)
            except OSError:
                pass
        try:
            call(OBEX_ROOT, CLIENT, "RemoveSession", GLib.Variant("(o)", (session,)))
        except GLib.Error:
            pass
