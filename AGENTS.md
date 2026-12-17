# Working on this repository (for AI agents and new contributors)

GBOS runs the Android 17 userland of a Lenovo Googlebook (ChromeOS "Android desktop") inside Waydroid on an ordinary Linux
PC, plus a phone link that also works without it. This file is the map for development and troubleshooting. Read it,
then [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). For any failure, search [docs/FIX-CATALOG.md](docs/FIX-CATALOG.md)
first: it lists symptom → cause → fix for everything found so far.

## Repository map

| Path | What it is |
|---|---|
| `sources.lock` | every downloaded input: URL, size, sha256. The Googlebook recovery image pins the **base build** |
| `prebuilt.sha256` | checksums of the release's prebuilt Android binaries (`input-bridge`, `vpd-stub`, the SF/HWC shims) |
| `installer/gbos-install.py` | CLI driver: `check`, `fetch`, `prepare`, `addons`, `update`, `uninstall`, `trim` |
| `installer/derive_patched.py` | extracts files from the user's `system_a.img`, runs `recipe/patch-*.py` on them, **checks each result against a pinned sha256** (`OUTPUTS`) |
| `installer/gbos-doctor.py` | read-only health check of an install (exit 0/1/2) |
| `installer/gbos-installer-gui.py` | GTK front-end; runs exactly the CLI commands |
| `recipe/` | everything that builds and installs the image: `gbos-image.sh` (root: build `system.img`, reset or upgrade Waydroid, boot), `gbos-overlay.sh` (root: bake the persistent overlay), `build-system-img.sh`, binary patchers `patch-*.py`, init scripts `gb-*.sh`, rc files |
| `recipe/PATCHES.md` | what each binary patch changes and how exact it is |
| `kernel/` | optional loadable add-ons, no kernel rebuild: `gbos-vexemu.py` (emulates missing CPU instructions), `gbos-secctx.py` (security-context lookups), `gbos-netfilter-legacy.py` (legacy iptables). `kernel/README.md` |
| `native/` | small C programs for inside Android (built with the NDK or taken prebuilt) |
| `android/` | source of the helper apps baked into the overlay (built by `prepare` with pinned Maven tools) |
| `host/` | PC-side services: phone link, GNOME extension, systemd units (`install-host.sh`) |
| `gpu/` | optional hybrid-GPU mode |
| `tools/` | `test-*.sh` (host-side tests), `scrub.sh` (pre-release leak check), `make-release.sh` |
| `docs/` | user and maintainer docs; `FIX-CATALOG.md` is the knowledge base |

## The pipeline

```
fetch (D)  ->  prepare (D -> W)  ->  sudo W/gbos-image.sh {install|upgrade|boot}  ->  sudo W/gbos-overlay.sh  ->  host services
```

* `D` = downloads (about 10 GB), `W` = work folder. Both live **outside the repo**, on disk, never `/tmp` (often RAM).
* `prepare` copies the recipe scripts into `W` and the root scripts run **from `W`**. After editing `recipe/gbos-image.sh` (or
  any recipe file), re-run `prepare` or copy the file into `W`, or the old copy runs.
* `gbos-image.sh` modes: `install` (resets Waydroid: `waydroid init -f`, old `/data` moved to `data.before-gbos-<time>`),
  `upgrade` (new base image, keeps data, **keeps the vendor image**), `rollback`, `keep`, `boot` (no build: start and collect logs
  into `W/logs`). Env: `PATCH_VENDOR=1` re-patches the vendor image in `boot` mode (pass it through `sudo env`), `BOOT_WAIT`, `GBOS_YES`.
* Images go to `/etc/waydroid-extra/images/`; `waydroid.cfg` points there. The system image is erofs: inspect it without root
  with `dump.erofs --path=/x IMG` and `dump.erofs --cat --path=/x IMG`.

## Rules you must keep

