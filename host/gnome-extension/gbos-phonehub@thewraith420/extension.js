import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {DeskWidgets} from './deskWidgets.js';
import {CallSection, CallDialog, stopPairWatch} from './phoneCalls.js';

const DEFAULT_BRIDGE_IP = '127.0.0.1';
// The PIN prompt, offered to the phone-link scripts (the Continue launcher, notification clicks), which cannot show a
// shell dialog themselves. On the shell's own bus connection: call it at org.gnome.Shell, this path.
const DBUS_PATH = '/io/github/thewraith420/GbosPhoneHub';
const DBUS_IFACE = `<node>
  <interface name="io.github.thewraith420.GbosPhoneHub">
    <method name="AskPin">
      <arg type="s" direction="in" name="what"/>
      <arg type="b" direction="out" name="unlocked"/>
    </method>
  </interface>
</node>`;
const DAEMON_PORT = 8092;
const POLL_SECONDS = 5;
const GRID_COLUMNS = 4;
const MAX_RECENT = 4;
const MAX_PINNED = 4;          // one row: the user drags apps into it and they stay
const GRID_MIN_PX = 140;       // All Apps shrinks to fit the screen, down to about two rows; below that the menu scrolls
const DOT_CLASSES = ['gbos-dot-connected', 'gbos-dot-live', 'gbos-dot-direct', 'gbos-dot-paused', 'gbos-dot-offline'];
const EXT_DIR = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);

// battery panel: icon per device kind (the phone helper's "btdevices" kinds); Adwaita has no watch icon, so one ships
// with the extension (with the Bluetooth icon in its place if it is missing)
const BATT_ICONS = {
    phone: 'phone-symbolic', earbuds: 'audio-headphones-symbolic', headset: 'audio-headset-symbolic',
    speaker: 'audio-speakers-symbolic', keyboard: 'input-keyboard-symbolic', mouse: 'input-mouse-symbolic',
    stylus: 'input-tablet-symbolic',
};
const BATT_TRACK_PX = 56;       // .gbos-batt-track width
const BATT_LOW = 20;
const BATT_EASE_MS = 200;

const VERTICAL_BOX_PROPS = Clutter.Orientation?.VERTICAL !== undefined
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

function _dndSyncOffFile() {
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_config_dir(), 'gbos', 'dnd-sync-off']));
}

// an app section of the menu folded away (its flag file exists) or shown: 'apps' (All Apps), 'recent', 'pinned'
function _collapsedFile(section) {
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_config_dir(), 'gbos', `phone-${section}-collapsed`]));
}

function _appsCollapsedFile() {
    return _collapsedFile('apps');
}

function _notifSyncOffFile() {
    return Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_config_dir(), 'gbos', 'notif-sync-off']));
}

function _setFlagFile(file, on, offMsg, label) {
    try {
        if (on) {
            file.delete(null);
        } else {
            const parent = file.get_parent()?.get_path();
            if (parent)
                GLib.mkdir_with_parents(parent, 0o700);
            file.replace_contents(new TextEncoder().encode(`${offMsg}\n`),
                null, false, Gio.FileCreateFlags.NONE, null);
        }
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            logError(e, `gbos-phonehub: ${label}`);
    }
}

function _setDndSync(on) {
    _setFlagFile(_dndSyncOffFile(), on, 'Do Not Disturb sync turned off from the Phone Hub menu', 'DND sync toggle');
}

function _setNotifSync(on) {
    _setFlagFile(_notifSyncOffFile(), on, 'Notification sync turned off from the Phone Hub menu', 'notification sync toggle');
}

function _readConfigValue(key) {
    const envVal = GLib.getenv(key);
    if (envVal)
        return envVal;

    const candidates = [
        GLib.getenv('GB_CONFIG'),
        GLib.build_filenamev([GLib.get_user_config_dir(), 'gbos', 'gbos.env']),
    ];
    const re = new RegExp(`^\\s*${key}\\s*=\\s*["']?([^\\s"'#]+)["']?`, 'm');
    for (const envPath of candidates) {
        if (!envPath || !GLib.file_test(envPath, GLib.FileTest.EXISTS))
            continue;
        try {
            const [ok, bytes] = GLib.file_get_contents(envPath);
            if (!ok || !bytes)
                continue;
            const text = new TextDecoder().decode(bytes);
            const match = text.match(re);
            if (match && match[1])
                return match[1];
        } catch (_e) {
            // Optional config file unreadable; continue to fallback.
        }
    }
    return null;
}

function _readBridgeIp() {
    return _readConfigValue('GB_BRIDGE_IP') || DEFAULT_BRIDGE_IP;
}

const APP_ICON_SIZE = 36;
const _fullBleedCache = new Map();   // icon path -> {mtime, full}

/*
 * True when the icon is a full square with opaque corners. The phone sends most launcher icons that way (an adaptive
 * icon's layers without the launcher's mask), and Android shows them as circles. Icons with transparent corners already
 * have their own shape (older apps) and are shown unchanged.
 */
function _isFullBleed(path) {
    let mtime = 0;
    try {
        mtime = Gio.File.new_for_path(path).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null)
            .get_modification_date_time()?.to_unix() ?? 0;
    } catch (_e) {
        return false;
    }
    const hit = _fullBleedCache.get(path);
    if (hit && hit.mtime === mtime)
        return hit.full;
    let full = false;
    try {
        const pb = GdkPixbuf.Pixbuf.new_from_file(path);
        if (!pb.get_has_alpha()) {
            full = true;
        } else {
            const px = pb.read_pixel_bytes().toArray();
            const n = pb.get_n_channels(), rs = pb.get_rowstride();
            const w = pb.get_width(), h = pb.get_height();
            const alpha = (x, y) => px[y * rs + x * n + 3];
            full = [alpha(0, 0), alpha(w - 1, 0), alpha(0, h - 1), alpha(w - 1, h - 1)].every(a => a > 200);
        }
    } catch (_e) {
        full = false;
    }
    _fullBleedCache.set(path, {mtime, full});
    return full;
}

/* A phone app's icon: round like on the phone when the phone sent a full square, otherwise as sent. */
function _appIcon(path) {
    if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
        return new St.Icon({icon_size: APP_ICON_SIZE, x_align: Clutter.ActorAlign.CENTER,
            icon_name: 'application-x-executable-symbolic'});
    }
    if (_isFullBleed(path)) {
        // St draws a background image clipped to the border radius (as GNOME does for round user avatars).
        const uri = Gio.File.new_for_path(path).get_uri();
        return new St.Widget({
            style_class: 'gbos-app-icon-round',
            style: `background-image: url("${uri}");`,
            x_align: Clutter.ActorAlign.CENTER,
        });
    }
    return new St.Icon({icon_size: APP_ICON_SIZE, x_align: Clutter.ActorAlign.CENTER,
        gicon: Gio.FileIcon.new(Gio.File.new_for_path(path))});
}

function _resolveAppsDir() {
    const direct = _readConfigValue('GB_APPS_DIR');
    if (direct)
        return direct;
    const state = _readConfigValue('GB_STATE') ||
        GLib.build_filenamev([GLib.get_user_cache_dir(), 'gbos']);
    return GLib.build_filenamev([state, 'apps']);
}

function _recentFilePath() {
    const state = _readConfigValue('GB_STATE') ||
        GLib.build_filenamev([GLib.get_user_cache_dir(), 'gbos']);
    return GLib.build_filenamev([state, 'gnome-phonehub-recent.json']);
}

function _loadRecentPkgs() {
    try {
        const path = _recentFilePath();
        if (!GLib.file_test(path, GLib.FileTest.EXISTS))
            return [];
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes)
            return [];
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (!Array.isArray(parsed))
            return [];
        return parsed.filter(p => typeof p === 'string' && p.length > 0).slice(0, MAX_RECENT);
    } catch (_e) {
        return [];
    }
}

function _saveRecentPkgs(list) {
    try {
        const path = _recentFilePath();
        const dir = GLib.path_get_dirname(path);
        GLib.mkdir_with_parents(dir, 0o700);
        GLib.file_set_contents(path, JSON.stringify(list.slice(0, MAX_RECENT)));
    } catch (_e) {
        // Non-fatal if cache dir is unwritable.
    }
}

// Pinned apps are a choice the user made, so they live with the other settings in ~/.config/gbos, not in the cache.
function _pinnedFilePath() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'gbos', 'phone-apps-pinned.json']);
}

function _loadPinnedPkgs() {
    try {
        const [ok, bytes] = GLib.file_get_contents(_pinnedFilePath());
        const parsed = ok && bytes ? JSON.parse(new TextDecoder().decode(bytes)) : [];
        return Array.isArray(parsed)
            ? [...new Set(parsed.filter(p => typeof p === 'string' && p.length > 0))].slice(0, MAX_PINNED)
            : [];
    } catch (_e) {
        return [];      // no file yet, or unreadable
    }
}

function _savePinnedPkgs(list) {
    try {
        const path = _pinnedFilePath();
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
        GLib.file_set_contents(path, JSON.stringify(list.slice(0, MAX_PINNED)));
    } catch (e) {
        logError(e, 'gbos-phonehub: could not save the pinned apps');
    }
}

/**
 * A GBOS-style feature tile: a rounded tile with an icon, a name and its state, filled with the system accent colour
 * when on. Same interface as the PopupSwitchMenuItem it replaces (state, setToggleState, 'toggled'), and like it the
 * menu stays open when it is tapped.
 */
const GbosFeatureTile = GObject.registerClass({
    Signals: {'toggled': {param_types: [GObject.TYPE_BOOLEAN]}},
}, class GbosFeatureTile extends St.Button {
    _init(text, iconName, state) {
        super._init({style_class: 'gbos-tile', can_focus: true, x_expand: true, accessible_name: text});
        const box = new St.BoxLayout({style_class: 'gbos-tile-box', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({icon_name: iconName, style_class: 'gbos-tile-icon', y_align: Clutter.ActorAlign.CENTER}));
        const labels = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER, ...VERTICAL_BOX_PROPS});
        // not `label`: St.Button already has a string property of that name
        this.titleLabel = new St.Label({text, style_class: 'gbos-tile-title'});
        this.titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._stateLabel = new St.Label({style_class: 'gbos-tile-state', opacity: 200});
        labels.add_child(this.titleLabel);
        labels.add_child(this._stateLabel);
        box.add_child(labels);
        this.set_child(box);
        this.state = !!state;
        this._sync();
        this.connect('clicked', () => {
            this.setToggleState(!this.state);
            this.emit('toggled', this.state);
        });
    }

    setToggleState(on) {
        this.state = !!on;
        this._sync();
    }

    setSensitive(on) {
        this.reactive = on;
        this.can_focus = on;
        this.opacity = on ? 255 : 120;
    }

    _sync() {
        this._stateLabel.text = this.state ? 'On' : 'Off';
        if (this.state)
            this.add_style_pseudo_class('checked');
        else
            this.remove_style_pseudo_class('checked');
        this.accessible_name = `${this.titleLabel.text}: ${this._stateLabel.text}`;
    }
});

