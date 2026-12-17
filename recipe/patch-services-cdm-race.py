#!/usr/bin/env python3
"""services.jar: stop a companion-device race from crashing system_server.

    patch-services-cdm-race.py SRC_services.jar DST_services.jar

DevicePresenceProcessor.setOnDevicePresenceEventListener() replays the currently present devices to a newly
registered listener. It iterates the live HashSets in mPresentDevices while making one binder call per device,
without a lock. Cross-Device Sync re-registers its listener on every association change, and a Cross-Device
reconnect creates a new association, so a presence event for the device that just connected can change a set
mid-loop: the iterator throws ConcurrentModificationException and system_server dies (GBOS restarts its whole
framework and logs the user out). Seen 3 times in one day of reconnects.

The patch iterates copies (new ArrayList(entrySet()), new ArrayList(set)) and catches a
ConcurrentModificationException from the copy itself (logs "GBOS: presence changed ..." and skips the rest of
the replay) instead of crashing.

Second race, same service (MEASURED 2026-11-30, a Cross-Device reconnect after a network change):
AssociationStore.broadcastChange() calls mRemoteListeners.broadcast() without a lock, so two association changes
at once make RemoteCallbackList throw "beginBroadcast() called while already in a broadcast"; the exception goes
back over binder to the caller and crashed the Cross-Device app. The patch runs that one broadcast() under a lock on
the RemoteCallbackList, so a second broadcast waits for the first. The listener interface is oneway
(IOnAssociationsChangedListener transacts with FLAG_ONEWAY), so the lock is held only while the calls are queued.

No other methods change. Each method's smali must match the known build exactly, otherwise this stops.

Rewrites classes.dex with baksmali/smali 2.5.2 (single-threaded, so the result is reproducible) and repacks the
jar with every other entry's content identical. Entries are stored, not deflated, so the jar is byte-for-byte
reproducible whatever zlib the host has (Arch ships zlib-ng, which deflates differently). Needs java and the two jars in $GBOS_TOOLS (smali-2.5.2.jar,
baksmali-2.5.2.jar; the installer fetches them, see sources.lock). Scratch goes next to DST, never /tmp.
"""
import os
import shutil
import subprocess
import sys
import zipfile

CLASS = "com/android/server/companion/devicepresence/DevicePresenceProcessor.smali"
SIG = (".method public setOnDevicePresenceEventListener([ILjava/lang/String;"
       "Landroid/companion/IOnDevicePresenceEventListener;)V")

STORE_CLASS = "com/android/server/companion/association/AssociationStore.smali"
STORE_SIG = ".method private broadcastChange(ILandroid/companion/AssociationInfo;)V"
STORE_EDITS = [
    # one more local register for the exception handler (p-registers renumber themselves)
    ("""    .registers 9
    .param p1, "changeType"    # I""",
     """    .registers 10
    .param p1, "changeType"    # I"""),
    ("""    invoke-virtual {v4, v5}, Landroid/os/RemoteCallbackList;->broadcast(Ljava/util/function/BiConsumer;)V
""",
     """    monitor-enter v4

    :try_start_gbos_bcast
    invoke-virtual {v4, v5}, Landroid/os/RemoteCallbackList;->broadcast(Ljava/util/function/BiConsumer;)V

    monitor-exit v4
    :try_end_gbos_bcast
    .catchall {:try_start_gbos_bcast .. :try_end_gbos_bcast} :catchall_gbos_bcast
"""),
    ("""    throw v1
.end method""",
     """    throw v1

    :catchall_gbos_bcast
    move-exception v6

    :try_start_gbos_bcast_exit
    monitor-exit v4
    :try_end_gbos_bcast_exit
    .catchall {:try_start_gbos_bcast_exit .. :try_end_gbos_bcast_exit} :catchall_gbos_bcast

    throw v6
.end method"""),
]

