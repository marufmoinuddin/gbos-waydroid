// Phone calls in the Phone Hub menu: the call section (who, how long, where the sound is, and its buttons) and the
// Call dialog (contacts search and a keypad). gb-phone-bridge does the work: it writes the calls to
// <runDir>/gb-phone-call.json, which the section watches, and takes {"t":"callui"} / {"t":"contacts"} requests on its
// control socket. Calls placed or answered here go over Bluetooth hands-free, so their sound is on this PC.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const PAIR_SETTINGS_WM = 'org.gnome.Settings';
const PAIR_PHONE_WM = 'com.gbos.offstage.app_com_android_settings';
let _pairPlaceId = 0;

// Puts the two pairing windows side by side: this PC's Bluetooth settings on the left, the phone's Settings on the
// right. Only the compositor can place windows on Wayland. They are placed when both are up and again if one changes
// size (the phone window turns portrait with its first frame), never because one moved: a drag is the person's.
function placePairWindows() {
    if (_pairPlaceId)
        GLib.source_remove(_pairPlaceId);
    let ticks = 0, settled = 0, sizes = '';
    _pairPlaceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
        const wins = global.get_window_actors().map(a => a.meta_window);
        const left = wins.find(w => w.get_wm_class() === PAIR_SETTINGS_WM);
        const right = wins.find(w => w.get_wm_class() === PAIR_PHONE_WM);
        if (left && right) {
            settled++;
            const l = left.get_frame_rect(), r = right.get_frame_rect();
            const now = `${l.width}x${l.height} ${r.width}x${r.height}`;
            if (now !== sizes) {
                for (const w of [left, right]) {
                    if (w.maximized_horizontally || w.maximized_vertically)
                        w.unmaximize(3);           // both directions
                }
                const area = left.get_work_area_current_monitor();
                const gap = 16;
                const rw = Math.min(r.width, Math.floor((area.width - gap) / 2));
                const lw = Math.min(l.width, area.width - gap - rw);
                const lh = Math.min(l.height, area.height), rh = Math.min(r.height, area.height);
                const x = area.x + Math.floor((area.width - lw - gap - rw) / 2);
                left.move_resize_frame(true, x, area.y + Math.floor((area.height - lh) / 2), lw, lh);
                right.move_resize_frame(true, x + lw + gap, area.y + Math.floor((area.height - rh) / 2), rw, rh);
                sizes = `${lw}x${lh} ${rw}x${rh}`;
            }
        }
        if (++ticks < 40 && settled < 15)
            return GLib.SOURCE_CONTINUE;
        _pairPlaceId = 0;
        return GLib.SOURCE_REMOVE;
    });
}

// --- pairing watch: after Pair phone, hear BlueZ say that a phone has finished pairing
const HFP_AG_UUID = '0000111f-0000-1000-8000-00805f9b34fb';
const PAIR_WATCH_S = 300;         // how long the person has to finish pairing
let _pairWatch = null;

export function stopPairWatch() {
    const w = _pairWatch;
    _pairWatch = null;
    if (!w)
        return;
    w.bus.signal_unsubscribe(w.sub);
    for (const id of [...w.polls.values(), w.timer, w.done]) {
        if (id)
            GLib.source_remove(id);
    }
}

// Calls onPaired once, a moment after a device that does hands-free calls becomes paired. A new pairing lists what the
// device can do only after a second or two, so each newly paired device is asked for a while before it is passed over.
function watchForPairing(onPaired, bus = Gio.DBus.system) {
    stopPairWatch();
    const w = {bus, sub: 0, timer: 0, done: 0, polls: new Map()};
    _pairWatch = w;
    const found = () => {
        for (const id of w.polls.values())
            GLib.source_remove(id);
        w.polls.clear();
        w.done = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            w.done = 0;
            stopPairWatch();
            onPaired();
            return GLib.SOURCE_REMOVE;
        });
    };
    const check = path => {
        let tries = 0;
        w.polls.set(path, GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            bus.call('org.bluez', path, 'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', ['org.bluez.Device1']), null, Gio.DBusCallFlags.NONE, 3000, null, (b, res) => {
                    let props;
                    try {
                        [props] = b.call_finish(res).recursiveUnpack();
                    } catch (_e) {
                        return;
                    }
                    if (_pairWatch === w && !w.done && props.Paired && props.UUIDs?.includes(HFP_AG_UUID))
                        found();
                });
            if (++tries < 30)
                return GLib.SOURCE_CONTINUE;
            w.polls.delete(path);
            return GLib.SOURCE_REMOVE;
        }));
    };
    w.sub = bus.signal_subscribe('org.bluez', 'org.freedesktop.DBus.Properties', 'PropertiesChanged', null,
        'org.bluez.Device1', Gio.DBusSignalFlags.NONE, (_c, _s, path, _i, _sig, params) => {
            const [, changed] = params.recursiveUnpack();
            if (changed.Paired === true && !w.done && !w.polls.has(path))
                check(path);
        });
    w.timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, PAIR_WATCH_S, () => {
        w.timer = 0;
        stopPairWatch();
        return GLib.SOURCE_REMOVE;
    });
}
// --- end of pairing watch