/** A round quick-action button with a caption under it (GBOS's Phone Hub actions). */
const GbosActionButton = GObject.registerClass(
class GbosActionButton extends St.Button {
    _init(text, iconName, onClick) {
        super._init({style_class: 'gbos-action', can_focus: true, x_expand: true, accessible_name: text});
        // top-aligned, so a label that wraps to two lines ("Shut down GBOS") does not lift its circle above the others
        // (the button centres a child that does not expand, whatever its y_align)
        const box = new St.BoxLayout({style_class: 'gbos-action-box', y_expand: true, y_align: Clutter.ActorAlign.START,
            ...VERTICAL_BOX_PROPS});
        this._circle = new St.Bin({
            style_class: 'gbos-action-circle',
            x_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: iconName, style_class: 'gbos-action-icon'}),
        });
        this.titleLabel = new St.Label({text, style_class: 'gbos-action-label', x_align: Clutter.ActorAlign.CENTER});
        this.titleLabel.clutter_text.line_wrap = true;
        this.titleLabel.clutter_text.line_alignment = Pango.Alignment.CENTER;
        box.add_child(this._circle);
        box.add_child(this.titleLabel);
        this.set_child(box);
        this.connect('clicked', () => onClick());
    }

    setSensitive(on) {
        this.reactive = on;
        this.can_focus = on;
        this.opacity = on ? 255 : 110;
    }

    setActive(on) {
        if (on)
            this._circle.add_style_pseudo_class('checked');
        else
            this._circle.remove_style_pseudo_class('checked');
    }
});

// The apps grid: a scroll view whose minimum height is about two rows. When the menu would run past the bottom of the
// screen, the grid gives up the difference (it scrolls anyway) so the menu ends at the screen edge; only when even two
// rows do not fit does the whole menu scroll. A plain scroll view's minimum is ~0, so it could shrink to nothing.
const GbosAppsScrollView = GObject.registerClass(
class GbosAppsScrollView extends St.ScrollView {
    vfunc_get_preferred_height(forWidth) {
        const [, natural] = super.vfunc_get_preferred_height(forWidth);
        return [Math.min(natural, GRID_MIN_PX), natural];
    }
});