EDITS = [
    # outer loop over a copy of the map's entries; the try range starts here
    ("""    invoke-interface {v3}, Ljava/util/Map;->entrySet()Ljava/util/Set;

    move-result-object v3

    invoke-interface {v3}, Ljava/util/Set;->iterator()Ljava/util/Iterator;

    move-result-object v3
""",
     """    :try_start_gbos
    invoke-interface {v3}, Ljava/util/Map;->entrySet()Ljava/util/Set;

    move-result-object v3

    new-instance v4, Ljava/util/ArrayList;

    invoke-direct {v4, v3}, Ljava/util/ArrayList;-><init>(Ljava/util/Collection;)V

    invoke-virtual {v4}, Ljava/util/ArrayList;->iterator()Ljava/util/Iterator;

    move-result-object v3
"""),
    # inner loop over a copy of each presence set
    ("""    invoke-interface {v6}, Ljava/util/Set;->iterator()Ljava/util/Iterator;

    move-result-object v7
""",
     """    new-instance v7, Ljava/util/ArrayList;

    invoke-direct {v7, v6}, Ljava/util/ArrayList;-><init>(Ljava/util/Collection;)V

    invoke-virtual {v7}, Ljava/util/ArrayList;->iterator()Ljava/util/Iterator;

    move-result-object v7
"""),
    # end of the try range + the handler (v1 still holds the log tag "CDM_DevicePresenceProcessor")
    ("""    :cond_c4
    return-void
""",
     """    :cond_c4
    :try_end_gbos
    .catch Ljava/util/ConcurrentModificationException; {:try_start_gbos .. :try_end_gbos} :catch_gbos_cme

    return-void

    :catch_gbos_cme
    move-exception v2

    const-string v3, "GBOS: presence changed while replaying it to a new listener; skipped the rest of the replay"

    invoke-static {v1, v3, v2}, Landroid/util/Slog;->w(Ljava/lang/String;Ljava/lang/String;Ljava/lang/Throwable;)I

    return-void
"""),
]


def patch_smali(path):
    s = open(path).read()
    start = s.index(SIG)
    end = s.index(".end method", start) + len(".end method")
    m = s[start:end]
    if "GBOS" in m:
        sys.exit("already patched")
    for a, b in EDITS:
        if m.count(a) != 1:
            sys.exit("setOnDevicePresenceEventListener differs from the supported build; not patching")
        m = m.replace(a, b)
    if 'const-string v1, "CDM_DevicePresenceProcessor"' not in m:
        sys.exit("unexpected register use in setOnDevicePresenceEventListener; not patching")
    open(path, "w").write(s[:start] + m + s[end:])


def patch_store(path):
    s = open(path).read()
    start = s.index(STORE_SIG)
    end = s.index(".end method", start) + len(".end method")
    m = s[start:end]
    if "gbos_bcast" in m:
        sys.exit("AssociationStore already patched")
    for a, b in STORE_EDITS:
        if m.count(a) != 1:
            sys.exit("AssociationStore.broadcastChange differs from the supported build; not patching")
        m = m.replace(a, b)
    open(path, "w").write(s[:start] + m + s[end:])


def java(jar, *args, heap="1600m"):
    heap = os.environ.get("GBOS_SMALI_HEAP", heap)     # lower it on a busy machine (e.g. 1100m)
    r = subprocess.run(["nice", "java", "-Xmx" + heap, "-jar", jar, *args], stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, text=True)
    if r.returncode != 0:
        sys.exit("%s failed:\n%s" % (os.path.basename(jar), r.stdout[-4000:]))
    return r.stdout


def main():
    src, dst = sys.argv[1], sys.argv[2]
    tools = os.environ.get("GBOS_TOOLS", "")
    smali = os.path.join(tools, "smali-2.5.2.jar")
    baksmali = os.path.join(tools, "baksmali-2.5.2.jar")
    for j in (smali, baksmali):
        if not os.path.isfile(j):
            sys.exit("missing %s (set GBOS_TOOLS; the installer stages it)" % j)
    if not shutil.which("java"):
        sys.exit("java not found")
    work = dst + ".work"
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    try:
        with zipfile.ZipFile(src) as z:
            names = [i.filename for i in z.infolist()]
            if "classes.dex" not in names:
                sys.exit("no classes.dex in %s" % src)
            with open(os.path.join(work, "classes.dex"), "wb") as f:
                f.write(z.read("classes.dex"))
        java(baksmali, "d", "-j", "1", os.path.join(work, "classes.dex"), "-o", os.path.join(work, "smali"), heap="1200m")
        patch_smali(os.path.join(work, "smali", CLASS))
        patch_store(os.path.join(work, "smali", STORE_CLASS))
        java(smali, "a", "-j", "1", "-a", "30", os.path.join(work, "smali"), "-o", os.path.join(work, "new.dex"))
        new_dex = open(os.path.join(work, "new.dex"), "rb").read()
        with zipfile.ZipFile(src) as a, zipfile.ZipFile(dst, "w") as out:
            for i in a.infolist():
                zi = zipfile.ZipInfo(i.filename, i.date_time)
                zi.compress_type = zipfile.ZIP_STORED   # deflate output differs between zlib and zlib-ng; stored is identical everywhere
                zi.external_attr = i.external_attr
                out.writestr(zi, new_dex if i.filename == "classes.dex" else a.read(i.filename))
        with zipfile.ZipFile(src) as a, zipfile.ZipFile(dst) as b:
            if [x.filename for x in a.infolist()] != [x.filename for x in b.infolist()]:
                sys.exit("repacked jar has different entries")
            for x in a.infolist():
                if x.filename != "classes.dex" and a.read(x.filename) != b.read(x.filename):
                    sys.exit("repacked jar changed %s" % x.filename)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