// Pairing is done: the two windows that were opened for it go, so the dialer comes back to a clear screen.
function closePairWindows() {
    if (_pairPlaceId) {
        GLib.source_remove(_pairPlaceId);
        _pairPlaceId = 0;
    }
    for (const actor of global.get_window_actors()) {
        const win = actor.meta_window;
        if ([PAIR_SETTINGS_WM, PAIR_PHONE_WM].includes(win.get_wm_class()))
            win.delete(global.get_current_time());
    }
}

// Both pairing screens are on their way: open this PC's half, put the two side by side and say what to do.
function showPairScreens(onPaired) {
    if (onPaired)
        watchForPairing(() => {
            closePairWindows();
            onPaired();
        });
    try {
        GLib.spawn_command_line_async('gnome-control-center bluetooth');
    } catch (_e) {
        // the message below says where to go
    }
    placePairWindows();
    Main.notify('Pair your phone',
        'When the phone window shows Pair new device (if it doesn\'t, open Connected devices → Pair new device), ' +
        'pick your phone in this PC\'s Bluetooth settings.');
}

const VERTICAL = Clutter.Orientation?.VERTICAL !== undefined
    ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true};

const STATE_TEXT = {
    ringing: 'Incoming call', waiting: 'Call waiting', dialing: 'Calling…', alerting: 'Ringing…',
    active: 'On call', held: 'On hold',
};
const MAX_RESULTS = 60;
const CALL_SUBTITLE = 'Calls from your phone, with the sound on this PC';

/* One JSON request on the bridge's control socket; done(reply object, or null if the bridge did not answer). */
export function bridgeRequest(sock, obj, done) {
    const client = new Gio.SocketClient({timeout: 60});
    client.connect_async(new Gio.UnixSocketAddress({path: sock}), null, (c, res) => {
        let conn;
        try {
            conn = c.connect_finish(res);
        } catch (_e) {
            done(null);
            return;
        }
        const line = new TextEncoder().encode(`${JSON.stringify(obj)}\n`);
        conn.get_output_stream().write_bytes_async(new GLib.Bytes(line), GLib.PRIORITY_DEFAULT, null, (o, r) => {
            try {
                o.write_bytes_finish(r);
            } catch (_e) {
                conn.close(null);
                done(null);
                return;
            }
            const input = new Gio.DataInputStream({base_stream: conn.get_input_stream()});
            input.read_line_async(GLib.PRIORITY_DEFAULT, null, (s, r2) => {
                let reply = null;
                try {
                    const [text] = s.read_line_finish_utf8(r2);
                    reply = text ? JSON.parse(text) : null;
                } catch (_e) {
                    reply = null;
                }
                conn.close(null);
                done(reply);
            });
        });
    });
}

function _duration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// The pieces follow Material You, like the phone's own dialer: letter avatars, round controls, tall pills.
const KEY_LETTERS = {2: 'ABC', 3: 'DEF', 4: 'GHI', 5: 'JKL', 6: 'MNO', 7: 'PQRS', 8: 'TUV', 9: 'WXYZ'};
const AVATAR_COLORS = 6;       // .gbos-avatar-0 … -5 in the stylesheet