const GbosPhoneHubIndicator = GObject.registerClass(
class GbosPhoneHubIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'GBOS Phone Hub');

        this._destroyed = false;
        this._polling = false;
        this._pollId = 0;
        this._postOpenId = 0;
        this._cancellable = new Gio.Cancellable();

        this._apps = [];
        this._filteredApps = [];
        this._recentPkgs = _loadRecentPkgs();
        this._pinnedPkgs = _loadPinnedPkgs();
        this._pinDragging = false;
        this._pinRenderId = 0;
        this._appsDir = _resolveAppsDir();
        this._appsMtime = -1;

        // Top bar indicator: phone icon + live status dot
        const panelBox = new St.BoxLayout({
            style_class: 'gbos-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const panelIcon = new St.Icon({
            icon_name: 'phone-symbolic',
            style_class: 'system-status-icon',
        });
        this._panelDot = new St.Widget({
            style_class: 'gbos-panel-dot gbos-dot-offline',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._panelIcon = panelIcon;
        panelBox.add_child(panelIcon);
        panelBox.add_child(this._panelDot);
        this.add_child(panelBox);

        // The whole menu sits in one scrolling section: GNOME caps a panel menu at the screen's height, so on a short
        // screen it stops at the bottom edge and scrolls instead of running off it (or squashing the apps grid).
        this._menuSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._menuSection);
        this._menuScroll = new St.ScrollView({
            style_class: 'gbos-menu-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this.menu.box.remove_child(this._menuSection.actor);
        if (typeof this._menuScroll.set_child === 'function')
            this._menuScroll.set_child(this._menuSection.actor);
        else
            this._menuScroll.add_child(this._menuSection.actor);
        this.menu.box.add_child(this._menuScroll);
        // a pinned app dragged out of the Pinned row and dropped anywhere else in the menu is unpinned (the drag shows
        // it faded while it is outside the row); every other drag dropped here just snaps back
        this._menuScroll._delegate = {
            handleDragOver: (source, dragActor) => {
                if (!source?.gbosPinned)
                    return DND.DragMotionResult.CONTINUE;
                dragActor.opacity = 110;
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: source => {
                if (!source?.gbosPinned)
                    return false;
                this._setPinnedPkgs(this._visiblePinnedPkgs().filter(p => p !== source.gbosApp.pkg));
                return true;
            },
        };

        // 1) Status card + Open Phone Home button
        const cardItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        const card = new St.BoxLayout({
            style_class: 'gbos-card',
            x_expand: true,
            ...VERTICAL_BOX_PROPS,
        });

        const header = new St.BoxLayout({
            style_class: 'gbos-card-header',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._cardDot = new St.Widget({
            style_class: 'gbos-panel-dot gbos-dot-offline',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._titleLabel = new St.Label({
            text: 'Phone \u2022 Checking\u2026',
            style_class: 'gbos-card-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._cardDot);
        header.add_child(this._titleLabel);
        card.add_child(header);

        this._subLabel = new St.Label({
            text: 'Contacting GBOS link daemon\u2026',
            style_class: 'gbos-card-sub', opacity: 200,
        });
        this._subLabel.clutter_text.line_wrap = true;
        card.add_child(this._subLabel);

        const desktopBtnBox = new St.BoxLayout({
            style_class: 'gbos-open-btn-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        desktopBtnBox.add_child(new St.Icon({
            icon_name: 'computer-symbolic',
            icon_size: 16,
        }));
        desktopBtnBox.add_child(new St.Label({
            text: 'Desktop',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._desktopBtn = new St.Button({
            style_class: 'gbos-open-btn-secondary',     // blue once the status shows the phone reachable
            can_focus: true,
            x_expand: true,
            child: desktopBtnBox,
        });
        this._desktopBtn.connect('clicked', () => this._onOpenPhoneDesktop());

        const openBtnBox = new St.BoxLayout({
            style_class: 'gbos-open-btn-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        openBtnBox.add_child(new St.Icon({
            icon_name: 'phone-symbolic',
            icon_size: 16,
        }));
        openBtnBox.add_child(new St.Label({
            text: 'Mirror',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._openBtn = new St.Button({
            style_class: 'gbos-open-btn-secondary',
            can_focus: true,
            x_expand: true,
            child: openBtnBox,
        });
        this._openBtn.connect('clicked', () => this._onOpenPhoneHome());

        const callBtnBox = new St.BoxLayout({
            style_class: 'gbos-open-btn-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        callBtnBox.add_child(new St.Icon({icon_name: 'call-start-symbolic', icon_size: 16}));
        callBtnBox.add_child(new St.Label({text: 'Call', y_align: Clutter.ActorAlign.CENTER}));
        this._callBtn = new St.Button({
            style_class: 'gbos-open-btn-secondary',
            can_focus: true,
            x_expand: true,
            child: callBtnBox,
        });
        this._callBtn.connect('clicked', () => this._openCallDialog('call'));

        const openRow = new St.BoxLayout({
            style_class: 'gbos-open-row',
            x_expand: true,
        });
        openRow.layout_manager.homogeneous = true;
        openRow.add_child(this._desktopBtn);
        openRow.add_child(this._openBtn);
        openRow.add_child(this._callBtn);
        card.add_child(openRow);

        cardItem.add_child(card);
        this._menuSection.addMenuItem(cardItem);

        // 1a) Calls: the phone's current calls with their buttons (gb-phone-bridge keeps gb-phone-call.json), so Hang up
        // is always one click away even after the call's banner is gone; the top-bar icon shows a call in progress.
        this._runDir = GLib.getenv('GB_RUN') || GLib.build_filenamev([GLib.get_user_runtime_dir(), 'gbos']);
        this._bridgeSock = GLib.build_filenamev([this._runDir, 'gb-phone-bridge.sock']);
        this._callDialog = null;
        try {
            this._callSection = new CallSection({
                runDir: this._runDir,
                sock: this._bridgeSock,
                onState: state => this._showCallState(state),
                openKeypad: () => this._openCallDialog('tones'),
            });
            this._menuSection.addMenuItem(this._callSection.item);
        } catch (e) {
            logError(e, 'gbos-phonehub: the call section is unavailable');
            this._callSection = null;
        }

        // 1b) Battery: the phone, then each Bluetooth device connected to it that reports a battery (watch, earbuds...),
        // one row each, so the panel grows and shrinks as devices connect and go; hidden while no battery is known.
        this._battRows = new Map();
        this._battItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const battWrap = new St.BoxLayout({style_class: 'gbos-batt-wrap', x_expand: true, ...VERTICAL_BOX_PROPS});
        this._battBox = new St.BoxLayout({style_class: 'gbos-batt', x_expand: true, ...VERTICAL_BOX_PROPS});
        battWrap.add_child(this._battBox);
        this._battItem.add_child(battWrap);
        this._battItem.visible = false;
        this._menuSection.addMenuItem(this._battItem);

        // Pocket mode: the phone's screen dark and its touchscreen ignored (as during a mirrored cast), phone kept awake
        // so it can still be used from here. The helper holds it as a lease that this switch renews every 30 s.
        this._pocketKeepId = 0;
        this._pinDialog = null;
        this._pocketItem = new GbosFeatureTile('Pocket mode', 'view-conceal-symbolic', false);
        this._pocketItem.connect('toggled', (_item, on) => {
            this._autoPocket = null;    // switched by hand: it stays as the user set it
            this._setPocket(on ? 'on' : 'off');
        });
        // Pocket mode switched on only to open something on a locked phone (_unlockInPocket): {sawWindow, since}.
        // Once the phone windows it opened are all closed again, pocket mode goes off, which locks the phone again.
        this._autoPocket = null;

        // Cast audio route: ON = play phone audio on this laptop, OFF = keep audio on the phone.
        this._audioRouteItem = new GbosFeatureTile('Audio to laptop', 'audio-speakers-symbolic', true);
        this._audioRouteItem.connect('toggled', (_item, on) => this._setAudioRoute(on ? 'laptop' : 'phone'));

        // Sync phone notifications to GNOME (gb-phone-bridge watches the flag file, so turning this off clears mirrored
        // notifications from GNOME immediately without dismissing them on the phone). Off = the flag file exists.
        this._notifSyncItem = new GbosFeatureTile('Notifications', 'preferences-system-notifications-symbolic',
            !_notifSyncOffFile().query_exists(null));
        this._notifSyncItem.connect('toggled', (_item, on) => _setNotifSync(on));

        // Sync Do Not Disturb between the phone and GNOME (gb-phone-bridge reads the flag file on every pass, so this
        // takes effect at once). Off = the flag file exists.
        this._dndSyncItem = new GbosFeatureTile('Do Not Disturb sync', 'notifications-disabled-symbolic',
            !_dndSyncOffFile().query_exists(null));
        this._dndSyncItem.connect('toggled', (_item, on) => _setDndSync(on));

        // the four toggles as a 2 x 2 grid of tiles, in one menu row that does not itself react
        const tilesItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const tiles = new St.BoxLayout({style_class: 'gbos-tiles', x_expand: true, ...VERTICAL_BOX_PROPS});
        for (const pair of [[this._pocketItem, this._audioRouteItem], [this._notifSyncItem, this._dndSyncItem]]) {
            const row = new St.BoxLayout({style_class: 'gbos-tiles-row', x_expand: true});
            row.layout_manager.homogeneous = true;
            pair.forEach(t => row.add_child(t));
            tiles.add_child(row);
        }
        tilesItem.add_child(tiles);
        this._menuSection.addMenuItem(tilesItem);
        this._menuSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 2) Phone Apps search + Recent + 4-column scrollable icon grid
        const appsItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        const appsSection = new St.BoxLayout({
            style_class: 'gbos-apps-section',
            x_expand: true,
            ...VERTICAL_BOX_PROPS,
        });

        this._clearIcon = new St.Icon({
            icon_name: 'edit-clear-symbolic',
            icon_size: 14,
            visible: false,
        });
        this._searchEntry = new St.Entry({
            style_class: 'gbos-search-entry',
            hint_text: 'Search phone apps\u2026',
            can_focus: true,
            track_hover: true,
            x_expand: true,
        });
        this._searchEntry.set_primary_icon(new St.Icon({
            icon_name: 'edit-find-symbolic',
            icon_size: 14,
        }));
        this._searchEntry.set_secondary_icon(this._clearIcon);
        this._clearIconId = this._searchEntry.connect('secondary-icon-clicked', () => {
            this._searchEntry.text = '';
        });
        this._searchTextId = this._searchEntry.clutter_text.connect('text-changed', () => {
            const hasText = this._searchEntry.text.length > 0;
            this._clearIcon.visible = hasText;
            this._renderApps();
            this._showAppsGrid(false);
        });
        this._searchActivateId = this._searchEntry.clutter_text.connect('activate', () => {
            if (this._filteredApps.length > 0)
                this._onOpenPhoneApp(this._filteredApps[0]);
        });
        appsSection.add_child(this._searchEntry);

        // Recent and Pinned fold away like All Apps: click the header (remembered per section)
        this._recentSection = new St.BoxLayout({
            x_expand: true,
            visible: false,
            ...VERTICAL_BOX_PROPS,
        });
        this._recentRows = new St.BoxLayout({
            style_class: 'gbos-apps-rows',
            x_expand: true,
            ...VERTICAL_BOX_PROPS,
        });
        this._recentFold = this._makeFold('recent', 'RECENT', 'recent apps', this._recentRows);
        this._recentSection.add_child(this._recentFold.toggle);
        this._recentSection.add_child(this._recentRows);
        appsSection.add_child(this._recentSection);

        // Pinned: one row of up to MAX_PINNED apps the user drags in from Recent, All Apps or a search (or right-clicks);
        // they stay until dragged out. Empty, it is a single outlined "drag here" strip, so it costs little space. It
        // stays during a search, so a found app can be dragged up into it.
        // Folded, a drop on its header still pins (at the end).
        this._pinnedSection = new St.BoxLayout({x_expand: true, visible: false, ...VERTICAL_BOX_PROPS});
        this._pinnedBody = new St.BoxLayout({x_expand: true, ...VERTICAL_BOX_PROPS});
        this._pinnedFold = this._makeFold('pinned', 'PINNED', 'pinned apps', this._pinnedBody);
        this._pinnedSection.add_child(this._pinnedFold.toggle);
        this._pinnedSection.add_child(this._pinnedBody);
        this._pinnedRow = new St.BoxLayout({style_class: 'gbos-app-row', x_expand: true});
        this._pinnedRow.layout_manager.homogeneous = true;
        this._pinSlots = [];
        for (let col = 0; col < MAX_PINNED; col++) {
            const slot = new St.Bin({style_class: 'gbos-pin-slot', x_expand: true, y_expand: true});
            this._pinSlots.push(slot);
            this._pinnedRow.add_child(slot);
        }
        this._pinnedBody.add_child(this._pinnedRow);
        this._pinnedHint = new St.Bin({
            style_class: 'gbos-pin-hint',
            x_expand: true,
            child: new St.Label({
                text: 'Drag apps here to pin them',
                style_class: 'gbos-pin-hint-label',
                x_align: Clutter.ActorAlign.CENTER,
            }),
        });
        this._pinnedBody.add_child(this._pinnedHint);
        this._pinnedSection._delegate = {
            handleDragOver: (source, dragActor, x) => {
                if (!source?.gbosApp)
                    return DND.DragMotionResult.CONTINUE;
                dragActor.opacity = 255;
                this._setPinHover(this._pinColumnAt(x));
                return source.gbosPinned ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.COPY_DROP;
            },
            acceptDrop: (source, _dragActor, x) => {
                if (!source?.gbosApp)
                    return false;
                if (this._pinnedFold.collapsed)
                    this._togglePin(source.gbosApp, true);
                else
                    this._dropOnPinned(source.gbosApp.pkg, this._pinColumnAt(x));
                return true;
            },
        };
        appsSection.add_child(this._pinnedSection);

        const appsHeaderRow = new St.BoxLayout({
            style_class: 'gbos-apps-header-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // the header folds the grid away (remembered); a search shows its matches anyway
        this._appsCollapsed = _appsCollapsedFile().query_exists(null);
        const appsFold = this._makeFoldHeader('PHONE APPS');
        this._appsChevron = appsFold.chevron;
        this._appsHeader = appsFold.label;
        this._appsToggle = appsFold.toggle;
        this._appsToggle.connect('clicked', () => {
            this._appsCollapsed = !this._appsCollapsed;
            _setFlagFile(_appsCollapsedFile(), !this._appsCollapsed, 'All Apps folded away in the Phone Hub menu',
                'apps collapse');
            this._showAppsGrid(true);
        });
        appsHeaderRow.add_child(this._appsToggle);

        const syncBtnBox = new St.BoxLayout({
            style_class: 'gbos-sync-btn-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        syncBtnBox.add_child(new St.Icon({
            icon_name: 'view-refresh-symbolic',
            icon_size: 12,
        }));
        this._syncAppsLabel = new St.Label({
            text: 'Sync',
            y_align: Clutter.ActorAlign.CENTER,
        });
        syncBtnBox.add_child(this._syncAppsLabel);
        this._syncAppsBtn = new St.Button({
            style_class: 'gbos-sync-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: syncBtnBox,
        });
        this._syncingApps = false;
        this._syncAppsBtn.connect('clicked', () => this._syncPhoneApps());
        appsHeaderRow.add_child(this._syncAppsBtn);
        appsSection.add_child(appsHeaderRow);

        this._appsScroll = new GbosAppsScrollView({
            style_class: 'gbos-apps-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this._appsRows = new St.BoxLayout({
            style_class: 'gbos-apps-rows',
            x_expand: true,
            ...VERTICAL_BOX_PROPS,
        });
        if (typeof this._appsScroll.set_child === 'function')
            this._appsScroll.set_child(this._appsRows);
        else
            this._appsScroll.add_child(this._appsRows);
        appsSection.add_child(this._appsScroll);
        this._showAppsGrid(false);

        appsItem.add_child(appsSection);
        this._menuSection.addMenuItem(appsItem);
        this._menuSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 3) Footer: round quick actions. The GBOS ones close the menu (something else opens or closes); Ring keeps it
        // open so the same button can stop it.
        const closeThen = fn => () => {
            this.menu.close();
            fn();
        };
        this._desktopItem = new GbosActionButton('Open GBOS', 'computer-symbolic',
            closeThen(() => this._openFullDesktop()));
        this._closeDesktopItem = new GbosActionButton('Close UI', 'window-close-symbolic',
            closeThen(() => this._closeDesktopUi()));
        this._shutdownGbosItem = new GbosActionButton('Shut down GBOS', 'system-shutdown-symbolic',
            closeThen(() => this._shutdownGbos()));

        // Ring my phone: alarm sound at full volume, even on silent, for up to 30 s (click again to stop).
        this._ringing = false;
        this._ringItem = new GbosActionButton('Ring phone', 'audio-volume-high-symbolic',
            () => this._ring(this._ringing ? 'off' : 'on'));

        // Phone widgets on the GNOME desktop (deskWidgets.js): the picker of the phone's home-screen widgets
        this.onAddWidget = null;
        this._widgetItem = new GbosActionButton('Add widget', 'view-app-grid-symbolic',
            closeThen(() => this.onAddWidget?.()));

        const actionsItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const actions = new St.BoxLayout({style_class: 'gbos-actions', x_expand: true});
        actions.layout_manager.homogeneous = true;
        [this._desktopItem, this._closeDesktopItem, this._shutdownGbosItem, this._ringItem, this._widgetItem]
            .forEach(b => actions.add_child(b));
        actionsItem.add_child(actions);
        this._menuSection.addMenuItem(actionsItem);

        this._menuSignalId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (this._destroyed)
                return;
            if (isOpen) {
                this._fitMenuToScreen();
                const adj = this._menuScroll.vadjustment ?? this._menuScroll.get_vscroll_bar?.()?.get_adjustment();
                if (adj)
                    adj.value = 0;          // a scrolled menu opens at the top again
                this._setPocket('status');
                this._setAudioRoute('status');
                this._notifSyncItem.setToggleState(!_notifSyncOffFile().query_exists(null));
                this._dndSyncItem.setToggleState(!_dndSyncOffFile().query_exists(null));
                this._refreshStatus();
                this._loadPhoneApps(false);
            } else if (this._searchEntry.text.length > 0) {
                this._searchEntry.text = '';
            }
        });

        this._loadPhoneApps(true);
        this._refreshStatus();
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._refreshStatus();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ---- battery panel

    _makeBatteryRow() {
        // [icon] name ........ [bar] 91%, and under it (only when there is one) a full-width detail line
        const row = new St.BoxLayout({style_class: 'gbos-batt-row', x_expand: true, ...VERTICAL_BOX_PROPS});
        row.clip_to_allocation = true;
        const top = new St.BoxLayout({style_class: 'gbos-batt-top', x_expand: true});
        row._icon = new St.Icon({style_class: 'gbos-batt-icon', y_align: Clutter.ActorAlign.CENTER});
        row._name = new St.Label({style_class: 'gbos-batt-name', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        row._name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const track = new St.Widget({style_class: 'gbos-batt-track', y_align: Clutter.ActorAlign.CENTER});
        row._fill = new St.Widget({style_class: 'gbos-batt-fill'});
        track.add_child(row._fill);
        row._pct = new St.Label({style_class: 'gbos-batt-pct', y_align: Clutter.ActorAlign.CENTER});
        top.add_child(row._icon);
        top.add_child(row._name);
        top.add_child(track);
        top.add_child(row._pct);
        row._detail = new St.Label({style_class: 'gbos-batt-detail', opacity: 200, visible: false});
        row._detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(top);
        row.add_child(row._detail);
        return row;
    }

    _fillBatteryRow(row, item) {
        if (item.kind === 'watch') {
            const f = Gio.File.new_for_path(GLib.build_filenamev([EXT_DIR, 'icons', 'gbos-watch-symbolic.svg']));
            if (f.query_exists(null))
                row._icon.gicon = new Gio.FileIcon({file: f});
            else
                row._icon.icon_name = 'bluetooth-symbolic';
        } else {
            row._icon.icon_name = BATT_ICONS[item.kind] ?? 'bluetooth-symbolic';
        }
        row._name.text = item.name;
        row._detail.text = item.detail ?? '';
        row._detail.visible = !!item.detail;
        const level = Math.max(0, Math.min(100, item.level));
        row._fill.style = `width: ${Math.round(BATT_TRACK_PX * level / 100)}px;`;
        row._fill.set_style_class_name(item.charging ? 'gbos-batt-fill gbos-batt-fill-charging'
            : level <= BATT_LOW ? 'gbos-batt-fill gbos-batt-fill-low' : 'gbos-batt-fill');
        row._pct.text = `${item.charging ? '\u26A1 ' : ''}${level}%`;
    }

    // data: the link daemon's status. battery = "82 charging" (the phone), devices = [{name, kind, level, charging,
    // left, right, case, ...Charging, nearby}] (Bluetooth devices connected to the phone, phone helper v59 and later;
    // nearby = not connected, but broadcasting near the phone: Fast Pair earbuds with the case open (caseOpen, v60) or,
    // on newer buds, closed (v61)).
    _updateBatteryPanel(data) {
        const items = [];
        const [lv, st] = String(data.battery ?? '').split(' ');
        const phoneLevel = parseInt(lv, 10);
        if (Number.isFinite(phoneLevel) && phoneLevel >= 0)
            items.push({key: 'phone', kind: 'phone', name: 'Phone', level: phoneLevel, charging: st === 'charging'});
        const devices = items.length && Array.isArray(data.devices) ? [...data.devices] : [];
        devices.sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));
        const pctOf = v => Number.isFinite(v) && v >= 0 ? v : null;
        for (const d of devices) {
            const left = pctOf(d?.left), right = pctOf(d?.right), box = pctOf(d?.case);
            const buds = [left, right].filter(v => v !== null);
            const level = pctOf(d?.level) ?? (buds.length ? Math.min(...buds) : box);
            if (level === null)
                continue;
            const bolt = on => on ? '\u26A1' : '';
            const name = String(d.name ?? 'Device');
            const kind = String(d.kind ?? 'device');
            const parts = [];
            if (d.nearby)
                parts.push(d.caseOpen && kind === 'earbuds' ? 'Case open' : 'Nearby');
            if (left !== null)
                parts.push(`L ${left}%${bolt(d.leftCharging)}`);
            if (right !== null)
                parts.push(`R ${right}%${bolt(d.rightCharging)}`);
            if (box !== null)
                parts.push(`Case ${box}%${bolt(d.caseCharging)}`);
            let key = `${kind}:${name}`;
            while (items.some(i => i.key === key))
                key += '+';
            // earbuds in their case report each bud charging, not the device as a whole
            const budsCharging = (left === null || d.leftCharging) && (right === null || d.rightCharging) && buds.length > 0;
            items.push({key, kind, name, level, charging: !!d.charging || budsCharging, detail: parts.join(' \u2022 ')});
        }

        // rows are kept by key, so an update changes them in place and only arrivals and departures animate
        const animate = this.menu.isOpen;
        const keep = new Set(items.map(i => i.key));
        for (const [key, row] of this._battRows) {
            if (keep.has(key))
                continue;
            this._battRows.delete(key);
            if (animate && items.length) {
                row.remove_all_transitions();
                row.ease({
                    height: 0, opacity: 0, duration: BATT_EASE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => row.destroy(),
                });
            } else {
                row.destroy();
            }
        }
        items.forEach((item, i) => {
            let row = this._battRows.get(item.key);
            const isNew = !row;
            if (isNew) {
                row = this._makeBatteryRow();
                this._battRows.set(item.key, row);
                this._battBox.add_child(row);
            }
            this._battBox.set_child_at_index(row, i);
            this._fillBatteryRow(row, item);
            if (isNew && animate && this._battItem.visible) {
                const [, natural] = row.get_preferred_height(-1);
                row.opacity = 0;
                row.height = 0;
                row.ease({
                    height: natural, opacity: 255, duration: BATT_EASE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => row.set_height(-1),
                });
            }
        });
        this._battItem.visible = items.length > 0;
    }

    _setDotClass(cssClass) {
        for (const dot of [this._panelDot, this._cardDot]) {
            for (const c of DOT_CLASSES)
                dot.remove_style_class_name(c);
            dot.add_style_class_name(cssClass);
        }
        // Desktop and Mirror are both blue while the phone can be reached, both grey when it is unreachable or
        // GBOS Cast is off on it (they stay clickable: the status can lag behind a phone that just came back)
        const up = cssClass !== 'gbos-dot-offline' && cssClass !== 'gbos-dot-paused';
        for (const btn of [this._desktopBtn, this._openBtn])
            btn?.set_style_class_name(up ? 'gbos-open-btn' : 'gbos-open-btn-secondary');
        // Call is blue while calls can be placed from here: the phone connected to this PC over Bluetooth
        this._callBtn?.set_style_class_name(this._callSection?.bt ? 'gbos-open-btn' : 'gbos-open-btn-secondary');
    }

    _loadPhoneApps(force = false) {
        if (this._destroyed)
            return;

        this._appsDir = _resolveAppsDir();
        const appsJson = GLib.build_filenamev([this._appsDir, 'apps.json']);
        if (!GLib.file_test(appsJson, GLib.FileTest.EXISTS)) {
            if (force || this._appsMtime !== 0) {
                this._appsMtime = 0;
                this._apps = [];
                this._renderApps();
            }
            return;
        }

        let mtime = 0;
        try {
            const info = Gio.File.new_for_path(appsJson).query_info(
                'time::modified',
                Gio.FileQueryInfoFlags.NONE,
                null
            );
            mtime = info.get_modification_date_time()?.to_unix() ?? 0;
        } catch (_e) {
            mtime = 0;
        }

        if (!force && mtime > 0 && mtime === this._appsMtime && this._apps.length > 0)
            return;

        try {
            const [ok, bytes] = GLib.file_get_contents(appsJson);
            if (!ok || !bytes)
                return;
            const parsed = JSON.parse(new TextDecoder().decode(bytes));
            if (!Array.isArray(parsed))
                return;

            this._apps = parsed
                .filter(item => item && typeof item.pkg === 'string' && typeof item.label === 'string')
                .map(item => ({
                    pkg: item.pkg.trim(),
                    label: item.label.trim() || item.pkg.trim(),
                }))
                .filter(item => item.pkg.length > 0)
                .sort((a, b) => a.label.localeCompare(b.label, undefined, {sensitivity: 'base'}));
            this._appsMtime = mtime;
        } catch (_e) {
            this._apps = [];
        }
        this._renderApps();
    }

    // pinned: the tile sits in the Pinned row (dragging it out of the row unpins it)
    _createAppTile(app, pinned = false) {
        const tileBox = new St.BoxLayout({
            style_class: 'gbos-app-tile-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            ...VERTICAL_BOX_PROPS,
        });

        const iconPath = GLib.build_filenamev([this._appsDir, 'icons', `${app.pkg}.png`]);
        const icon = _appIcon(iconPath);
        tileBox.add_child(icon);

        const label = new St.Label({
            text: app.label,
            style_class: 'gbos-app-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        tileBox.add_child(label);

        const btn = new St.Button({
            style_class: 'gbos-app-tile',
            can_focus: true,
            x_expand: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
            child: tileBox,
        });
        // right-click pins or unpins, for when dragging is awkward
        btn.connect('clicked', (_b, button) => {
            if (button === 3)
                this._togglePin(app);
            else
                this._onOpenPhoneApp(app);
        });

        // Dash to Panel's auto-hide keeps the top bar (and so this menu) up only while the grab belongs to its panel; it
        // finds the owner through _sourceActor, as it does for the open menu itself. Holding a tile moves the grab to the
        // tile, so point it back at this button (the drag's own grab is marked in _markDragGrab).
        btn._sourceActor = this;

        // every tile can be dragged into the Pinned row; the icon travels, the tile stays put
        btn._delegate = {
            gbosApp: app,
            gbosPinned: pinned,
            getDragActor: () => _appIcon(iconPath),
            getDragActorSource: () => icon,
        };
        const draggable = DND.makeDraggable(btn);
        draggable.connect('drag-begin', () => {
            this._setPinDragging(true);
            this._markDragGrab();
        });
        draggable.connect('drag-end', () => this._setPinDragging(false));
        return btn;
    }

    // the Pinned row's apps that are still on the phone, in order (pins of apps no longer synced are dropped when the
    // row is next changed)
    _visiblePinnedPkgs() {
        const known = new Set(this._apps.map(a => a.pkg));
        return this._pinnedPkgs.filter(p => known.has(p));
    }

    _setPinnedPkgs(list) {
        this._pinnedPkgs = [...new Set(list)].slice(0, MAX_PINNED);
        _savePinnedPkgs(this._pinnedPkgs);
        // rebuild after the drag has finished with its source tile (it may be one of the tiles being replaced)
        if (!this._pinRenderId) {
            this._pinRenderId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._pinRenderId = 0;
                if (!this._destroyed)
                    this._renderPinned();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // A drop on the Pinned row at column col: an app already pinned moves there; a new one is inserted there (the
    // row stays packed to the left) or, with the row full, replaces the app in that column.
    _dropOnPinned(pkg, col) {
        const list = this._visiblePinnedPkgs();
        const from = list.indexOf(pkg);
        if (from >= 0) {
            list.splice(from, 1);
            list.splice(Math.min(col, list.length), 0, pkg);
        } else if (list.length < MAX_PINNED) {
            list.splice(Math.min(col, list.length), 0, pkg);
        } else {
            list[col] = pkg;
        }
        this._setPinnedPkgs(list);
    }

    // pinOnly: a drop on the folded Pinned header (pins at the end; one already pinned stays put)
    _togglePin(app, pinOnly = false) {
        const list = this._visiblePinnedPkgs();
        if (list.includes(app.pkg)) {
            if (!pinOnly)
                this._setPinnedPkgs(list.filter(p => p !== app.pkg));
        } else if (list.length < MAX_PINNED) {
            this._setPinnedPkgs([...list, app.pkg]);
        } else {
            this._subLabel.text = 'Pinned row is full • drag an app onto one to replace it';
        }
    }

    // the Pinned column under x (in the section's coordinates); with nothing pinned the whole strip is column 0
    _pinColumnAt(x) {
        if (!this._pinnedRow.visible)
            return 0;
        const w = this._pinnedRow.width / MAX_PINNED;
        const left = this._pinnedBody.x + this._pinnedRow.x;
        return Math.max(0, Math.min(MAX_PINNED - 1, Math.floor((x - left) / Math.max(1, w))));
    }

    // highlight the drop column (or the empty strip); -1 clears it
    _setPinHover(col) {
        this._pinSlots.forEach((slot, i) => {
            if (i === col && this._pinnedRow.visible)
                slot.add_style_class_name('gbos-pin-slot-hover');
            else
                slot.remove_style_class_name('gbos-pin-slot-hover');
        });
        if (col >= 0 && this._pinnedHint.visible)
            this._pinnedHint.add_style_class_name('gbos-pin-hint-hover');
        else
            this._pinnedHint.remove_style_class_name('gbos-pin-hint-hover');
        // folded: the header itself is the drop target
        if (col >= 0 && this._pinnedFold.collapsed)
            this._pinnedFold.toggle.add_style_class_name('gbos-fold-drop');
        else
            this._pinnedFold.toggle.remove_style_class_name('gbos-fold-drop');
    }

    // GNOME's drag takes its grab just after drag-begin, on an actor of its own: mark that one as this button's too (see
    // _createAppTile), and unmark it when the drag ends, since other drags reuse it.
    _markDragGrab() {
        if (this._dragGrabId)
            GLib.Source.remove(this._dragGrabId);
        this._dragGrabId = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
            this._dragGrabId = 0;
            const grab = global.stage.get_grab_actor();
            if (this._pinDragging && grab && !grab._sourceActor) {
                grab._sourceActor = this;
                this._dragGrabActor = grab;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _unmarkDragGrab() {
        if (this._dragGrabId) {
            GLib.Source.remove(this._dragGrabId);
            this._dragGrabId = 0;
        }
        if (this._dragGrabActor) {
            delete this._dragGrabActor._sourceActor;
            this._dragGrabActor = null;
        }
    }

    // While any tile is dragged, the empty Pinned columns show as outlined slots, and the highlight follows the pointer
    // (a drag monitor clears it once the pointer leaves the row: there is no drag-leave callback).
    _setPinDragging(on) {
        if (this._destroyed || on === this._pinDragging)
            return;
        this._pinDragging = on;
        if (on) {
            this._pinMonitor = {
                dragMotion: ev => {
                    if (!this._pinnedSection.contains(ev.targetActor))
                        this._setPinHover(-1);
                    return DND.DragMotionResult.CONTINUE;
                },
            };
            DND.addDragMonitor(this._pinMonitor);
        } else {
            if (this._pinMonitor) {
                DND.removeDragMonitor(this._pinMonitor);
                this._pinMonitor = null;
            }
            this._unmarkDragGrab();
        }
        this._setPinHover(-1);
        this._updatePinSlots();
    }

    _updatePinSlots() {
        this._pinSlots.forEach(slot => {
            if (this._pinDragging && !slot.child)
                slot.add_style_class_name('gbos-pin-slot-empty');
            else
                slot.remove_style_class_name('gbos-pin-slot-empty');
        });
    }

    _renderPinned() {
        const byPkg = new Map(this._apps.map(a => [a.pkg, a]));
        const pinned = this._visiblePinnedPkgs().map(p => byPkg.get(p));
        this._pinnedSection.visible = this._apps.length > 0;
        this._pinnedRow.visible = pinned.length > 0;
        this._pinnedHint.visible = pinned.length === 0;
        this._pinSlots.forEach((slot, col) => {
            slot.child?.destroy();
            if (pinned[col])
                slot.set_child(this._createAppTile(pinned[col], true));
        });
        this._updatePinSlots();
    }

    _populateGridRows(container, apps) {
        container.destroy_all_children();
        for (let i = 0; i < apps.length; i += GRID_COLUMNS) {
            const row = new St.BoxLayout({
                style_class: 'gbos-app-row',
                x_expand: true,
            });
            // St.BoxLayout has no 'homogeneous' property; it lives on the Clutter layout manager.
            row.layout_manager.homogeneous = true;
            for (let col = 0; col < GRID_COLUMNS; col++) {
                const idx = i + col;
                if (idx < apps.length)
                    row.add_child(this._createAppTile(apps[idx]));
                else
                    row.add_child(new St.Widget({x_expand: true}));
            }
            container.add_child(row);
        }
    }

    _renderApps() {
        if (this._destroyed)
            return;

        const q = this._searchEntry.text.trim().toLowerCase();
        const byPkg = new Map();
        for (const app of this._apps)
            byPkg.set(app.pkg, app);

        const recentApps = [];
        if (!q) {
            for (const pkg of this._recentPkgs) {
                const app = byPkg.get(pkg);
                if (app)
                    recentApps.push(app);
            }
        }

        if (recentApps.length > 0) {
            this._recentSection.visible = true;
            this._populateGridRows(this._recentRows, recentApps);
        } else {
            this._recentRows.destroy_all_children();
            this._recentSection.visible = false;
        }
        this._renderPinned();

        this._filteredApps = q
            ? this._apps.filter(a => a.label.toLowerCase().includes(q) || a.pkg.toLowerCase().includes(q))
            : this._apps;

        if (this._apps.length === 0) {
            this._appsHeader.text = 'PHONE APPS';
            this._appsRows.destroy_all_children();
            const msg = new St.Label({
                text: 'No synced phone apps yet.\nClick Sync above to pull apps from your phone.',
                style_class: 'gbos-empty-label', opacity: 165,
            });
            msg.clutter_text.line_wrap = true;
            this._appsRows.add_child(msg);
            return;
        }

        if (this._filteredApps.length === 0) {
            this._appsHeader.text = 'PHONE APPS (0)';
            this._appsRows.destroy_all_children();
            this._appsRows.add_child(new St.Label({
                text: 'No matching apps',
                style_class: 'gbos-empty-label', opacity: 165,
            }));
            return;
        }

        this._appsHeader.text = q
            ? `MATCHING APPS (${this._filteredApps.length})`
            : `ALL APPS (${this._apps.length})`;
        this._populateGridRows(this._appsRows, this._filteredApps);
    }

    // A section header that folds its section: chevron + label in a flat button
    _makeFoldHeader(text) {
        const chevron = new St.Icon({icon_size: 12, opacity: 165, y_align: Clutter.ActorAlign.CENTER});
        const label = new St.Label({
            text,
            style_class: 'gbos-section-label', opacity: 165,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const box = new St.BoxLayout({style_class: 'gbos-apps-toggle-box', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(chevron);
        box.add_child(label);
        const toggle = new St.Button({
            style_class: 'gbos-apps-toggle',
            can_focus: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            child: box,
        });
        return {toggle, chevron, label};
    }

    // Recent / Pinned: a fold header over body, its state remembered in ~/.config/gbos/phone-<section>-collapsed
    _makeFold(section, text, what, body) {
        const fold = this._makeFoldHeader(text);
        fold.body = body;
        fold.collapsed = _collapsedFile(section).query_exists(null);
        fold.sync = animate => {
            fold.chevron.icon_name = fold.collapsed ? 'pan-end-symbolic' : 'pan-down-symbolic';
            fold.toggle.accessible_name = fold.collapsed ? `Show ${what}` : `Hide ${what}`;
            this._foldBody(fold.body, !fold.collapsed, animate);
        };
        fold.toggle.connect('clicked', () => {
            fold.collapsed = !fold.collapsed;
            _setFlagFile(_collapsedFile(section), !fold.collapsed, `${text} folded away in the Phone Hub menu`,
                `${section} collapse`);
            fold.sync(true);
        });
        fold.sync(false);
        return fold;
    }

    // Show or fold a section's body. animate (menu open): slide its height to target(natural) or to 0.
    _foldBody(actor, show, animate, target = h => h) {
        if (show === (actor.visible && !actor._folding))
            return;
        actor.remove_all_transitions();
        actor._folding = false;
        if (!animate || !this.menu.isOpen) {
            actor.visible = show;
            actor.set_height(-1);
            actor.opacity = 255;
            return;
        }
        if (show) {
            actor.set_height(-1);
            actor.visible = true;
            const [, natural] = actor.get_preferred_height(-1);
            actor.height = 0;
            actor.opacity = 0;
            actor.ease({
                height: target(natural), opacity: 255, duration: BATT_EASE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => actor.set_height(-1),
            });
        } else {
            actor._folding = true;
            actor.ease({
                height: 0, opacity: 0, duration: BATT_EASE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!actor._folding)
                        return;
                    actor._folding = false;
                    actor.visible = false;
                    actor.set_height(-1);
                    actor.opacity = 255;
                },
            });
        }
    }

    // Show or fold the All Apps grid: shown when expanded, or while a search is typed. animate: slide it.
    _showAppsGrid(animate) {
        if (!this._appsScroll)
            return;
        const searching = (this._searchEntry?.text ?? '').length > 0;
        this._appsChevron.icon_name = this._appsCollapsed ? 'pan-end-symbolic' : 'pan-down-symbolic';
        this._appsToggle.accessible_name = this._appsCollapsed ? 'Show all phone apps' : 'Hide all phone apps';
        this._foldBody(this._appsScroll, !this._appsCollapsed || searching, animate, h => this._gridFitHeight(h));
    }

    // GNOME caps a panel menu at the work area's full height, which is right when the top bar reserves its space. Dash
    // to Panel with auto-hide does not: the work area is the whole screen, yet the menu starts below the bar, so it ran
    // past the bottom edge by the bar's height. Cap it at the room actually left between the button and the far edge of
    // the work area (runs after PanelMenu.Button's own open handler, which set the work-area cap).
    _fitMenuToScreen() {
        const menu = this.menu.actor;
        const monitor = Main.layoutManager.findMonitorForActor(this);
        if (!monitor)
            return;
        const [bx, by] = this.get_transformed_position();
        const [bw, bh] = this.get_transformed_size();
        if (bw > monitor.width / 2 || bh > monitor.height / 2 || bw < bh / 2)
            return;     // not plainly in a top or bottom bar: GNOME's cap is fine
        if (bx + bw / 2 < monitor.x + monitor.width * 0.02 || bx + bw / 2 > monitor.x + monitor.width * 0.98)
            return;
        const wa = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const gap = menu.get_theme_node().get_length('-boxpointer-gap');
        // which way the menu opens follows from where the button is (the menu's own arrow side is only settled once
        // it has been positioned, after this runs)
        const topBar = by + bh / 2 < monitor.y + monitor.height / 2;
        const room = topBar
            ? wa.y + wa.height - Math.max(wa.y, by + bh + gap)      // a top bar: the menu hangs below the button
            : Math.min(wa.y + wa.height, by - gap) - wa.y;          // a bottom bar: it rises above it
        this._menuMaxPx = room - menu.margin_top - menu.margin_bottom;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        menu.style = `max-height: ${Math.max(200, Math.floor(this._menuMaxPx / scale))}px;`;
    }

    // The height the All Apps grid settles at: its natural height, less whatever the menu would overflow the screen by
    // (see _fitMenuToScreen), but not under GRID_MIN_PX. Used to unfold it without a jump at the end.
    _gridFitHeight(natural) {
        const menu = this.menu.actor;
        const wa = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        const maxMenu = this._menuMaxPx ?? wa.height - menu.margin_top - menu.margin_bottom;
        const chrome = menu.height - this._menuScroll.height;      // the menu's own border and padding
        const [, content] = this._menuSection.actor.get_preferred_height(this._menuSection.actor.width || -1);
        const over = content + chrome - maxMenu;
        return Math.max(Math.min(natural, GRID_MIN_PX), natural - Math.max(0, over));
    }

    // The Call dialog (contacts + keypad), or during a call the keypad that sends tones.
    _openCallDialog(mode) {
        this.menu.close();
        this._callDialog?.close();
        const dialog = new CallDialog({sock: this._bridgeSock, bt: this._callSection?.bt ?? false, mode,
            unlock: then => this._unlockInPocket(then, null, 'its Bluetooth settings'),
            onPaired: () => {
                if (!this._destroyed && !this._callDialog)
                    this._openCallDialog('call');
            }});
        dialog.connect('closed', () => {
            if (this._callDialog === dialog)
                this._callDialog = null;
        });
        this._callDialog = dialog;
        dialog.open();
    }

    // the top-bar icon during a call: green while one is up, pulsing while one rings
    _showCallState(state) {
        if (this._destroyed || !this._panelIcon)
            return;
        this._panelIcon.icon_name = state ? 'call-start-symbolic' : 'phone-symbolic';
        this._panelIcon.remove_style_class_name('gbos-panel-call');
        this._panelIcon.remove_style_class_name('gbos-panel-ringing');
        if (state)
            this._panelIcon.add_style_class_name(state === 'ringing' ? 'gbos-panel-ringing' : 'gbos-panel-call');
    }

    _recordRecentPkg(pkg) {
        const next = [pkg, ...this._recentPkgs.filter(p => p !== pkg)].slice(0, MAX_RECENT);
        this._recentPkgs = next;
        _saveRecentPkgs(next);
    }

    _sendDaemonCommand(cmd, callback, timeout = 3) {
        if (this._destroyed)
            return;

        const host = DEFAULT_BRIDGE_IP;
        const client = new Gio.SocketClient();
        client.set_timeout(timeout);

        client.connect_to_host_async(`${host}:${DAEMON_PORT}`, DAEMON_PORT, this._cancellable, (_c, res) => {
            if (this._destroyed)
                return;
            let conn;
            try {
                conn = client.connect_to_host_finish(res);
            } catch (_e) {
                callback(null);
                return;
            }

            const finish = reply => {
                try {
                    conn.close_async(GLib.PRIORITY_DEFAULT, null, null);
                } catch (_e) {
                    // Best-effort close.
                }
                if (!this._destroyed)
                    callback(reply);
            };

            try {
                const payload = new TextEncoder().encode(`${cmd}\n`);
                const out = conn.get_output_stream();
                out.write_all_async(payload, GLib.PRIORITY_DEFAULT, this._cancellable, (_s, wres) => {
                    if (this._destroyed) {
                        finish(null);
                        return;
                    }
                    try {
                        const [ok] = out.write_all_finish(wres);
                        if (!ok) {
                            finish(null);
                            return;
                        }
                        const dataIn = Gio.DataInputStream.new(conn.get_input_stream());
                        dataIn.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (_d, rres) => {
                            if (this._destroyed) {
                                finish(null);
                                return;
                            }
                            try {
                                const [line] = dataIn.read_line_finish_utf8(rres);
                                finish(line ?? null);
                            } catch (_e) {
                                finish(null);
                            }
                        });
                    } catch (_e) {
                        finish(null);
                    }
                });
            } catch (_e) {
                finish(null);
            }
        });
    }

    _refreshStatus() {
        if (this._destroyed || this._polling)
            return;
        this._polling = true;

        this._sendDaemonCommand('STATUS', reply => {
            this._polling = false;
            if (this._destroyed)
                return;

            if (!reply) {
                this._updateBatteryPanel({});
                this._setDotClass('gbos-dot-offline');
                this._titleLabel.text = 'Phone Hub \u2022 Offline';
                this._subLabel.text = 'Link daemon unreachable';
                return;
            }

            let data;
            try {
                data = JSON.parse(reply);
            } catch (_e) {
                this._updateBatteryPanel({});
                this._setDotClass('gbos-dot-offline');
                this._titleLabel.text = 'Phone Hub \u2022 Error';
                this._subLabel.text = 'Unexpected response from link daemon';
                return;
            }

            const cds = String(data.cds ?? 'disconnected').toLowerCase();
            const waydroid = String(data.waydroid ?? (cds === 'stopped' ? 'stopped' : 'running')).toLowerCase();
            const offstage = Number(data.offstage ?? 0) || 0;
            this._checkAutoPocket(offstage);
            const appcast = String(data.appcast ?? 'inactive').toLowerCase();
            const cast = String(data.cast ?? (appcast === 'off' ? 'off' : 'on')).toLowerCase();
            const rawPhone = String(data.phone ?? '').trim();
            this._updateBatteryPanel(data);
            const phoneSuffix = rawPhone && rawPhone !== 'none' ? ` (${rawPhone})` : '';
            // 'absent': a GNOME Integration install (phone link only, no GBOS): its GBOS items are hidden.
            const gbosAbsent = waydroid === 'absent';
            const gbosRunning = waydroid === 'running';
            if (this._desktopItem)
                this._desktopItem.visible = !gbosAbsent;
            this._closeDesktopItem?.setSensitive(gbosRunning);
            this._shutdownGbosItem?.setSensitive(gbosRunning);
            if (this._closeDesktopItem)
                this._closeDesktopItem.visible = !gbosAbsent;
            if (this._shutdownGbosItem)
                this._shutdownGbosItem.visible = !gbosAbsent;
            const gbosOff = gbosAbsent ? '' : ' \u2022 GBOS Off';

            if (waydroid === 'stopped' || gbosAbsent) {
                if (cast === 'on' && offstage > 0) {
                    this._setDotClass('gbos-dot-live');
                    this._titleLabel.text = 'Phone \u2022 Direct Live';
                    this._subLabel.text = `Offstage: ${offstage} ${offstage === 1 ? 'app' : 'apps'}${gbosOff}${phoneSuffix}`;
                } else if (cast === 'on') {
                    this._setDotClass('gbos-dot-direct');
                    this._titleLabel.text = 'Phone \u2022 Direct Mode';
                    this._subLabel.text = `Offstage Ready${gbosOff}${phoneSuffix}`;
                } else {
                    this._setDotClass('gbos-dot-offline');
                    this._titleLabel.text = 'Phone \u2022 Offline';
                    this._subLabel.text = `Phone unreachable${gbosOff}`;
                }
            } else if (cds === 'connected') {
                if (cast === 'off' || appcast === 'off') {
                    this._setDotClass('gbos-dot-paused');
                    this._titleLabel.text = 'Phone \u2022 Cast Off';
                    this._subLabel.text = 'GBOS Cast is turned off on phone';
                } else if (appcast === 'live') {
                    this._setDotClass('gbos-dot-live');
                    this._titleLabel.text = 'Phone \u2022 Connected';
                    this._subLabel.text = `AppCast: Live${phoneSuffix}`;
                } else {
                    this._setDotClass('gbos-dot-connected');
                    this._titleLabel.text = 'Phone \u2022 Connected';
                    this._subLabel.text = `AppCast: Ready${phoneSuffix}`;
                }
            } else if (cast === 'on') {
                // GBOS runs but its own Phone Hub link (CDS) is not up, which takes a while after GBOS starts. The
                // direct link to the phone works all the same: show that, not a link failure.
                const noHub = ' \u2022 GBOS Phone Hub not linked yet';
                if (appcast === 'live') {
                    this._setDotClass('gbos-dot-live');
                    this._titleLabel.text = 'Phone \u2022 Cast Live';
                    this._subLabel.text = `AppCast: Live${noHub}${phoneSuffix}`;
                } else if (offstage > 0) {
                    this._setDotClass('gbos-dot-live');
                    this._titleLabel.text = 'Phone \u2022 Direct Live';
                    this._subLabel.text = `Offstage: ${offstage} ${offstage === 1 ? 'app' : 'apps'}${noHub}${phoneSuffix}`;
                } else {
                    this._setDotClass('gbos-dot-direct');
                    this._titleLabel.text = 'Phone \u2022 Direct Mode';
                    this._subLabel.text = `Offstage Ready${noHub}${phoneSuffix}`;
                }
            } else {
                // (data.phone is the last known address, so it cannot tell an unreachable phone from Cast being off)
                this._setDotClass('gbos-dot-offline');
                this._titleLabel.text = 'Phone \u2022 Offline';
                this._subLabel.text = 'Phone unreachable, or GBOS Cast is off on the phone';
            }
        });
    }

    // how = on | off | keep | status. The reply's state is the truth: the helper ends pocket mode by itself on the power
    // button or when renewals stop, and an older helper (before v16) answers "unsupported".
    _setPocket(how, onDone = null) {
        this._sendDaemonCommand(`POCKET ${how}`, reply => {
            if (this._destroyed)
                return;
            let st = 'unreachable';
            let locked = false;
            try {
                const r = reply ? JSON.parse(reply) : {};
                st = r.pocket ?? 'unreachable';
                locked = r.locked === true;
            } catch (_e) {
                st = 'unreachable';
            }
            const on = st === 'on';
            if (!on && st !== 'unreachable')
                this._autoPocket = null;    // ended (power button, lease, switched off): nothing left to undo
            void locked;    // the PIN is asked for only when the phone is actually needed (_whenPhoneUsable)
            if (this._pocketItem.state !== on)
                this._pocketItem.setToggleState(on);
            if (how === 'on' && !on) {
                this._subLabel.text = st === 'unsupported'
                    ? 'Pocket mode needs the newer phone helper: tap Re-arm in GBOS Cast'
                    : 'Pocket mode: phone not reachable';
            }
            if (on && !this._pocketKeepId) {
                this._pocketKeepId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
                    if (this._destroyed) {
                        this._pocketKeepId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._setPocket('keep');
                    return GLib.SOURCE_CONTINUE;
                });
            } else if (!on && this._pocketKeepId) {
                GLib.Source.remove(this._pocketKeepId);
                this._pocketKeepId = 0;
            }
            onDone?.(on);
        });
    }

    // how = laptop | phone | status. ShellCast persists /data/local/tmp/gb-cast-audio-off on the phone.
    _setAudioRoute(how) {
        this._sendDaemonCommand(`AUDIO_ROUTE ${how}`, reply => {
            if (this._destroyed)
                return;
            let st = 'unreachable';
            try {
                const r = reply ? JSON.parse(reply) : {};
                st = r.audio ?? 'unreachable';
            } catch (_e) {
                st = 'unreachable';
            }
            if (st === 'laptop' || st === 'phone') {
                const toLaptop = st === 'laptop';
                if (this._audioRouteItem.state !== toLaptop)
                    this._audioRouteItem.setToggleState(toLaptop);
                return;
            }
            if (how === 'status') {
                if (st === 'unsupported' && !this._audioRouteItem.state)
                    this._audioRouteItem.setToggleState(true);
                return;
            }
            const revertTo = how !== 'laptop';
            if (this._audioRouteItem.state !== revertTo)
                this._audioRouteItem.setToggleState(revertTo);
            this._subLabel.text = st === 'unsupported'
                ? 'Audio toggle needs the newer phone helper: tap Re-arm in GBOS Cast'
                : 'Audio route: phone not reachable';
        });
    }

    /*
     * Pocket mode that went on by itself for a locked phone goes off again when the last phone window (an app, Mirror,
     * Desktop) is closed, and the phone helper locks the phone as it was. If no window shows up within a minute (the
     * open failed), the same.
     */
    _checkAutoPocket(windows) {
        const auto = this._autoPocket;
        if (!auto || !this._pocketItem.state)
            return;
        if (windows > 0) {
            auto.sawWindow = true;
            return;
        }
        if (!auto.sawWindow && GLib.get_monotonic_time() - auto.since < 60 * 1000000)
            return;
        this._autoPocket = null;
        console.log('[gbos-phonehub] phone windows closed: turning off the pocket mode a locked phone turned on');
        this._setPocket('off');
    }

    /**
     * Before opening a phone app, the mirror or the phone's desktop: a locked phone turns pocket mode on (screen dark,
     * touches ignored, kept awake) and the PIN is asked for; pocket mode then locks the phone again when it is turned
     * off. An unlocked phone is left as it is (pocket mode stays as the user set it).
     */
    _whenPhoneUsable(then) {
        this._sendDaemonCommand('POCKET status', reply => {
            if (this._destroyed)
                return;
            let locked = false;
            try {
                locked = reply ? JSON.parse(reply).locked === true : false;
            } catch (_e) {
                locked = false;
            }
            if (locked)
                this._unlockInPocket(then);
            else
                then();     // unlocked, unreachable, or a helper too old to say: the open itself reports trouble
        });
    }

    /*
     * The phone is locked: pocket mode on first (so the unlock is undone when pocket mode ends), then the PIN. Used by
     * the menu and by the D-Bus AskPin (notification clicks, the Continue launcher). onCancel hears a cancelled PIN.
     */
    _unlockInPocket(then, onCancel = null, what = null) {
        if (this._pinDialog) {
            onCancel?.();   // a PIN prompt is already up: that one carries on
            return;
        }
        if (this._pocketItem.state) {
            this._askPocketPin(then, onCancel, what);
            return;
        }
        this._setPocket('on', on => {
            if (this._destroyed) {
                onCancel?.();
                return;
            }
            // Unlocked: undo both once its windows are closed (_checkAutoPocket). Cancelled: undo pocket mode now.
            const unlocked = () => {
                if (on)
                    this._autoPocket = {sawWindow: false, since: GLib.get_monotonic_time()};
                then();
            };
            this._askPocketPin(unlocked, () => {
                if (on)
                    this._setPocket('off');
                onCancel?.();
            }, what);
        });
    }

    _askPocketPin(then, onCancel = null, what = null) {
        if (this._pinDialog) {
            onCancel?.();
            return;
        }
        this.menu.close();
        const dialog = new ModalDialog.ModalDialog({styleClass: 'prompt-dialog'});
        const content = new Dialog.MessageDialogContent({
            title: 'Unlock your phone',
            description: what
                ? `The phone is locked. Enter its PIN to open ${what}.`
                : 'The phone is locked. Enter its PIN to open this; it stays unlocked until pocket mode is turned off.',
        });
        const entry = new St.PasswordEntry({
            style_class: 'prompt-dialog-password-entry',
            hint_text: 'PIN',
            can_focus: true,
            x_expand: true,
        });
        const status = new St.Label({style_class: 'prompt-dialog-error-label', text: ''});
        status.clutter_text.line_wrap = true;
        content.add_child(entry);
        content.add_child(status);
        dialog.contentLayout.add_child(content);

        let busy = false;
        let unlocked = false;
        const close = () => {
            if (this._pinDialog === dialog)
                this._pinDialog = null;
            dialog.close();
        };
        // however the dialog goes away (Cancel, Escape, the extension turned off), a caller waiting on it hears back
        dialog.connect('closed', () => {
            if (this._pinDialog === dialog)
                this._pinDialog = null;
            if (!unlocked)
                onCancel?.();
        });
        const submit = () => {
            const pin = entry.get_text();
            if (busy || !/^[0-9A-Za-z]{4,32}$/.test(pin))
                return;
            busy = true;
            status.text = 'Unlocking…';
            entry.set_text('');
            this._sendDaemonCommand(`UNLOCK ${pin}`, reply => {
                busy = false;
                let st = 'unreachable';
                try {
                    st = reply ? JSON.parse(reply).unlock ?? 'unreachable' : 'unreachable';
                } catch (_e) {
                    st = 'unreachable';
                }
                if (st === 'ok') {
                    unlocked = true;
                    close();
                    if (!this._destroyed)
                        then();
                    return;
                }
                status.text = {
                    wrong: 'That PIN didn’t unlock the phone. Try again.',
                    unsupported: 'The phone helper is too old: tap Re-arm in GBOS Cast.',
                    unreachable: 'Phone not reachable.',
                }[st] ?? 'Couldn’t open the phone’s PIN pad. Try again.';
                if (!this._destroyed)
                    entry.grab_key_focus();
            }, 15);
        };
        entry.clutter_text.connect('activate', submit);
        dialog.setButtons([
            {label: 'Cancel', action: close, key: Clutter.KEY_Escape},
            {label: 'Unlock', action: submit, default: true},
        ]);
        dialog.setInitialKeyFocus(entry);
        this._pinDialog = dialog;
        dialog.open();
    }

    /*
     * The link daemon answered offstage_full: the phone already streams as many windows as it can (every PC's count),
     * and one more would open blank. `what` names what was being opened.
     */
    _showWindowsFull(info, what) {
        this.menu.close();
        const max = Number(info.max) || 4;
        const elsewhere = Math.min(Number(info.elsewhere) || 0, max);
        this._subLabel.text = 'Maximum phone windows reached';
        let description = `Your phone can show ${max} windows at once. Close one of them to open ${what}.`;
        if (elsewhere === max)
            description += ' They are all open on another computer.';
        else if (elsewhere > 0)
            description += ` ${elsewhere} of them ${elsewhere === 1 ? 'is' : 'are'} open on another computer.`;
        const dialog = new ModalDialog.ModalDialog({styleClass: 'prompt-dialog'});
        dialog.contentLayout.add_child(new Dialog.MessageDialogContent({
            title: 'Maximum phone windows reached',
            description,
        }));
        dialog.setButtons([
            {label: 'OK', action: () => dialog.close(), key: Clutter.KEY_Escape, default: true},
        ]);
        dialog.open();
    }

    _ring(how) {
        this._sendDaemonCommand(`RING ${how}`, reply => {
            if (this._destroyed)
                return;
            let st = 'unreachable';
            try {
                st = reply ? JSON.parse(reply).ring ?? 'unreachable' : 'unreachable';
            } catch (_e) {
                st = 'unreachable';
            }
            this._ringing = st === 'on';
            this._ringItem.titleLabel.text = this._ringing ? 'Stop ringing' : 'Ring phone';
            this._ringItem.setActive(this._ringing);
            if (st === 'unsupported')
                this._subLabel.text = 'Ringing needs the newer phone helper: tap Re-arm in GBOS Cast';
            else if (st === 'unreachable')
                this._subLabel.text = 'Ring: phone not reachable';
            if (this._ringing) {
                if (this._ringResetId)
                    GLib.Source.remove(this._ringResetId);
                this._ringResetId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 31, () => {
                    this._ringResetId = 0;
                    if (!this._destroyed) {
                        this._ringing = false;
                        this._ringItem.titleLabel.text = 'Ring phone';
                        this._ringItem.setActive(false);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
    }

    _schedulePostOpenRefresh() {
        if (this._postOpenId) {
            GLib.Source.remove(this._postOpenId);
            this._postOpenId = 0;
        }
        this._postOpenId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._postOpenId = 0;
            if (!this._destroyed)
                this._refreshStatus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hasOffWorkspaceWaydroidWindow() {
        try {
            const activeWs = global.workspace_manager.get_active_workspace();
            for (const actor of global.get_window_actors()) {
                const win = actor.meta_window;
                if (!win || win.window_type !== Meta.WindowType.NORMAL)
                    continue;
                const id = `${win.get_wm_class() ?? ''} ${win.get_wm_class_instance() ?? ''} ${win.get_title() ?? ''}`.toLowerCase();
                if (!id.includes('waydroid'))
                    continue;
                const ws = win.get_workspace();
                if (ws && activeWs && ws !== activeWs)
                    return true;
            }
        } catch (e) {
            logError(e, 'gbos-phonehub: failed checking off-workspace Waydroid windows');
        }
        return false;
    }

    _sendAmbientLaunch(command, onReply) {
        const wireCmd = this._hasOffWorkspaceWaydroidWindow()
            ? `STANDALONE ${command}`
            : command;
        this._sendDaemonCommand(wireCmd, onReply);
    }

    _onOpenPhoneDesktop() {
        this._whenPhoneUsable(() => this._openPhoneDesktopNow());
    }

    _openPhoneDesktopNow() {
        this._subLabel.text = 'Opening phone desktop\u2026';
        this._sendAmbientLaunch('OPEN_PHONE_DESKTOP', reply => {
            if (this._destroyed)
                return;
            if (!reply) {
                this._subLabel.text = 'Link daemon unreachable';
                return;
            }
            try {
                const parsed = JSON.parse(reply);
                if (parsed.error === 'phone_locked') {
                    this._unlockInPocket(() => this._openPhoneDesktopNow());
                    return;
                }
                if (parsed.error === 'gbos_stopped') {
                    this._subLabel.text = 'Start Full GBOS Desktop to use Mirror / Desktop';
                    return;
                }
                if (parsed.error === 'offstage_full') {
                    this._showWindowsFull(parsed, 'the phone desktop');
                    return;
                }
                if (parsed.error) {
                    this._subLabel.text = `Failed to open phone desktop: ${parsed.error}`;
                    return;
                }
            } catch (_e) {
                // Ignore parse error if daemon replied.
            }
            this.menu.close();
            this._schedulePostOpenRefresh();
        });
    }

    _onOpenPhoneHome() {
        this._whenPhoneUsable(() => this._openPhoneHomeNow());
    }

    _openPhoneHomeNow() {
        this._subLabel.text = 'Opening phone home screen\u2026';
        this._sendAmbientLaunch('OPEN_PHONE_HOME', reply => {
            if (this._destroyed)
                return;
            if (!reply) {
                this._subLabel.text = 'Link daemon unreachable';
                return;
            }
            try {
                const parsed = JSON.parse(reply);
                if (parsed.error === 'gbos_stopped') {
                    this._subLabel.text = 'Start Full GBOS Desktop to use Mirror / Desktop';
                    return;
                }
                if (parsed.error === 'offstage_full') {
                    this._showWindowsFull(parsed, 'the phone mirror');
                    return;
                }
                if (parsed.error) {
                    this._subLabel.text = `Failed to open phone mirror: ${parsed.error}`;
                    return;
                }
            } catch (_e) {
                // Ignore parse error if daemon replied.
            }
            this.menu.close();
            this._schedulePostOpenRefresh();
        });
    }

    _onOpenPhoneApp(app) {
        this._whenPhoneUsable(() => this._openPhoneAppNow(app));
    }

    _openPhoneAppNow(app) {
        this._recordRecentPkg(app.pkg);
        this._subLabel.text = `Opening ${app.label}\u2026`;
        this._sendAmbientLaunch(`OPEN_APP ${app.pkg}`, reply => {
            if (this._destroyed)
                return;
            if (!reply) {
                this._subLabel.text = 'Link daemon unreachable';
                return;
            }
            try {
                const parsed = JSON.parse(reply);
                if (parsed.error === 'phone_locked') {
                    this._unlockInPocket(() => this._openPhoneAppNow(app));
                    return;
                }
                if (parsed.error === 'offstage_full') {
                    this._showWindowsFull(parsed, app.label);
                    return;
                }
                if (parsed.error) {
                    this._subLabel.text = `Failed to open ${app.label}: ${parsed.error}`;
                    return;
                }
            } catch (_e) {
                // Ignore parse error if daemon replied.
            }
            this.menu.close();
            this._schedulePostOpenRefresh();
        });
    }

    _openFullDesktop() {
        this.menu.close();
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.NONE,
            });
            launcher.spawnv(['waydroid', 'show-full-ui']);
        } catch (e) {
            logError(e, 'gbos-phonehub: failed to launch waydroid show-full-ui');
        }
    }

    _closeDesktopUi() {
        this.menu.close();
        this._sendDaemonCommand('HIDE_GBOS_WINDOW', () => {
            if (!this._destroyed)
                this._schedulePostOpenRefresh();
        });
    }

    _shutdownGbos() {
        this.menu.close();
        this._subLabel.text = 'Shutting down GBOS\u2026';
        this._sendDaemonCommand('SHUTDOWN_GBOS', () => {
            if (!this._destroyed)
                this._schedulePostOpenRefresh();
        });
    }

    _syncPhoneApps() {
        if (this._destroyed || this._syncingApps)
            return;
        this._syncingApps = true;
        this._syncAppsBtn.reactive = false;
        this._syncAppsBtn.can_focus = false;
        this._syncAppsBtn.add_style_class_name('gbos-sync-btn-busy');
        this._syncAppsLabel.text = 'Syncing\u2026';

        this._sendDaemonCommand('SYNC_APPS', reply => {
            if (this._destroyed)
                return;
            this._syncingApps = false;
            this._syncAppsBtn.reactive = true;
            this._syncAppsBtn.can_focus = true;
            this._syncAppsBtn.remove_style_class_name('gbos-sync-btn-busy');
            this._syncAppsLabel.text = 'Sync';

            if (!reply) {
                this._subLabel.text = 'Link daemon unreachable';
                return;
            }
            try {
                const parsed = JSON.parse(reply);
                if (parsed.status === 'ok') {
                    this._loadPhoneApps(true);
                    this._subLabel.text = `Synced ${parsed.apps ?? 0} phone apps`;
                    this._schedulePostOpenRefresh();
                    return;
                }
                if (parsed.error === 'unsupported') {
                    this._subLabel.text = 'Update phone helper (Re-arm) for fast app sync';
                    return;
                }
                if (parsed.error) {
                    this._subLabel.text = parsed.error === 'phone_unreachable'
                        ? 'Phone unreachable'
                        : `App sync failed: ${parsed.error}`;
                }
            } catch (_e) {
                this._subLabel.text = 'Unexpected response from link daemon';
            }
        }, 30);
    }

    destroy() {
        this._destroyed = true;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
        if (this._postOpenId) {
            GLib.Source.remove(this._postOpenId);
            this._postOpenId = 0;
        }
        if (this._pocketKeepId) {
            GLib.Source.remove(this._pocketKeepId);
            this._pocketKeepId = 0;
        }
        stopPairWatch();
        if (this._pinDialog) {
            this._pinDialog.close();
            this._pinDialog = null;
        }
        if (this._callDialog) {
            this._callDialog.close();
            this._callDialog = null;
        }
        this._callSection?.destroy();
        this._callSection = null;
        if (this._ringResetId) {
            GLib.Source.remove(this._ringResetId);
            this._ringResetId = 0;
        }
        if (this._pinRenderId) {
            GLib.Source.remove(this._pinRenderId);
            this._pinRenderId = 0;
        }
        if (this._pinMonitor) {
            DND.removeDragMonitor(this._pinMonitor);
            this._pinMonitor = null;
        }
        this._unmarkDragGrab();
        if (this._menuSignalId && this.menu) {
            this.menu.disconnect(this._menuSignalId);
            this._menuSignalId = 0;
        }
        if (this._clearIconId && this._searchEntry) {
            this._searchEntry.disconnect(this._clearIconId);
            this._clearIconId = 0;
        }
        if (this._searchTextId && this._searchEntry) {
            this._searchEntry.clutter_text.disconnect(this._searchTextId);
            this._searchTextId = 0;
        }
        if (this._searchActivateId && this._searchEntry) {
            this._searchEntry.clutter_text.disconnect(this._searchActivateId);
            this._searchActivateId = 0;
        }
        super.destroy();
    }
});

// The phone bridge (gb-phone-bridge.py) asks "Boot GBOS / Do Nothing" in a zenity dialog when a phone notification is
// clicked with GBOS off. That click happens inside GNOME's notification list, whose grab swallowed the first click on
// the dialog, and GNOME's focus-stealing prevention left the dialog unfocused. From inside the shell: close the list and
// focus the dialog as soon as it appears.
const GBOS_PROMPT_APP_ID = 'com.gbos.BootPrompt';   // host/phonehub/gb-boot-prompt

function _isGbosDialog(win) {
    return win && (win.get_wm_class() ?? '') === GBOS_PROMPT_APP_ID;
}

function _focusGbosDialog(win) {
    try {
        Main.panel.closeCalendar();
        Main.activateWindow(win);
        console.log('[gbos-phonehub] boot prompt: closed the notification list and focused it');
    } catch (e) {
        logError(e, 'gbos-phonehub: could not focus the GBOS dialog');
    }
}

export default class GbosPhoneHubExtension extends Extension {
    enable() {
        this._indicator = new GbosPhoneHubIndicator();
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        try {
            const state = _readConfigValue('GB_STATE') || GLib.build_filenamev([GLib.get_user_cache_dir(), 'gbos']);
            this._deskWidgets = new DeskWidgets({
                stateDir: state,
                runDir: GLib.getenv('GB_RUN') || GLib.build_filenamev([GLib.get_user_runtime_dir(), 'gbos']),
                appLabel: pkg => this._indicator?._apps?.find(a => a.pkg === pkg)?.label ?? null,
                appIcon: pkg => _appIcon(GLib.build_filenamev([_resolveAppsDir(), 'icons', `${pkg}.png`])),
            });
            this._indicator.onAddWidget = () => this._deskWidgets?.openPicker();
        } catch (e) {
            logError(e, 'gbos-phonehub: phone widgets on the desktop are unavailable');
            this._deskWidgets = null;
        }
        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            AskPinAsync: ([what], invocation) => {
                let answered = false;
                const answer = ok => {
                    if (answered)
                        return;
                    answered = true;
                    invocation.return_value(new GLib.Variant('(b)', [ok]));
                };
                if (!this._indicator) {
                    answer(false);
                    return;
                }
                this._indicator._unlockInPocket(() => answer(true), () => answer(false), what || null);
            },
        });
        this._dbus.export(Gio.DBus.session, DBUS_PATH);
        // A Wayland window's app id can arrive just after 'window-created': look a few times over the first second.
        this._winCreatedId = global.display.connect('window-created', (_d, win) => {
            let tries = 0;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                if (_isGbosDialog(win)) {
                    _focusGbosDialog(win);
                    return GLib.SOURCE_REMOVE;
                }
                if (++tries < 20)
                    return GLib.SOURCE_CONTINUE;
                if ((win.get_title() ?? '') === 'GBOS is off')
                    console.log(`[gbos-phonehub] boot prompt not matched: wm_class=${win.get_wm_class()}`);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    disable() {
        this._deskWidgets?.destroy();
        this._deskWidgets = null;
        this._dbus?.unexport();
        this._dbus = null;
        if (this._winCreatedId) {
            global.display.disconnect(this._winCreatedId);
            this._winCreatedId = 0;
        }
        this._indicator?.destroy();
        this._indicator = null;
    }
}
