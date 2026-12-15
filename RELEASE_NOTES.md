# GBOS Experience Stack for Linux — v0.7.0-pre

Preview release. The big changes: **your phone's widgets on the GNOME desktop**, **calls you can make and talk on from
the PC** over Bluetooth, and a fix for **laptops that would not stay asleep** while GBOS had the Bluetooth adapter.

**Preview quality.** Built and run on the developer's two machines (a Debian 13 laptop and an HP Chromebook x360 with
Ubuntu 26.04) and one Pixel 7. Expect to read the docs and do some troubleshooting. Back up first: `try.sh` resets
Waydroid.

**Prerequisite:** for full GBOS, a working Waydroid install, binder included. GNOME Integration needs no Waydroid.

> **Upgrading from v0.6.0-pre?** Stop GBOS, `git pull`, then run **Update** in the installer, with Wireless debugging
> on so the phone gets the new GBOS Cast and phone helper. See [Upgrading](#upgrading-from-v060-pre).

## New since v0.6.0-pre

### Phone widgets on the GNOME desktop

- Pick any of your phone's home-screen widgets with **Add widget** in the top-bar menu. It sits above the desktop icons
  and below your windows, and updates when it changes on the phone.
- Click it as you would on the phone, scroll its lists with the mouse wheel or touchpad, and drag it anywhere.
- Real resizing, as on the phone's home screen: a bigger widget can show more. **Zoom** only scales the picture.
- A click that opens an app opens it in a phone window, and a widget that asks for settings shows them in one.
- Each PC has its own widgets. While the phone is away they keep their last picture, faded and marked
  "Phone not linked".

### Calls from the PC

With the phone also connected to the PC over Bluetooth:

- **Talk on the PC.** A call answered from the PC's banner or menu uses the PC's speakers and microphone; one answered
  on the phone stays there. **Talk here** moves a call that is already up to the PC.
- **A dialer** in the top-bar menu: search your phone's contacts or type a number, with a keypad for phone menus.
  Android asks once whether this PC may read your contacts.
- **Connects by itself.** If the phone isn't connected when you press **Call**, the PC connects to it first, for calls
  only, so music stays where it was.
- A call in progress has its own card in the menu, with **Mute**, **Keypad** and **Hang up**. Answering switches the
  PC's microphone on, and it goes back to muted afterwards if it was muted before.

This needs PipeWire 1.4 and WirePlumber 0.5 or later. Without Bluetooth, the banner's buttons still work through the
phone link, and the sound stays on the phone.

### Fixes

- **A laptop would not stay asleep** while GBOS's Bluetooth was on: it woke within seconds, lid closed, until the
  battery ran down. The PC now turns Android's Bluetooth off before sleeping and back on after you open the lid.
- GBOS no longer opens a phone mirroring window every time it starts. The first window you open from Phone Hub gets it.
- The menu could keep showing "On call" after a call had ended.

## What's in this release

- **Source** (`gbos-0.7.0-pre-src.tar.gz`): the whole repository.
- **Prebuilt Android binaries** (`input-bridge`, `vpd-stub`, `libgb-sf-waydroid.so`, `libgb-hwc-waydroid.so`,
  `vulkan.hybrid64.so`), checked against the committed [`prebuilt.sha256`](prebuilt.sha256) on download. They are the
  same as in v0.6.0-pre.

```sh
installer/gbos-install.py fetch-prebuilt \
  --url https://github.com/thewraith420/gbos-waydroid/releases/download/v0.7.0-pre --dest DIR
```

GBOS Cast (1.38) and the phone helper (v62) are built from source by the installer.

## Upgrading from v0.6.0-pre

You don't need to reinstall, and **don't re-run `try.sh`** (it resets Waydroid).

1. **Stop GBOS**, so the update can restart the Bluetooth service. If it was running, reboot after updating.
2. `git pull` in your copy of the repository.
3. Open the installer (`installer/gbos-installer-gui.py`), go to **Update**, press **Check for updates**, then
   **Update**. In a terminal: `installer/gbos-install.py update status`, then `installer/gbos-install.py update`, as
   your normal user (never with sudo).
4. Have **Wireless debugging** on, so Update can put GBOS Cast 1.38 and the phone helper v62 on the phone.
5. Log out and back in when it offers to, so GNOME loads the new extension.

Coming from an older version? Read the [releases page](https://github.com/thewraith420/gbos-waydroid/releases):
v0.5.0-pre encrypted the phone link, and the phone has to be paired again.

## Known limits

- Calls over Bluetooth have no echo cancellation, so headphones sound best. If people say you sound harsh, lower the
  microphone's input volume (about 40% worked here).
- While GBOS's Bluetooth is on, the PC itself has no Bluetooth, so calls can't be talked on the PC then.
- GBOS and the PC share one Bluetooth adapter, but each pairs with the phone for itself. After GBOS has paired with the
  phone, the PC may need connecting once in **Settings → Bluetooth** before calls work from it again.
- Only apps that use Android's standard call notification get Answer and Decline on the banner.
- The sleep fix has had one short test on real hardware, not yet an overnight one.
- At most four phone windows at a time, across all your PCs. Widgets don't count toward them.
- A clean install was not re-run for this release. The graphical installer has had few runs outside the developer's
  machines.
- After a long time away, Google's Cross-Device link inside GBOS can stay at "Looking for your nearby devices" until
  GBOS is restarted.

## Before you install

- **Full GBOS needs a recent CPU** (run on Intel 13th gen and an Intel N305). `gbos-install.py check` tells you before
  you download anything. GNOME Integration does not have this requirement.
- **`try.sh` resets Waydroid**, deleting existing accounts and apps. `installer/gbos-backup.py` saves and restores them.

## Legal

No Google, Lenovo, Lineage or Chromium binaries are included. The installer fetches each input from its original
publisher and patches your own copies. You are responsible for the license terms of what you download. Code is MIT,
except the GPL-2.0 kernel modules under `kernel/`. Unofficial; not affiliated with or endorsed by Google or Lenovo.

## Earlier releases

See the [releases page](https://github.com/thewraith420/gbos-waydroid/releases).