// A round avatar: the name's first letter on a colour that stays with that name, or a person for a bare number.
function _avatar(name, big = false) {
    const first = [...(name ?? '').trim()][0] ?? '';
    const letter = /\p{L}/u.test(first);
    let hash = 0;
    for (const ch of name ?? '')
        hash = (hash * 31 + ch.codePointAt(0)) % 9973;
    return new St.Bin({
        style_class: `gbos-avatar ${big ? 'gbos-avatar-big' : ''} gbos-avatar-${letter ? hash % AVATAR_COLORS : 0}`,
        y_align: Clutter.ActorAlign.CENTER, x_align: Clutter.ActorAlign.CENTER,
        child: letter
            ? new St.Label({text: first.toUpperCase(), x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER})
            : new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: big ? 30 : 18}),
    });
}

// A wide pill: icon and word (Answer, Decline, Hang up, Call).
function _pill(label, icon, kind, onClick) {
    const box = new St.BoxLayout({style_class: 'gbos-call-btn-box', x_align: Clutter.ActorAlign.CENTER});
    box.add_child(new St.Icon({icon_name: icon, icon_size: 18}));
    box.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
    const btn = new St.Button({style_class: `gbos-call-btn gbos-call-btn-${kind}`, child: box,
        can_focus: true, x_expand: true, accessible_name: label});
    btn.connect('clicked', onClick);
    return btn;
}

// A round control with its word underneath (Mute, Keypad, Talk here); on: filled in, like the phone's toggles.
function _round(label, icon, on, onClick) {
    const col = new St.BoxLayout({style_class: 'gbos-call-control', ...VERTICAL});
    const btn = new St.Button({style_class: `gbos-call-round ${on ? 'gbos-call-round-on' : ''}`,
        child: new St.Icon({icon_name: icon, icon_size: 22}), can_focus: true,
        x_align: Clutter.ActorAlign.CENTER, accessible_name: label});
    btn.connect('clicked', onClick);
    col.add_child(btn);
    col.add_child(new St.Label({text: label, style_class: 'gbos-call-caption', x_align: Clutter.ActorAlign.CENTER}));
    return col;
}

/*
 * The calls the phone has right now, as a menu item that hides itself when there are none. onState(state) is told
 * 'ringing', 'call' or null whenever that changes (the top-bar icon shows it). openKeypad() opens the keypad for tones.
 */
export class CallSection {
    constructor({runDir, sock, onState, openKeypad}) {
        this._sock = sock;
        this._onState = onState;
        this._openKeypad = openKeypad;
        this._state = null;
        this.board = {bt: false, calls: [], muted: false};
        this._errors = new Map();      // call id -> a failed button's message, shown under it

        this.item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const wrap = new St.BoxLayout({style_class: 'gbos-call-wrap', x_expand: true, ...VERTICAL});
        this._box = new St.BoxLayout({style_class: 'gbos-call', x_expand: true, ...VERTICAL});
        wrap.add_child(this._box);
        this.item.add_child(wrap);
        this.item.visible = false;

        this._file = Gio.File.new_for_path(GLib.build_filenamev([runDir, 'gb-phone-call.json']));
        this._monitor = this._file.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._monitorId = this._monitor.connect('changed', () => this._reloadSoon());
        this._reloadId = 0;
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            // the watch above is not relied on alone: a missed change would hide an incoming call
            if (this._read() !== this._text)
                this._reload();
            else
                this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        this._durations = [];
        this._reload();
    }

    get bt() {
        return !!this.board.bt;
    }

