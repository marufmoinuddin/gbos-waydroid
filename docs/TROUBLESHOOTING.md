# Troubleshooting

Every entry below was a real failure on the developer's machine, with the fix that worked. For the cause behind each fix, and the dead ends, see the [fix catalog](FIX-CATALOG.md). Commands starting `adb`
assume `adb connect <container address>:5555` (see [the adb tutorial](TUTORIAL-adb.md)) and `adb root`.

## First, run the doctor

```sh
installer/gbos-doctor.py          # also in your work folder; read-only
```

It checks the host, Waydroid, the container settings that `waydroid upgrade` rewrites, the baked overlay (including
files in the writable layer that shadow it), the host services and, if Android is up, its boot state, main user and
the Cross-device link, and prints the fix next to everything it flags. Exit status 0 / 1 / 2 = good / warnings / broken.
`--offline` only looks at files.

## Then, three habits

* **Check what changed before blaming the last change.** One "black screen after my change" turned out to be a Google
  flag that had arrived hours earlier; reverting the change did nothing, which was the clue.
* **Compare checksums.** A stale file in the upper overlay silently shadows a baked fix (see
  [ARCHITECTURE](ARCHITECTURE.md#persistence-where-changes-live)).
* **Do not restart only the Android framework** (`setprop ctl.restart zygote`). It once took the whole UI down. Stop and
  start the container instead.

## Android does not boot

| Symptom | Cause | Fix |
|---|---|---|
| Boot animation, then black; `netd` aborts, `init` keeps killing the zygotes | Waydroid rewrote its config (after `waydroid upgrade` / `waydroid init`) and the container tweaks are gone | `sudo ./restore-container-tweaks.sh`, then `sudo waydroid container stop`, `waydroid session stop`, start again. Backups are kept |
| Boots, then everything restarts a few minutes in | a crash in `system_server` or the hardware composer | read `waydroid log` and `adb logcat -b crash`. The known causes are patched by the recipe; if you see a new one, the build is probably not the supported one |
| Hybrid GPU stopped working | same cause, for the optional GPU mode | `sudo gpu/gbos-gpu apply` |
| `waydroid session start` succeeds but no window ever appears; the container is RUNNING then STOPPED within a second; `logcat` is empty | the CPU lacks instruction sets the image's first process uses (SIGILL) | `grep -o -w -E 'gfni\|vaes\|vpclmulqdq\|avx_vnni\|sha_ni' /proc/cpuinfo \| sort -u` must list all five; `gbos-install.py check` says so. No fix on the host side: see [HARDWARE](HARDWARE.md#what-gbos-needs-from-the-pc) |
| The first boot after `gbos-image.sh` shows VINTF errors like `Unrecognized manifest.version 9.0`, or runs Android 13 | Waydroid initialised from the OLD images in `/var/lib/waydroid/images`: `waydroid init` was run without `-i` | fixed in `gbos-image.sh` (it passes `-i /etc/waydroid-extra/images`); check `grep images_path /var/lib/waydroid/waydroid.cfg` |

## Sign-in, Play Store, storage

| Symptom | Fix |
|---|---|
| The Google sign-in page never loads | the Google-signed WebView does not work in this container; the recipe replaces it with an upstream Chromium WebView. Check `adb shell dumpsys webviewupdate` (provider should be `com.android.webview`) and `adb shell pm path com.google.android.webview` (should print nothing). If an old data copy is listed: `adb shell pm uninstall com.google.android.webview` |
| Play Store error 1047, or Settings, Storage crashes | the vendor manifest still declares a 32-bit codec service that cannot run, which stalls storage setup. `sudo ./gbos-overlay.sh` installs the corrected manifest and the storage fix |
| An app that needs the camera or a sensor crashes | the container has none of the hardware; not a bug |

## Network

| Symptom | Cause | Fix |
|---|---|---|
| Wi-Fi tile says "Networks unavailable" after a restart; `cmd wifi status` not connected | the LAN interface is labelled as Wi-Fi and came up first, hiding Android's Wi-Fi request | automated in `gb-fakeap`. By hand: `ip link set eth1 down`, `cmd wifi connect-network "<your Wi-Fi name>" open`, wait for "connected", `ip link set eth1 up` |
| Android has no LAN address | the host `gb-lan` service is not running | `systemctl status gb-lan`; `sudo gb-lan.py --plan` shows what it would do |
| No Wi-Fi at all | the host `gb-wifi-host` service or the `mac80211_hwsim` module is missing | `systemctl status gb-wifi-host`; `lsmod \| grep hwsim` |

## Phone windows, notifications and calls

These work the same with or without GBOS. Logs: `journalctl --user -u gb-link-daemon -u gb-phone-bridge -f`.

| Symptom | Cause | Fix |
|---|---|---|
| "Maximum phone windows reached" | the phone runs at most four phone windows (Mirror, Phone Desktop and app windows), counted across all your PCs | close one, on any PC, then open the new one |
| After a phone restart the menu shows the phone as unreachable and phone windows don't open | a restart stops the phone helper | unlock the phone once on the same Wi-Fi: GBOS Cast then asks the PC to start the helper again. Or press **Re-arm** in GBOS Cast (it needs Wireless debugging; Developer options → *Quick settings developer tiles* adds a Wireless debugging tile). Check that **USB debugging** is still on: turning it off stops the helper |
| The PC cannot reach the phone at all: ping and every port time out, adb pairing fails with `protocol fault`, yet the phone still finds the PC (its discovery probes show in `journalctl --user -u gb-discover`) | seen once after a phone update, with the PC's Wi-Fi only half working (cause unknown) | turn the PC's Wi-Fi off and on; if that does not help, restart the PC |
| A phone window closed by itself | the same app was opened on another PC (it moves there), or `gb-link-daemon` was restarted (that closes every phone window) | open it again |
| No phone notifications on the PC | the **Notifications** switch in the top-bar menu is off, `gb-phone-bridge` is not running, or GBOS Cast lost its notification access | turn the switch on; `systemctl --user status gb-phone-bridge`; on the phone, Settings → Notifications → Device & app notifications → GBOS Cast on |
| A call shows a plain notification without **Answer** and **Decline** | the phone has a GBOS Cast older than 1.25, or the calling app does not use Android's standard call notification | run Update with Wireless debugging on, so the phone gets the new GBOS Cast; otherwise answer on the phone |
| **Call** says the phone needs to be paired again | GBOS paired with the phone through the same adapter, or the phone forgot this PC | press **Pair phone** in the dialer. After you confirm, it forgets the old pairing and opens the PC's Bluetooth settings and your phone's Settings in a window; the window opens on **Pair new device** (phone helper v63 or later; otherwise open Connected devices → Pair new device), then pick the phone on the PC |
| **Call** says to pair your phone, or a call's sound stays on the phone | the phone is not paired with this PC over Bluetooth, GBOS's Bluetooth has the adapter, or PipeWire is older than 1.4 | pair the phone in the PC's Bluetooth settings; turn Bluetooth off inside GBOS while you want calls on the PC |
| The dialer shows no contacts | the phone has not allowed this PC to read them | allow contact access for this PC in the phone's Bluetooth settings; typed numbers still dial |
| People say your voice is harsh or crunchy on a call from the PC | the microphone's input volume is too high | lower it in the PC's sound settings (about 40% worked on the developer's laptop) |
| A laptop wakes by itself with the lid closed while GBOS is running | an older Bluetooth sharing service, or one not restarted since the update | run **Update features**, then reboot; `journalctl -u gb-bt-bridge` shows "going to sleep" at each suspend with Android Bluetooth on |
| **Add widget** says your phone did not answer, or the desktop widgets stop updating | the phone link is down, `gb-phone-bridge` is not running, or the phone has a GBOS Cast older than 1.27 | `systemctl --user status gb-phone-bridge`; run Update with Wireless debugging on |
| Clicking a desktop widget opens nothing, or a widget that asks for settings cannot be added | opening apps needs GBOS Cast 1.28, settings 1.29 and scrolling 1.30; or four phone windows are already open (a message says so) | run Update with Wireless debugging on; or close a phone window, then click again |
| A desktop widget's menu has only **Zoom in** / **Zoom out**, or resizing shows the same thing bigger | resizing needs GBOS Cast 1.35 and the extension from the same update (log out once after it); zoom only scales the picture on this PC; some widgets have one size, or a largest one (that menu item is greyed out) | run Update with Wireless debugging on, then log out and back in |
| **Add widget** says the phone already shows 16 widgets (older GBOS Cast: "no room left on the phone's widget page") | the phone hosts at most 16 desktop widgets for all your PCs together; GBOS Cast 1.34 and 1.35 had a smaller, size-based limit | remove a widget on one of your PCs; or run Update with Wireless debugging on |
| Desktop widgets are grey with "Phone not linked since ..." | the phone link is down: the phone is off the network, asleep without Wi-Fi, or `gb-phone-bridge` stopped; they update again by themselves once it is back | check the phone's Wi-Fi; `systemctl --user status gb-phone-bridge` |
| Desktop widgets added on one PC don't show on the other | expected since GBOS Cast 1.35: each PC has its own widgets. Widgets from before that went to the first PC that asked for its widgets | add the widget on the other PC too; it gets its own size there |
| A silent "Linked to your PC" notification stays on the phone | GBOS Cast 1.27 and newer keep running as a foreground service while linked: Android 17 freezes background apps, which cut the link and lost commands from the PC | nothing to fix: it goes away when GBOS Cast stops |

## Phone Hub

First stop: `~/.local/share/gbos/phonehub/appcast_up.sh status`. It shows the container, Android's boot state, frida,
the Cross-device link, the cast session and the listening ports in one screen.

| Symptom | Cause | Fix |
|---|---|---|
| Fresh install: the link says "Waiting for connections" forever although the phone works with another PC; logcat shows `Main Tidepool status toggle not enabled` | *Cross-device services* is off **in GBOS** (it starts off on a fresh install), so GBOS has no presence credentials and the phone does not know it | In GBOS: Settings → Google → Devices & sharing → Cross-device services → on, then Reconnect. `gb-userfixes.sh` warns about it |
| Cross-device stays on "Looking for your nearby devices..." after a restart | Play services holds a stale view of the account's cross-device state and answers "not available" | on the phone, toggle *Cross-device services* **first**; then in the container `am force-stop com.google.ambient.streaming` and `am force-stop com.google.android.gms` (about 40 s to come back). The keeper now does the second half itself |
| Connects but drops every few minutes, bandwidth stays LOW, log shows BLE only | Play services' LAN traffic was routed out of the wrong interface, so the Wi-Fi upgrade never completes | the keeper installs an `ip rule` for it (`adb shell ip rule \| grep 15030`); if it is missing, check `journalctl --user -u gb-hub-link` |
| The keeper seems to do nothing | a stale lock file says a cast is live | delete `$XDG_RUNTIME_DIR/gbos/gb-appcast.lock`; `appcast_up.sh status` reports "keeper standing down" when it exists |
| App Cast window opens but no frames arrive | the phone is not casting | open GBOS Cast on the phone and press *Start casting*. The supervisor stops after five empty launches rather than loop; then `systemctl --user restart gb-appcast` |
| You want the phone screen to open in GBOS by itself at boot, as it did up to v0.6.0-pre (GBOS now opens no App Cast window until you open one from Phone Hub) | App Cast waits for the first window GBOS opens and serves that one | `systemctl --user edit gb-appcast`, add `Environment=GB_LAUNCH_ON_START=1` under `[Service]`, then `systemctl --user restart gb-appcast` |
| Picture works, clicks do nothing | the phone-side gesture agent died (the phone rebooted) | press *Re-arm* in the phone app (wireless debugging on), or restart the cast |
| Everything stalls while a host job runs | memory pressure: Android's killer removes Play services and the cast app | stop heavy host jobs while casting; see Memory below |
| Sound from the phone is missing | `gb-audio` not running, or the phone app's audio is off | `systemctl --user status gb-audio` (port 8101) |
| Cross-device connects, then drops every minute or two (the keeper logs `link is DOWN` / `restored` in a loop), or GBOS restarts itself right after connecting | Cross-Device registers the phone with Android's companion-device service as a new association on every reconnect and never removes old ones (App Cast adds a `SyntheticPhone` one per session). Hundreds of them make every change slow; the link's status flaps although the connection underneath is up, and a change can crash `system_server` (`ConcurrentModificationException` in `DevicePresenceProcessor`). `gbos-doctor.py` shows the count | the Continue On bridge (`gb-continuity.jar`, v0.2.1 and later) keeps the one in use and removes the rest, 20 a minute: re-run Prepare and `gbos-overlay.sh`. To check by hand: `adb shell cmd companiondevice list 10` |
| Cross-device never connects; the keeper's log repeats `Gate forced 0 time(s)` | on legacy images without `waydroid_lid` (`mBaseState=CLOSED`), the Cross-Device Services app (`com.google.ambient.streaming`) updated itself and its obfuscated class names changed, so the keeper's debugger breakpoint lands on nothing; on current images with `waydroid_lid` (`mBaseState=OPEN`), `jdb` is not needed | update `input-bridge` for native `waydroid_lid` (`gbos-doctor.py` checks base device state), or let `resolve_cds_names.py` resolve the new names automatically |

### When an app update renames the classes

On images with virtual `waydroid_lid` (`mBaseState=OPEN`), Cross-Device discovery connects natively without `jdb`; `gb-hub-link.sh` automatically uses `resolve_cds_names.py` whenever falling back to `jdb`, and `appcast_session.py` uses `resolve_cds_names.py` on every App Cast launch.

The pure-Python DEX resolver (`host/phonehub/injector/resolve_cds_names.py`) extracts the obfuscated names directly from the container's `base.apk` using each class's invariant log/signature fingerprints and caches them in `~/.cache/gbos/cds-names-<versionCode>.json`. Known names:

| Role | Where it is used | Before 2026-11-15 | 1.0.1387 (versionCode 100143140) | 1.0.1392 (versionCode 100144420) | Identifying string |
|---|---|---|---|---|---|
| discovery gate | `gb-hub-link.sh` `GATE` (or `GB_GATE_CLASS`, legacy `jdb` fallback only) | `lin` | `myr` | `nbh` | `Discovery is not paused, starting discoverDevices.` |
| stall/launch watchdog | `injector/feed_live.js` `N_STALL` | `kkp` | `mbo`, `lyy` | `mbl`, `mec` | `Stream stalled for %d ms` |
| connection attempt | `injector/feed_live.js` `N_CONN` | `kjq` | `map` | `mdd` | `SecurityException during connection` |
| Kotlin `Unit` | `injector/feed_live.js` `N_UNIT` | `xil` | `zlf` | `xlo` | `kotlin.Unit` |
| video decoder (fallback) | `injector/feed_live.js` `N_JYS` | `jys` | `jys` | `lmn` | `Failed to start MediaCodec video decoder` |
| codec list (static helpers) | `injector/appcast_loopback.js` `N_CODECS` | `jwi` | `ljx` | `lkv` | `c2.android.` |
| display session | `injector/appcast_loopback.js` `N_DISPLAY` | `kan` | `lnp` | `lox` | `Released display-specific wake lock and Wi-Fi lock` |
| connect hook | `injector/appcast_loopback.js` `N_CONNECT` | `llz` | `ncd` | `net` | `DeviceLinkService#connectDevice: Failed to notify listener.` |
| device link | `injector/appcast_loopback.js` `N_LINK` | `lmb` | `ncf` | `nev` | `Closing channel for device %s` |

To refresh or inspect the resolved mapping manually against the running container:

```sh
python3 host/phonehub/injector/resolve_cds_names.py --container 192.168.240.112:5555
```

Or to inspect a pulled APK offline with [baksmali](https://github.com/baksmali/smali/releases) and verify manually:

```sh
adb shell pm path --user 10 com.google.ambient.streaming      # the /data/app/... base.apk
adb pull <that path> cds.apk
mkdir cds && cd cds && unzip -q ../cds.apk 'classes*.dex'
for d in classes*.dex; do java -Xmx768m -jar baksmali.jar d "$d" -o smali; done
grep -rlF 'Discovery is not paused, starting discoverDevices.' smali     # -> smali/<name>.smali
```

**Method names move too.** In 1.0.1387 the codec helpers kept their class role (`jwi` → `ljx`, `lkv` in 1.0.1392) but shifted method names: the decoder-name
method `f(String,boolean,boolean)` became `e`, `g(String,boolean)` became `f`, and `h(List)` became `g`
(`N_CODECS_DECNAME`, `N_CODECS_NAME`, `N_CODECS_MIME`). Hooking the old names attached string-returning replacements to
unrelated methods and crashed the app's garbage collector (`GC tried to mark invalid reference`) about 13 s after a cast
started. `resolve_cds_names.py` resolves these methods by exact JVM parameter/return signatures, and the hooks are pinned
with `.overload(...)` so a future mismatch fails safely with a warning.

Check any new match manually if auto-resolution ever fails, and please open an issue with the version and the names.

## Sound, memory, shutdown

* **No sound after boot:** `adb shell dumpsys media.audio_flinger | grep "Master mute"` should read `off` shortly after boot;
  the `gb-audiofix` service clears it. If it does not, `adb shell logcat -d | grep audiofix`.
* **Memory:** on a machine with 8 GB or less, Android's low-memory killer and the host's OOM killer both show up under load. The
  recipe keeps `system_server` and `surfaceflinger` out of the OOM killer (`gb-oomguard`). Big compiles or decompiles on the host
  while casting will still hurt: cap their heap or wait.
* **Waydroid still "running" after Android shut itself down:** the `gb-autostop` user service finishes the shutdown. If you
  did not install it: `waydroid session stop`.
* **GBOS will not stop, and `/var/lib/waydroid/waydroid.log` says "Too many open files"** (or "Couldn't get LXC status";
  `waydroid status` reads Container STOPPED while Android's processes still run): Waydroid's root container service has
  run out of file descriptors. Each `waydroid status` while a session runs costs it some that it never gives back
  (measured on Waydroid 1.6: it held 1023 of 1024, nearly all pipes and epoll handles; about 500 calls fill it). GBOS's
  services read the container's address from Waydroid's DHCP lease file instead (since 2026-12-07; before that the link
  keeper still asked every 5 s while Android was booting or on the login screen), so on a current install this should not come back. To recover, as root:
  `lxc-stop -P /var/lib/waydroid/lxc -n waydroid -k`, then `systemctl restart waydroid-container`. Restarting the service
  alone leaves the old container and Android running. Avoid scripts or widgets that run `waydroid status` in a loop.
* **Hiding the host's top panel used to crash Android** (an input hover assertion after a display resize). The recipe contains
  the fix; no verification is recorded, so report a crash here if you see one.

## Digging deeper

* A root shell: `adb root` (the plain `adb shell` user cannot do most of this). The container address is in `waydroid status`.
* `adb logcat` echoes your own commands back; filter with `grep -v adbd` or you will count your own grep.
* Live look inside a WebView: `/data/local/tmp/eval-js` talks to its DevTools socket (email step only, never a password screen).
* Java without source: `am set-debug-app -w <pkg>`, `adb forward tcp:8700 jdwp:<pid>`, `jdb -attach localhost:8700`; the first
  command must be `suspend`.
* Host side logs: `journalctl --user -u 'gb-*'`, `/run/user/$UID/gbos/*.log`.
* **Never:** run `gbos-image.sh` or `waydroid init -f` unless you mean to reset Waydroid; run `adb kill-server` while services are using adb.
