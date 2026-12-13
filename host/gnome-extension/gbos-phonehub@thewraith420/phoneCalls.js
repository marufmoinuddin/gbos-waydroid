// Phone calls in the Phone Hub menu: the call section (who, how long, where the sound is, and its buttons) and the
// Call dialog (contacts search and a keypad). gb-phone-bridge does the work: it writes the calls to
// <runDir>/gb-phone-call.json, which the section watches, and takes {"t":"callui"} / {"t":"contacts"} requests on its
// control socket. Calls placed or answered here go over Bluetooth hands-free, so their sound is on this PC.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const VERTICAL = Clutter.Orientation?.VERTICAL !== undefined
    ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true};

const STATE_TEXT = {
    ringing: 'Incoming call', waiting: 'Call waiting', dialing: 'Calling…', alerting: 'Ringing…',
    active: 'On call', held: 'On hold',
};
const MAX_RESULTS = 60;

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

function _pill(label, icon, kind, onClick) {
    const box = new St.BoxLayout({style_class: 'gbos-call-btn-box', x_align: Clutter.ActorAlign.CENTER});
    if (icon)
        box.add_child(new St.Icon({icon_name: icon, icon_size: 14}));
    box.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
    const btn = new St.Button({style_class: `gbos-call-btn ${kind ? `gbos-call-btn-${kind}` : ''}`, child: box,
        can_focus: true, x_expand: true});
    btn.connect('clicked', onClick);
    return btn;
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

    _reload() {
        let board = {bt: false, calls: [], muted: false};
        try {
            const [ok, bytes] = this._file.load_contents(null);
            if (ok)
                board = JSON.parse(new TextDecoder().decode(bytes));
        } catch (_e) {
            // no file yet (no bridge, or it never saw a call): no calls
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
            const top = new St.BoxLayout({style_class: 'gbos-call-top', x_expand: true});
            top.add_child(new St.Icon({icon_name: 'call-start-symbolic', style_class: 'gbos-call-icon'}));
            const who = new St.BoxLayout({x_expand: true, ...VERTICAL});
            const name = c.name || c.number || 'Unknown caller';
            who.add_child(new St.Label({text: name, style_class: 'gbos-call-name'}));
            const detail = new St.Label({style_class: 'gbos-call-detail', opacity: 210});
            who.add_child(detail);
            top.add_child(who);
            row.add_child(top);
            this._durations.push({c, detail});

            const err = this._errors.get(c.id);
            if (err) {
                const e = new St.Label({text: err, style_class: 'gbos-call-error'});
                e.clutter_text.line_wrap = true;
                row.add_child(e);
            }

            const btns = new St.BoxLayout({style_class: 'gbos-call-btns', x_expand: true});
            btns.layout_manager.homogeneous = true;
            const can = c.can ?? [];
            const act = op => () => this._act(op, c);
            if (can.includes('answer'))
                btns.add_child(_pill('Answer', 'call-start-symbolic', 'green', act('answer')));
            if (can.includes('decline'))
                btns.add_child(_pill('Decline', 'call-stop-symbolic', 'red', act('decline')));
            if (can.includes('talk-here'))
                btns.add_child(_pill('Talk here', 'audio-speakers-symbolic', '', act('talk-here')));
            if (can.includes('mute')) {
                const muted = !!this.board.muted;
                btns.add_child(_pill(muted ? 'Unmute' : 'Mute',
                    muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic',
                    muted ? 'on' : '', act(muted ? 'unmute' : 'mute')));
            }
            if (can.includes('keypad'))
                btns.add_child(_pill('Keypad', 'input-dialpad-symbolic', '', () => this._openKeypad?.()));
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
    _init({sock, bt, mode = 'call'}) {
        super._init({styleClass: 'prompt-dialog gbos-call-dialog'});
        this._sock = sock;
        this._mode = mode;
        this._contacts = [];
        this._busy = false;

        const content = new Dialog.MessageDialogContent({
            title: mode === 'tones' ? 'Keypad' : 'Call',
            description: mode === 'tones'
                ? 'Each key goes to the call as a tone.'
                : bt ? 'From your phone • the call’s sound plays on this PC'
                    : 'Connect your phone to this PC over Bluetooth to call from here.',
        });
        this.contentLayout.add_child(content);

        this._entry = new St.Entry({
            style_class: 'gbos-call-entry', can_focus: true, x_expand: true,
            hint_text: mode === 'tones' ? '' : 'Name or number',
        });
        this._sent = 0;            // tones mode: how much of the entry has gone to the call already
        this._entry.clutter_text.connect('text-changed', () => (mode === 'tones' ? this._sendTones() : this._filter()));
        this._entry.clutter_text.connect('activate', () => this._call());
        // The mic, as GNOME's own mic mute has it: shown before a call too, since a call placed here uses it.
        this._micBtn = new St.Button({style_class: 'gbos-call-btn gbos-call-mic', can_focus: true});
        this._micBtn.connect('clicked', () => this._toggleMic());
        const entryRow = new St.BoxLayout({style_class: 'gbos-call-entry-row', x_expand: true});
        entryRow.add_child(this._entry);
        entryRow.add_child(this._micBtn);
        content.add_child(entryRow);
        this._showMic(null);
        this._micRequest('mic');

        const body = new St.BoxLayout({style_class: 'gbos-call-body', x_expand: true,
            x_align: mode === 'tones' ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL});
        if (mode === 'call') {
            this._results = new St.BoxLayout({style_class: 'gbos-call-results', x_expand: true, ...VERTICAL});
            const scroll = new St.ScrollView({
                style_class: 'gbos-call-results-scroll', x_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
            });
            if (typeof scroll.set_child === 'function')
                scroll.set_child(this._results);
            else
                scroll.add_child(this._results);
            body.add_child(scroll);
            this._note = new St.Label({style_class: 'gbos-call-note', text: 'Loading contacts…'});
            this._note.clutter_text.line_wrap = true;
            this._results.add_child(this._note);
        }
        body.add_child(this._keypad());
        content.add_child(body);

        this._status = new St.Label({style_class: 'prompt-dialog-error-label', text: ''});
        this._status.clutter_text.line_wrap = true;
        content.add_child(this._status);

        this._buttons = mode === 'tones'
            ? [{label: 'Close', action: () => this.close(), key: Clutter.KEY_Escape, default: true}]
            : [{label: 'Cancel', action: () => this.close(), key: Clutter.KEY_Escape},
                {label: 'Call', action: () => this._call(), default: true}];
        this.setButtons(this._buttons);
        this.setInitialKeyFocus(this._entry);
        if (mode === 'call')
            this._loadContacts();
    }

    _keypad() {
        const grid = new St.BoxLayout({style_class: 'gbos-keypad', ...VERTICAL});
        for (const keys of [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['*', '0', '#']]) {
            const row = new St.BoxLayout({style_class: 'gbos-keypad-row'});
            for (const k of keys) {
                const b = new St.Button({label: k, style_class: 'gbos-keypad-key', can_focus: true});
                b.connect('clicked', () => this._press(k));
                row.add_child(b);
            }
            grid.add_child(row);
        }
        if (this._mode === 'call') {
            const back = new St.Button({style_class: 'gbos-keypad-key gbos-keypad-back', can_focus: true,
                child: new St.Icon({icon_name: 'edit-clear-symbolic', icon_size: 16}), x_expand: true});
            back.connect('clicked', () => {
                this._entry.text = this._entry.text.slice(0, -1);
            });
            grid.add_child(back);
        }
        return grid;
    }

    // muted: true / false, or null while not known yet
    _showMic(muted) {
        this._muted = muted;
        const box = new St.BoxLayout({style_class: 'gbos-call-btn-box', x_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({
            icon_name: muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic',
            icon_size: 14,
        }));
        box.add_child(new St.Label({text: muted === null ? 'Mic' : muted ? 'Muted' : 'Mic on',
            y_align: Clutter.ActorAlign.CENTER}));
        this._micBtn.set_child(box);
        if (muted)
            this._micBtn.add_style_class_name('gbos-call-btn-on');
        else
            this._micBtn.remove_style_class_name('gbos-call-btn-on');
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
            const box = new St.BoxLayout({style_class: 'gbos-call-result-box', x_expand: true, ...VERTICAL});
            box.add_child(new St.Label({text: r.name, style_class: 'gbos-call-result-name'}));
            if (r.number !== r.name)          // a contact saved as just a number shows it once
                box.add_child(new St.Label({text: r.number, style_class: 'gbos-call-result-number', opacity: 200}));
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