    _reloadSoon() {
        if (this._reloadId)
            return;
        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._reloadId = 0;
            this._reload();
            return GLib.SOURCE_REMOVE;
        });
    }

    _read() {
        try {
            const [ok, bytes] = this._file.load_contents(null);
            return ok ? new TextDecoder().decode(bytes) : '';
        } catch (_e) {
            return '';       // no file yet (no bridge, or it never saw a call): no calls
        }
    }

    _reload() {
        let board = {bt: false, calls: [], muted: false};
        this._text = this._read();
        try {
            if (this._text)
                board = JSON.parse(this._text);
        } catch (_e) {
            // not readable as calls: show none
        }
        this.board = board;
        const calls = board.calls ?? [];
        for (const id of [...this._errors.keys()]) {
            if (!calls.some(c => c.id === id))
                this._errors.delete(id);
        }
        this._render();
        const state = calls.some(c => c.state === 'ringing' || c.state === 'waiting') ? 'ringing'
            : calls.length ? 'call' : null;
        if (state !== this._state) {
            this._state = state;
            this._onState?.(state);
        }
    }

    _render() {
        this._box.destroy_all_children();
        this._durations = [];
        const calls = this.board.calls ?? [];
        this.item.visible = calls.length > 0;
        for (const c of calls) {
            const row = new St.BoxLayout({style_class: 'gbos-call-row', x_expand: true, ...VERTICAL});
            const name = c.name || c.number || 'Unknown caller';
            const avatar = _avatar(c.name, true);
            avatar.x_expand = false;
            const centred = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER});
            centred.add_child(avatar);
            row.add_child(centred);
            const who = new St.BoxLayout({style_class: 'gbos-call-who', x_expand: true, ...VERTICAL});
            who.add_child(new St.Label({text: name, style_class: 'gbos-call-name',
                x_align: Clutter.ActorAlign.CENTER}));
            const detail = new St.Label({style_class: 'gbos-call-detail', x_align: Clutter.ActorAlign.CENTER});
            who.add_child(detail);
            row.add_child(who);
            this._durations.push({c, detail});

            const err = this._errors.get(c.id);
            if (err) {
                const e = new St.Label({text: err, style_class: 'gbos-call-error'});
                e.clutter_text.line_wrap = true;
                row.add_child(e);
            }

            const can = c.can ?? [];
            const act = op => () => this._act(op, c);
            const controls = new St.BoxLayout({style_class: 'gbos-call-controls', x_align: Clutter.ActorAlign.CENTER});
            if (can.includes('mute')) {
                const muted = !!this.board.muted;
                controls.add_child(_round(muted ? 'Unmute' : 'Mute',
                    muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic',
                    muted, act(muted ? 'unmute' : 'mute')));
            }
            if (can.includes('keypad'))
                controls.add_child(_round('Keypad', 'input-dialpad-symbolic', false, () => this._openKeypad?.()));
            if (can.includes('talk-here'))
                controls.add_child(_round('Talk here', 'audio-speakers-symbolic', false, act('talk-here')));
            if (controls.get_n_children())
                row.add_child(controls);

            const btns = new St.BoxLayout({style_class: 'gbos-call-btns', x_expand: true});
            btns.layout_manager.homogeneous = true;
            if (can.includes('decline'))
                btns.add_child(_pill('Decline', 'call-stop-symbolic', 'red', act('decline')));
            if (can.includes('answer'))
                btns.add_child(_pill('Answer', 'call-start-symbolic', 'green', act('answer')));
            if (can.includes('hangup'))
                btns.add_child(_pill('Hang up', 'call-stop-symbolic', 'red', act('hangup')));
            if (btns.get_n_children())
                row.add_child(btns);
            this._box.add_child(row);
        }
        this._tick();
    }

    _tick() {
        for (const {c, detail} of this._durations) {
            const parts = [STATE_TEXT[c.state] ?? c.state];
            if (c.since)
                parts.push(_duration(Date.now() - c.since));
            if (c.state !== 'ringing' && c.state !== 'waiting')
                parts.push(c.sound === 'pc' ? 'on this PC' : 'on the phone');
            if (c.name && c.number && c.name !== c.number)
                parts.push(c.number);
            detail.text = parts.join(' • ');
        }
    }

    _act(op, c) {
        bridgeRequest(this._sock, {t: 'callui', op, key: c.key ?? ''}, reply => {
            if (reply?.ok) {
                this._errors.delete(c.id);
            } else {
                this._errors.set(c.id, reply?.error
                    ? `${reply.error[0].toUpperCase()}${reply.error.slice(1)}`
                    : 'The phone bridge did not answer.');
            }
            this._render();
        });
    }

    destroy() {
        if (this._tickId)
            GLib.Source.remove(this._tickId);
        if (this._reloadId)
            GLib.Source.remove(this._reloadId);
        this._tickId = this._reloadId = 0;
        if (this._monitor) {
            this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
        }
        this.item.destroy();
    }
}

function _digits(s) {
    return (s ?? '').replace(/[^0-9]/g, '');
}