* **Bring your own image.** No third-party binary goes in the repo. Downloads are verified against `sources.lock`.
* **Patch by pattern, assert before writing.** Every patcher checks the exact bytes or smali it expects and refuses otherwise.
  Never weaken that to make a patch "apply".
* **Pins are the contract.** If you change a patcher's output, run that output alone and update its pin in `derive_patched.py`:
  `python3 installer/derive_patched.py --system-a W/system_a.img --out W --recipe recipe --tools W/svc_analysis/tools --only NAME`.
  Outputs must be **reproducible on any host**. Don't let them depend on the host's zlib, thread count or locale (see FIX-CATALOG 39).
* **Reversible and opt-in host changes.** Anything that touches the host (modules, `/etc`, udev, units) needs an undo path and
  is never silent. Users may run this on work machines: prefer session-only or container-scoped fixes over boot-config changes.
* **Kernel add-ons only affect Waydroid.** A probe on a generic kernel function must filter to the Waydroid container
  (pid namespace plus hostname `waydroid`). Docker and the host must see no change.
* Python: standard library only, 3.8+, run patch scripts with `-I` when they read downloaded data.

## Checking a change

```sh
for t in tools/test-*.sh; do bash "$t"; done           # host-side tests, no root
python3 -I -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" installer/gbos-install.py
bash -n recipe/gbos-image.sh
python3 installer/gbos-install.py check                 # preflight on this machine (read-only)
tools/scrub.sh                                          # before a release; it also scans untracked folders in the checkout
```

Add a case to `tools/test-addons-plan.sh` when you change `addons_plan()`. It mocks CPU flags, LSMs and kernel options,
so a new detection rule never depends on the machine running the test.

## Commits and docs

* Subject `Area: what changed` (e.g. `gbos-image.sh: …`, `secctx: …`, `Docs: …`), a blank line, then a body that explains the
  **symptom and the cause**, not only the diff. Group commits by concern.
* Every new failure mode gets a FIX-CATALOG entry: *Symptom* (the exact log line), *Cause*, *Fix*, *Where*, *Status*. Add a row to
  the "I see…" table at the top, and say where it was found (machine/distro).

## Working as an agent on a user's machine

* **You usually have no root.** `sudo` needs a password or fingerprint. Hand the user one copy-pasteable block, say what it changes,
  and ask them to paste the output back. Run everything that needs no root yourself.
* **Readable without root:** `/var/lib/waydroid/{waydroid.cfg,waydroid.prop,waydroid_base.prop,waydroid.log}`, the LXC config in
  `/var/lib/waydroid/lxc/waydroid/`, `/var/lib/waydroid/overlay/` (the baked lower layer), `W/logs/kernel.txt`,
  `/sys/kernel/security/lsm`, `/proc/config.gz`, `/proc/kallsyms` (names only), `/sys/block/dm-*/dm/name`, `/sys/module/*/parameters`.
* **Root only:** `dmesg`, `W/logs/logcat.txt`, `waydroid shell`, `/var/lib/gbos-previous`.
* `waydroid logcat` takes **no** logcat flags. Use `sudo waydroid shell -- /system/bin/logcat -d [-b crash|all]`.
* Early in boot, `waydroid shell` has no `PATH`: call `/system/bin/sh` and `/system/bin/getprop` by absolute path. If even
  `/system/bin/sh` fails with "No such file", the APEXes (and the dynamic linker) are not mounted: look at `apexd` in the kernel log.
* `adb` to the container works only after `W/gb-adb-authorize.sh` (root) on a fresh `/data`.
* The host's `/sys/fs/selinux` existing or not tells you nothing about what the container sees. Check `/sys/kernel/security/lsm`.

## Troubleshooting: walk the boot in order

Gather the host facts first. Most failures so far came from the host, not from GBOS:

```sh
cat /sys/kernel/security/lsm                                     # selinux? apparmor? neither?
zcat /proc/config.gz | grep -E "MODVERSIONS|BINDER|KPROBES|MODULE_SIG_FORCE|CONFIG_LSM="
grep -o -w -E 'gfni|vaes|vpclmulqdq|avx_vnni|sha_ni' /proc/cpuinfo | sort -u
python3 -c "import zlib,sys;print(sys.version.split()[0], zlib.ZLIB_RUNTIME_VERSION)"
sed -n '/\[properties\]/,$p' /var/lib/waydroid/waydroid.cfg      # leftovers from waydroid_script?
ls -la /etc/waydroid-extra/images/                               # symlinks into the user's home?
ls -la --time-style=+%F /var/lib/waydroid/overlay/system        # dirs older than the install = stale overlay (addon.d, product, system_ext)
ls /sys/block | grep -c '^dm-'                                   # leaked APEX devices?
lsmod | grep gbos_ ; python3 kernel/gbos-secctx.py status
```

Then find the first stage that fails:

| Stage / what you see | Look at | Usual causes (FIX-CATALOG) |
|---|---|---|
| `prepare` stops on a pin | the named output | wrong base image; host-dependent output (39) |
| an add-on fails its self-check | `<addons --out>/<name>/build.log` | kernel without `MODVERSIONS` (handled), compiler mismatch warnings are harmless |
| session never starts, `session.txt`: Wayland socket missing | `W/logs/session.txt` | root script used the wrong `WAYLAND_DISPLAY` (fixed in `gbos-image.sh`) |
| container stops within a second, empty logcat | CPU flags | SIGILL: `vexemu` not loaded |
| `vold: Waited for hwservicemanager.ready` forever | `W/logs/kernel.txt` | rc path or stale overlay `system/system_ext`, leaked dm devices (36) |
| `apexd ... DM_DEV_CREATE failed ... busy` | kernel log | leaked `com.android.*` dm devices from killed runs (36) |
| boot animation then black, `odsign` aborts | crash buffer, `binder: failed to get security context` | AppArmor-only kernel: `secctx` (23) |
| black, `system_server`: `Failed to import secret key` / `Keystore super keys`, keystore2 `getcon failed` | crash buffer, keystore2 log | no active LSM: `secctx` generic mode (37) |
| black, `netd` aborts, zygotes killed | `lxc/waydroid/config` | container tweaks lost after `waydroid init/upgrade` (3) |
| black, `system_server` dies every ~5 s on profcollect/USB | crash buffer | Google flag (2) |
| reaches the UI for a moment, loops; `Unsupported zygote ABI: x86` | crash buffer | waydroid_script ABI props in `waydroid.cfg` (38) |
| boots, then restarts minutes in | `logcat -b crash`, tombstones | `system_server` or composer crash, see TROUBLESHOOTING |

Useful one-liners (root):

```sh
sudo waydroid shell -- /system/bin/logcat -d -b crash | tail -60
sudo waydroid shell -- /system/bin/logcat -d '*:E' | awk '{print $6}' | sort | uniq -c | sort -rn | head -25
sudo waydroid shell -- /system/bin/sh -c 'getprop sys.boot_completed; getprop | grep init.svc | grep restarting'
sudo dmesg | grep -v "Waited for" | grep -E "init:|apexd|binder|gbos_" | tail -60
```

Habits that saved time:
* Read the **first** failure in the log, not the loudest. The loud ones are usually consequences: `DeadSystemException`
  in every app means `system_server` died, so look for its own `FATAL EXCEPTION IN SYSTEM PROCESS`.
* `init` swallows some errors silently. A `start` of a missing executable logs nothing, so "service never started" means
  checking the executable path inside the image.
* A machine that ran stock Waydroid before carries state that `waydroid init -f` does **not** clear: `waydroid.cfg [properties]`,
  image symlinks, host modules, dm devices. Compare against a clean install before blaming the recipe.
* Each failed boot can leave half-written state in `/data`. If a fix plainly worked but the symptom changed into a "this
  already exists" error, a fresh `/data` (move it aside, never delete) is a fair test.
* Restart the whole container, not just zygote (`waydroid session stop; sudo waydroid container stop; waydroid session start`).