function _looksLikeNumber(s) {
    return /^[0-9+*#()\-.\s]+$/.test(s.trim()) && /[0-9*#]/.test(s);
}

/*
 * Start a call from the phone (mode 'call'): search the phone's contacts or type a number, with a keypad. Or, during a
 * call (mode 'tones'), a keypad whose keys go to the call as tones (phone menus: "press 1"). bt: whether the phone is
 * connected to this PC over Bluetooth for calls (without it nothing can be dialled from here).
 */
export const CallDialog = GObject.registerClass(
class CallDialog extends ModalDialog.ModalDialog {
    _init({sock, bt, mode = 'call', unlock = null, onPaired = null}) {
        super._init({styleClass: 'gbos-call-dialog'});
        this._sock = sock;
        this._unlock = unlock;     // unlock(then): the extension's PIN prompt for a locked phone
        this._onPaired = onPaired; // the phone finished pairing, after Pair phone
        this._mode = mode;
        this._contacts = [];
        this._busy = false;
        this.buttonLayout.hide();              // the dialog has its own Close and Call, as the dialer does
        this.dialogLayout.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });

        const content = new St.BoxLayout({style_class: 'gbos-dialer', ...VERTICAL});
        this.contentLayout.add_child(content);

        const header = new St.BoxLayout({style_class: 'gbos-dialer-header', x_expand: true});
        const titles = new St.BoxLayout({x_expand: true, ...VERTICAL});
        titles.add_child(new St.Label({text: mode === 'tones' ? 'Keypad' : 'Phone', style_class: 'gbos-dialer-title'}));
        this._sub = new St.Label({style_class: 'gbos-dialer-sub', text: mode === 'tones'
            ? 'Each key goes to the call as a tone.'
            : bt ? CALL_SUBTITLE : 'Connecting to your phone over Bluetooth…'});
        this._sub.clutter_text.line_wrap = true;
        titles.add_child(this._sub);
        header.add_child(titles);
        if (mode === 'call') {
            // For when Call says the phone needs pairing again.
            this._pairBtn = new St.Button({label: 'Pair phone', style_class: 'gbos-call-chip', can_focus: true,
                y_align: Clutter.ActorAlign.CENTER});
            this._pairBtn.connect('clicked', () => this._pair());
            header.add_child(this._pairBtn);
        }
        // The mic, as GNOME's own mic mute has it: shown before a call too, since a call placed here uses it.
        this._micBtn = new St.Button({style_class: 'gbos-call-chip', can_focus: true,
            y_align: Clutter.ActorAlign.CENTER});
        this._micBtn.connect('clicked', () => this._toggleMic());
        header.add_child(this._micBtn);
        const close = new St.Button({style_class: 'gbos-dialer-close', can_focus: true, accessible_name: 'Close',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 16}),
            y_align: Clutter.ActorAlign.CENTER});
        close.connect('clicked', () => this.close());
        header.add_child(close);
        content.add_child(header);
        this._showMic(null);
        this._micRequest('mic');

        this._entry = new St.Entry({
            style_class: 'gbos-call-entry', can_focus: true, x_expand: true,
            hint_text: mode === 'tones' ? '' : 'Search contacts or type a number',
        });
        if (mode === 'call')
            this._entry.set_primary_icon(new St.Icon({icon_name: 'system-search-symbolic', icon_size: 16}));
        this._sent = 0;            // tones mode: how much of the entry has gone to the call already
        this._entry.clutter_text.connect('text-changed', () => (mode === 'tones' ? this._sendTones() : this._filter()));
        this._entry.clutter_text.connect('activate', () => this._call());

        const body = new St.BoxLayout({style_class: 'gbos-call-body', x_expand: true,
            x_align: mode === 'tones' ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL});
        const pad = new St.BoxLayout({style_class: 'gbos-dialpad', ...VERTICAL});
        pad.add_child(this._keypad());
        if (mode === 'call') {
            const left = new St.BoxLayout({style_class: 'gbos-call-left', x_expand: true, ...VERTICAL});
            left.add_child(this._entry);
            this._results = new St.BoxLayout({style_class: 'gbos-call-results', x_expand: true, ...VERTICAL});
            const scroll = new St.ScrollView({
                style_class: 'gbos-call-results-scroll', x_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
            });
            if (typeof scroll.set_child === 'function')
                scroll.set_child(this._results);
            else
                scroll.add_child(this._results);
            left.add_child(scroll);
            this._note = new St.Label({style_class: 'gbos-call-note', text: 'Loading contacts…'});
            this._note.clutter_text.line_wrap = true;
            this._results.add_child(this._note);
            body.add_child(left);

            const actions = new St.BoxLayout({style_class: 'gbos-dialpad-actions', x_expand: true});
            actions.add_child(_pill('Call', 'call-start-symbolic', 'green', () => this._call()));
            const back = new St.Button({style_class: 'gbos-dialpad-back', can_focus: true,
                accessible_name: 'Delete', child: new St.Icon({icon_name: 'edit-clear-symbolic', icon_size: 18})});
            back.connect('clicked', () => {
                this._entry.text = this._entry.text.slice(0, -1);
            });
            actions.add_child(back);
            pad.add_child(actions);
        } else {
            content.add_child(this._entry);
        }
        body.add_child(pad);
        content.add_child(body);

        this._status = new St.Label({style_class: 'gbos-dialer-status', text: ''});
        this._status.clutter_text.line_wrap = true;
        content.add_child(this._status);

        this.setInitialKeyFocus(this._entry);
        this._gone = false;
        this.connect('destroy', () => (this._gone = true));
        if (mode === 'call') {
            if (bt)
                this._loadContacts();
            else
                this._connectPhone();         // the contacts come over the same Bluetooth link
        }
    }

    _connectPhone() {
        bridgeRequest(this._sock, {t: 'callui', op: 'connect'}, reply => {
            if (this._gone)
                return;
            this._sub.text = reply?.ok ? CALL_SUBTITLE : (reply?.error ?? 'The phone bridge did not answer.');
            this._loadContacts();
        });
    }

    // Sets up both screens for pairing: the phone's Settings in a window here (the phone is only findable while its
    // "Pair new device" page is open) and GNOME's Bluetooth settings. An old pairing is forgotten first, and only after
    // a second press. This modal window would sit over both, so it closes once they are on their way.
    _pair() {
        if (this._pairing)
            return;
        this._pairing = true;
        const op = this._pairArmed ? 'pair' : 'pairinfo';
        if (op === 'pair')
            this._status.text = 'Opening your phone…';
        bridgeRequest(this._sock, {t: 'callui', op}, reply => {
            this._pairing = false;
            if (this._gone)
                return;
            if (!reply?.ok) {
                if (reply?.locked && this._unlock) {
                    // the PIN prompt takes over; this dialog is gone by the time the phone is unlocked
                    const sock = this._sock, onPaired = this._onPaired;
                    this.close();
                    this._unlock(() => bridgeRequest(sock, {t: 'callui', op: 'pair'}, again => {
                        if (again?.ok)
                            showPairScreens(onPaired);
                        else
                            Main.notify('Pair your phone', again?.error || 'The phone bridge did not answer.');
                    }));
                    return;
                }
                this._status.text = reply?.error || 'The phone bridge did not answer.';
                return;
            }
            if (op === 'pairinfo') {
                this._pairArmed = true;
                if (reply.paired > 0) {
                    this._pairBtn.label = 'Forget and pair';
                    this._status.text = 'This forgets the old pairing with your phone on this PC, then opens both ' +
                        'Bluetooth screens. Press Forget and pair to go on.';
                } else {
                    this._pair();
                }
                return;
            }
            this.close();
            showPairScreens(this._onPaired);
        });
    }

    _keypad() {
        const grid = new St.BoxLayout({style_class: 'gbos-keypad', ...VERTICAL});
        for (const keys of [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['*', '0', '#']]) {
            const row = new St.BoxLayout({style_class: 'gbos-keypad-row'});
            for (const k of keys) {
                const face = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER, ...VERTICAL});
                face.add_child(new St.Label({text: k, style_class: 'gbos-keypad-digit',
                    x_align: Clutter.ActorAlign.CENTER}));
                face.add_child(new St.Label({text: KEY_LETTERS[k] ?? ' ', style_class: 'gbos-keypad-letters',
                    x_align: Clutter.ActorAlign.CENTER}));
                const b = new St.Button({child: face, style_class: 'gbos-keypad-key', can_focus: true,
                    accessible_name: k});
                b.connect('clicked', () => this._press(k));
                row.add_child(b);
            }
            grid.add_child(row);
        }
        return grid;
    }

    // muted: true / false, or null while not known yet
    _showMic(muted) {
        this._muted = muted;
        const box = new St.BoxLayout({style_class: 'gbos-call-btn-box', x_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({
            icon_name: muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic',
            icon_size: 16,
        }));
        box.add_child(new St.Label({text: muted === null ? 'Mic' : muted ? 'Muted' : 'Mic on',
            y_align: Clutter.ActorAlign.CENTER}));
        this._micBtn.set_child(box);
        if (muted)
            this._micBtn.add_style_class_name('gbos-call-chip-on');
        else
            this._micBtn.remove_style_class_name('gbos-call-chip-on');
    }

    _micRequest(op) {
        bridgeRequest(this._sock, {t: 'callui', op}, reply => {
            if (reply && typeof reply.muted === 'boolean')
                this._showMic(reply.muted);
            else if (op !== 'mic')
                this._status.text = reply?.error ?? 'The phone bridge did not answer.';
        });
    }

    _toggleMic() {
        this._micRequest(this._muted ? 'unmute' : 'mute');
    }

    _press(k) {
        this._entry.text += k;       // in tones mode, text-changed sends it (as it does for keys typed on the keyboard)
    }

    _sendTones() {
        const text = this._entry.text;
        const digits = text.slice(this._sent).replace(/[^0-9*#]/g, '');
        this._sent = text.length;
        if (!digits)
            return;
        bridgeRequest(this._sock, {t: 'callui', op: 'tones', digits}, reply => {
            this._status.text = reply?.ok ? '' : (reply?.error ?? 'The phone bridge did not answer.');
        });
    }

    _loadContacts() {
        bridgeRequest(this._sock, {t: 'contacts'}, reply => {
            if (!this._results)
                return;
            this._contacts = reply?.contacts ?? [];
            this._contactsError = reply ? reply.error ?? '' : 'The phone bridge did not answer.';
            this._filter();
        });
    }

    _matches() {
        const q = this._entry.text.trim().toLowerCase();
        const qd = _digits(q);
        const rows = [];
        for (const p of this._contacts) {
            const n = p.name.toLowerCase();
            const byName = q && n.includes(q);
            for (const num of p.numbers) {
                if (!q || byName || (qd.length >= 2 && _digits(num).includes(qd)))
                    rows.push({name: p.name, number: num, rank: !q ? 1 : n.startsWith(q) ? 0 : 1});
            }
        }
        rows.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
        return rows;
    }

    _filter() {
        if (!this._results)
            return;
        this._results.destroy_all_children();
        const rows = this._matches();
        this._top = rows[0] ?? null;
        for (const r of rows.slice(0, MAX_RESULTS)) {
            const box = new St.BoxLayout({style_class: 'gbos-call-result-box', x_expand: true});
            box.add_child(_avatar(r.name));
            const text = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER, ...VERTICAL});
            text.add_child(new St.Label({text: r.name, style_class: 'gbos-call-result-name'}));
            if (r.number !== r.name)          // a contact saved as just a number shows it once
                text.add_child(new St.Label({text: r.number, style_class: 'gbos-call-result-number'}));
            box.add_child(text);
            const b = new St.Button({style_class: 'gbos-call-result', child: box, x_expand: true, can_focus: true});
            b.connect('clicked', () => this._dial(r.number, r.name));
            this._results.add_child(b);
        }
        if (!rows.length) {
            const text = this._contactsError
                || (this._contacts.length ? 'No contact matches. Press Call to dial what you typed.' : 'No contacts.');
            const note = new St.Label({style_class: 'gbos-call-note', text});
            note.clutter_text.line_wrap = true;
            this._results.add_child(note);
        }
    }

    _call() {
        if (this._mode === 'tones') {
            this.close();
            return;
        }
        const text = this._entry.text.trim();
        if (_looksLikeNumber(text))
            this._dial(text, null);
        else if (this._top)
            this._dial(this._top.number, this._top.name);
    }

    _dial(number, name) {
        if (this._busy)
            return;
        this._busy = true;
        this._status.text = `Calling ${name || number}…`;
        bridgeRequest(this._sock, {t: 'callui', op: 'dial', number}, reply => {
            this._busy = false;
            if (reply?.ok) {
                this.close();
                return;
            }
            this._status.text = reply?.error || 'The phone bridge did not answer.';
        });
    }
});
