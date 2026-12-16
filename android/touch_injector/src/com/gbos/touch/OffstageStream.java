package com.gbos.touch;

import android.hardware.display.VirtualDisplay;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.view.Surface;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Multi-session H.264 streamer dedicated to standalone Offstage windows. Each session owns an
 * independent VirtualDisplay (or Display 0 capture for Mirror Mode / decorated display for Desktop Mode)
 * and MediaCodec encoder pushed to its host libadwaita viewer.
 */
final class OffstageStream {
    private OffstageStream() {}

    private static final int MAX_SESSIONS = 4;
    private static final String DEFAULT_SID = "default";
    private static final ConcurrentHashMap<String, Session> SESSIONS = new ConcurrentHashMap<>();
    private static volatile long takeoverSuppressUntil = 0;

    static void suppressTakeover() {
        takeoverSuppressUntil = System.currentTimeMillis() + 3500;
    }

    private static String sanitizeSid(String sid) {
        return (sid != null && sid.matches("[A-Za-z0-9._-]{1,64}")) ? sid : DEFAULT_SID;
    }

    private static int clamp(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    private static String modeForPkg(String pkg) {
        if ("gbos.phone.mirror".equals(pkg)) return "mirror";
        if ("gbos.phone.desktop".equals(pkg)) return "desktop";
        return "app";
    }

    static boolean isActive() {
        for (Session s : SESSIONS.values()) {
            if (s.active) return true;
        }
        return false;
    }

    static boolean hasSessionForHost(String host) {
        if (host == null || host.isEmpty()) return false;
        for (Session s : SESSIONS.values()) {
            if (s.active && host.equals(s.targetHost)) return true;
        }
        return false;
    }

    static boolean isMirrorActive() {
        for (Session s : SESSIONS.values()) {
            if (s.active && "mirror".equals(s.mode)) return true;
        }
        return false;
    }

    static boolean isMirrorSid(String sid) {
        if (sid == null || sid.isEmpty()) return false;
        Session s = SESSIONS.get(sid);
        return s != null && s.active && "mirror".equals(s.mode);
    }

    static float inputScaleFor(String sid) {
        if (sid == null || sid.isEmpty()) return 1f;
        Session s = SESSIONS.get(sid);
        return (s != null && s.active) ? s.inputScale : 1f;
    }

    static int desktopDisplayId() {
        for (Session s : SESSIONS.values()) {
            if (s.active && "desktop".equals(s.mode) && s.displayId >= 0) return s.displayId;
        }
        return -1;
    }

    static boolean isDesktopDisplay(int d) {
        if (d < 0) return false;
        for (Session s : SESSIONS.values()) {
            if (s.active && "desktop".equals(s.mode) && s.displayId == d) return true;
        }
        return false;
    }

    static int widthForDisplay(int d) {
        if (d >= 0) {
            for (Session s : SESSIONS.values()) {
                if (s.active && s.displayId == d && s.curCapW > 0) return s.curCapW;
            }
        }
        return VirtualScreen.width();
    }

    static int heightForDisplay(int d) {
        if (d >= 0) {
            for (Session s : SESSIONS.values()) {
                if (s.active && s.displayId == d && s.curCapH > 0) return s.curCapH;
            }
        }
        return VirtualScreen.height();
    }

    static int dpiForDisplay(int d) {
        if (d >= 0) {
            for (Session s : SESSIONS.values()) {
                if (s.active && s.displayId == d && s.curCapDpi > 0) return s.curCapDpi;
            }
        }
        return VirtualScreen.dpi();
    }

    static void toggleShade(String sid) {
        Session s = (sid != null && !sid.isEmpty()) ? SESSIONS.get(sanitizeSid(sid)) : null;
        int d = (s != null && s.active && s.displayId >= 0) ? s.displayId : desktopDisplayId();
        if (d >= 0) DesktopSupport.openShadeAsync(d, true);
    }

    static int displayIdFor(String sid) {
        if (sid != null && !sid.isEmpty()) {
            Session s = SESSIONS.get(sid);
            return (s != null && s.active) ? s.displayId : -1;
        }
        Session def = SESSIONS.get(DEFAULT_SID);
        if (def != null && def.active && def.displayId >= 0) return def.displayId;
        for (Session s : SESSIONS.values()) {
            if (s.active && s.displayId >= 0 && !"mirror".equals(s.mode)) return s.displayId;
        }
        return VirtualScreen.id();
    }

    static String statusLine() {
        StringBuilder sb = new StringBuilder("offstage count=").append(SESSIONS.size());
        for (Session s : SESSIONS.values()) {
            sb.append(' ')
                    .append(s.sid).append(':')
                    .append(s.mode).append(':')
                    .append(s.displayId).append(':')
                    .append(s.curPkg != null ? s.curPkg : "none").append(':')
                    .append(s.activeSize);
        }
        return sb.toString();
    }

    static synchronized void start(String sid, String host, int port, int w, int h, int dpi, String pkg) {
        start(sid, host, port, w, h, dpi, pkg, null);
    }

    static synchronized void start(String sid, String host, int port, int w, int h, int dpi, String pkg, String notifKeyHex) {
        if (host == null || host.isEmpty() || port <= 0 || port > 65535) return;
        String id = sanitizeSid(sid);
        String mode = modeForPkg(pkg);
        if (!SESSIONS.containsKey(id) && SESSIONS.size() >= MAX_SESSIONS) {
            System.out.println("OFFSTAGE2 limit reached (" + MAX_SESSIONS + " concurrent sessions); ignoring " + id);
            return;
        }
        Session prev = SESSIONS.remove(id);
        if (prev != null) prev.stop();
        if ("app".equals(mode) && pkg != null) {
            for (java.util.Iterator<java.util.Map.Entry<String, Session>> it = SESSIONS.entrySet().iterator(); it.hasNext(); ) {
                java.util.Map.Entry<String, Session> e = it.next();
                Session other = e.getValue();
                if ("app".equals(other.mode) && pkg.equals(other.curPkg)) {
                    it.remove();
                    other.stop();
                }
            }
        }
        Session sess = new Session(id, mode);
        SESSIONS.put(id, sess);
        ShellCast.ensurePanelLoop();
        sess.start(host, port, w, h, dpi, "app".equals(mode) ? pkg : null, "app".equals(mode) ? notifKeyHex : null);
    }

    static String ownerOf(String sid) {
        Session s = SESSIONS.get(sanitizeSid(sid));
        if (s != null && s.active && s.targetHost != null && s.targetPort > 0) {
            return "owner " + s.targetHost + ":" + s.targetPort;
        }
        return "owner none";
    }

    static boolean isOwnedBy(String sid, String peerIp) {
        if (peerIp == null || peerIp.isEmpty() || "127.0.0.1".equals(peerIp) || "::1".equals(peerIp)) {
            return true;
        }
        Session s = (sid != null && !sid.isEmpty()) ? SESSIONS.get(sanitizeSid(sid)) : SESSIONS.get(DEFAULT_SID);
        return s != null && s.active && peerIp.equals(s.targetHost);
    }

    private static boolean ownsSession(Session s, String peerIp) {
        return peerIp == null || peerIp.isEmpty() || "127.0.0.1".equals(peerIp) || "::1".equals(peerIp)
                || peerIp.equals(s.targetHost);
    }

    static void resize(String sid, int w, int h, int dpi) {
        resizeIfOwner(sid, null, w, h, dpi);
    }

    static void resizeIfOwner(String sid, String peerIp, int w, int h, int dpi) {
        Session s = SESSIONS.get(sanitizeSid(sid));
        if (s != null && ownsSession(s, peerIp)) s.resize(w, h, dpi);
    }

    static void launchApp(String sid, String pkg) {
        launchAppIfOwner(sid, null, pkg);
    }

    /** Open one of the known pages of the phone's Settings on a Settings session's display (see Session.openPage). */
    static synchronized void openPageIfOwner(String sid, String peerIp, String page) {
        Session s = SESSIONS.get(sanitizeSid(sid));
        if (s == null || !ownsSession(s, peerIp)) return;
        s.openPage(page);
    }

    static synchronized void launchAppIfOwner(String sid, String peerIp, String pkg) {
        String id = sanitizeSid(sid);
        Session s = SESSIONS.get(id);
        if (s == null || !ownsSession(s, peerIp)) return;
        if (pkg != null) {
            for (java.util.Iterator<java.util.Map.Entry<String, Session>> it = SESSIONS.entrySet().iterator(); it.hasNext(); ) {
                java.util.Map.Entry<String, Session> e = it.next();
                Session other = e.getValue();
                if (other != s && "app".equals(other.mode) && pkg.equals(other.curPkg)) {
                    it.remove();
                    other.stop();
                }
            }
        }
        s.launchApp(pkg);
    }

    static void openNotif(String sid, String keyHex) {
        openNotifIfOwner(sid, null, keyHex);
    }

    static void openNotifIfOwner(String sid, String peerIp, String keyHex) {
        Session s = SESSIONS.get(sanitizeSid(sid));
        if (s != null && ownsSession(s, peerIp)) s.openNotif(keyHex);
    }

    static void toggleShadeIfOwner(String sid, String peerIp) {
        Session s = (sid != null && !sid.isEmpty()) ? SESSIONS.get(sanitizeSid(sid)) : null;
        if (s != null && !ownsSession(s, peerIp)) return;
        int d = (s != null && s.active && s.displayId >= 0) ? s.displayId : desktopDisplayId();
        if (d >= 0) DesktopSupport.openShadeAsync(d, true);
    }

    static void desktopActionIfOwner(String sid, String peerIp, String act) {
        Session s = (sid != null && !sid.isEmpty()) ? SESSIONS.get(sanitizeSid(sid)) : null;
        if (s != null && !ownsSession(s, peerIp)) return;
        int d = (s != null && s.active && s.displayId >= 0) ? s.displayId : desktopDisplayId();
        if (d < 0) return;
        if ("back".equals(act)) DesktopWindows.backOnDesktopAsync(d);
        else if ("home".equals(act)) DesktopWindows.homeOnDesktopAsync(d);
        else if ("recents".equals(act)) DesktopWindows.recentsOnDesktopAsync(d);
        else if ("apps".equals(act)) DesktopSupport.openAppsAsync(d, true);
    }

    static synchronized void stop(String sid) {
        stopIfOwner(sid, null);
    }

    static synchronized void stopIfOwner(String sid, String peerIp) {
        String id = sanitizeSid(sid);
        Session s = SESSIONS.get(id);
        if (s != null && ownsSession(s, peerIp)) {
            SESSIONS.remove(id, s);
            s.stop();
        }
    }

    // Legacy single-session overloads delegating to "default".
    static synchronized void start(String host, int port, int w, int h, int dpi, String pkg) {
        start(DEFAULT_SID, host, port, w, h, dpi, pkg);
    }

    static void resize(int w, int h, int dpi) {
        resize(DEFAULT_SID, w, h, dpi);
    }

    static void launchApp(String pkg) {
        launchApp(DEFAULT_SID, pkg);
    }

    static synchronized void stop() {
        stop(DEFAULT_SID);
    }

    private static final class Session {
        final String sid;
        final String mode;
        volatile boolean active;
        volatile int generation;
        volatile int displayId = -1;
        volatile float inputScale = 1f;
        private VirtualDisplay vd;
        private VirtualDisplay mirrorVd;
        volatile int curCapW, curCapH, curCapDpi;

        volatile String targetHost;
        volatile int targetPort;
        volatile int reqW = 1150, reqH = 820, reqDpi = 180;
        volatile long reqAt;
        volatile long lastLaunchMs;
        volatile String curPkg;
        volatile String pendingNotifHex;
        volatile String activeSize = "none";
        volatile boolean align16;
        volatile Socket activeSock;
        volatile Socket resizeSock;
        Thread worker;

        Session(String sid, String mode) {
            this.sid = sid;
            this.mode = mode;
        }

        synchronized void start(String host, int port, int w, int h, int dpi, String pkg, String notifKeyHex) {
            targetHost = host;
            targetPort = port;
            reqW = clamp(w, 200, 4096);
            reqH = clamp(h, 200, 4096);
            reqDpi = clamp(dpi, 80, 640);
            curPkg = (pkg != null && pkg.matches("[A-Za-z0-9._]{1,256}")) ? pkg : null;
            pendingNotifHex = (notifKeyHex != null && notifKeyHex.matches("[0-9a-fA-F]{2,2048}")) ? notifKeyHex : null;
            reqAt = System.currentTimeMillis();
            lastLaunchMs = reqAt;
            align16 = false;
            active = true;
            final int gen = ++generation;
            ShellCast.closeQuiet(activeSock);
            ShellCast.closeQuiet(resizeSock);
            resizeSock = null;
            worker = new Thread(new Runnable() {
                public void run() { streamLoop(gen); }
            }, "gb-offstage-" + sid);
            worker.setDaemon(true);
            worker.start();
            System.out.println("OFFSTAGE2 [" + sid + "] (" + mode + ") start -> " + host + ":" + port + " "
                    + reqW + "x" + reqH + "@" + reqDpi + (curPkg != null ? " pkg=" + curPkg : ""));
        }

        synchronized void resize(int w, int h, int dpi) {
            if ("mirror".equals(mode)) return;
            int nw = clamp(w, 200, 4096);
            int nh = clamp(h, 200, 4096);
            int nd = clamp(dpi, 80, 640);
            if (nw == reqW && nh == reqH && nd == reqDpi) return;
            reqW = nw;
            reqH = nh;
            reqDpi = nd;
            reqAt = System.currentTimeMillis();
        }

        void launchApp(final String pkg) {
            if (!"app".equals(mode) || pkg == null || !pkg.matches("[A-Za-z0-9._]{1,256}")) return;
            curPkg = pkg;
            reqAt = 0;
            lastLaunchMs = System.currentTimeMillis();
            Thread t = new Thread(new Runnable() {
                public void run() {
                    for (int i = 0; i < 40 && displayId < 0 && active; i++) ShellCast.sleepMs(100);
                    int d = displayId;
                    if (active && d >= 0) VirtualScreen.openOnDisplay(d, pkg);
                }
            }, "gb-offstage-launch-" + sid);
            t.setDaemon(true);
            t.start();
        }

        /**
         * "btpair": Settings' "Pair new device" page, which is what makes the phone findable while it is open. Only named
         * pages can be asked for, never an arbitrary intent. Waits for the display and for the app's own launch to land
         * first, or that launch would cover the page.
         */
        void openPage(final String page) {
            if (!"app".equals(mode) || !"btpair".equals(page) || !"com.android.settings".equals(curPkg)) return;
            Thread t = new Thread(new Runnable() {
                public void run() {
                    for (int i = 0; i < 60 && displayId < 0 && active; i++) ShellCast.sleepMs(100);
                    for (int i = 0; i < 40 && active && displayId >= 0
                            && !"com.android.settings".equals(Main.topPackageOnDisplay(displayId)); i++) ShellCast.sleepMs(150);
                    ShellCast.sleepMs(700);
                    int d = displayId;
                    if (!active || d < 0) return;
                    lastLaunchMs = System.currentTimeMillis();
                    VirtualScreen.openSettingsAction(d, "android.settings.BLUETOOTH_PAIRING_SETTINGS");
                }
            }, "gb-offstage-page-" + sid);
            t.setDaemon(true);
            t.start();
        }

        void openNotif(final String keyHex) {
            if (!"app".equals(mode) || keyHex == null || !keyHex.matches("[0-9a-fA-F]{2,2048}")) return;
            reqAt = 0;
            lastLaunchMs = System.currentTimeMillis();
            Thread t = new Thread(new Runnable() {
                public void run() {
                    for (int i = 0; i < 40 && displayId < 0 && active; i++) ShellCast.sleepMs(100);
                    int d = displayId;
                    if (active && d >= 0) VirtualScreen.openNotifOnDisplay(d, keyHex);
                }
            }, "gb-offstage-notif-" + sid);
            t.setDaemon(true);
            t.start();
        }

        private synchronized void stopIfGen(int gen) {
            if (generation == gen) {
                SESSIONS.remove(sid, this);
                stop();
            }
        }

        synchronized void stop() {
            boolean was = active;
            active = false;
            generation++;
            ShellCast.closeQuiet(activeSock);
            ShellCast.closeQuiet(resizeSock);
            activeSock = null;
            resizeSock = null;
            curPkg = null;
            pendingNotifHex = null;
            activeSize = "none";
            if (mirrorVd != null) {
                try { mirrorVd.release(); } catch (Throwable ignored) {}
                mirrorVd = null;
            }
            if (vd != null) {
                int oldId = displayId;
                if (oldId >= 0) Main.cancelFingersOnDisplay(oldId);
                try { vd.release(); } catch (Throwable ignored) {}
                vd = null;
                displayId = -1;
                curCapW = curCapH = curCapDpi = 0;
                if (oldId >= 0) System.out.println("VSCREEN [" + sid + "] display " + oldId + " released");
            }
            if (was) System.out.println("OFFSTAGE2 [" + sid + "] stopped");
            if (!OffstageStream.isActive()) ShellCast.onOffstageEmpty();
        }

        private synchronized boolean attachDisplay(Surface surface, int w, int h, int dpi, boolean decorated) throws Exception {
            if (!active) return false;
            if (vd == null) {
                vd = VirtualScreen.createStandalone("offstage-" + sid, surface, w, h, dpi, decorated);
                displayId = vd.getDisplay().getDisplayId();
                curCapW = w; curCapH = h; curCapDpi = dpi;
                System.out.println("VSCREEN [" + sid + "] display " + displayId
                        + " created " + w + "x" + h + "@" + dpi + "dpi" + (decorated ? " (desktop)" : ""));
            } else {
                // Set new surface BEFORE resize so Android keeps drawing after encoder rebuild.
                vd.setSurface(surface);
                boolean dpiChanged = (dpi != curCapDpi);
                if (w != curCapW || h != curCapH || dpi != curCapDpi) {
                    vd.resize(w, h, dpi);
                    curCapW = w; curCapH = h; curCapDpi = dpi;
                    System.out.println("VSCREEN [" + sid + "] display " + displayId
                            + " resized to " + w + "x" + h + "@" + dpi + "dpi");
                    if ("app".equals(mode) && dpiChanged && curPkg != null && ShellCast.isPhoneSizePackage(curPkg)) {
                        launchApp(curPkg);
                    }
                }
            }
            return true;
        }

        private synchronized void detachDisplay() {
            if (mirrorVd != null) {
                try { mirrorVd.release(); } catch (Throwable ignored) {}
                mirrorVd = null;
            }
            if (vd != null) {
                try { vd.setSurface(null); } catch (Throwable ignored) {}
            }
        }

        private int[] captureDims() {
            if ("desktop".equals(mode)) {
                int[] hd = ShellCast.desktopDensityDims(reqW, reqH, reqDpi, align16);
                if (hd != null) return hd;
            } else if ("app".equals(mode)) {
                int[] hd = ShellCast.phoneDensityDims(reqW, reqH, reqDpi, align16);
                if (hd != null) return hd;
            }
            float s = ShellCast.computeOffstageScale(reqW, reqH, reqDpi, 1f);
            int w = Math.round(reqW * s);
            int h = Math.round(reqH * s);
            w = align16 ? (w & ~15) : (w & ~1);
            h = align16 ? (h & ~15) : (h & ~1);
            int dpi = Math.max(120, Math.min(640, Math.round(reqDpi * s)));
            return new int[]{Math.max(160, w), Math.max(160, h), dpi};
        }

        private MediaCodec configureEncoder(int w, int h) throws IOException {
            MediaCodec codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
            try {
                codec.configure(ShellCast.buildVideoFormat(w, h, true),
                        null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                return codec;
            } catch (Exception hpErr) {
                if (!align16 && (w % 16 != 0 || h % 16 != 0)) {
                    align16 = true;
                    System.out.println("OFFSTAGE2 [" + sid + "] encoder refused " + w + "x" + h + "; retrying 16-px sizes");
                    try { codec.release(); } catch (Throwable ignored) {}
                    throw new IOException("align16 retry");
                }
                System.out.println("OFFSTAGE2 [" + sid + "] High profile rejected (" + hpErr.getMessage() + "), retrying default");
                try { codec.release(); } catch (Throwable ignored) {}
                codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
                codec.configure(ShellCast.buildVideoFormat(w, h, false),
                        null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                return codec;
            }
        }

        private void streamLoop(int gen) {
            boolean launchedInitial = false;
            long lastFgCheckMs = 0;
            if ("mirror".equals(mode) && !PanelPower.isInteractive()) {
                Main.wakePhone("native mirror opened");
            }
            while (active && generation == gen) {
                Socket s = null;
                MediaCodec codec = null;
                Surface inputSurface = null;
                boolean keepSocket = false;
                boolean peerClosed = false;
                try {
                    Socket kept = resizeSock;
                    resizeSock = null;
                    if (kept != null && !kept.isClosed()) {
                        s = kept;
                    } else {
                        s = LinkTls.connect(targetHost, targetPort, 3000);
                    }
                    activeSock = s;
                    OutputStream out = s.getOutputStream();

                    final boolean isMirror = "mirror".equals(mode);
                    final boolean isDesktop = "desktop".equals(mode);
                    final int capW, capH, dpi;
                    if (isMirror) {
                        int[] sz = ShellCast.computeCaptureSize();
                        capW = sz[0];
                        capH = sz[1];
                        dpi = 0;
                        int[] ph = VirtualScreen.phoneSize();
                        inputScale = ph[0] / (float) capW;
                    } else {
                        int[] dims = captureDims();
                        capW = dims[0];
                        capH = dims[1];
                        dpi = dims[2];
                        inputScale = 1f;
                    }
                    activeSize = capW + "x" + capH;

                    codec = configureEncoder(capW, capH);
                    inputSurface = codec.createInputSurface();
                    codec.start();

                    final boolean prompt = isMirror && LockPrompt.wanted();
                    if (isMirror) {
                        if (prompt) {
                            LockPrompt.draw(inputSurface, capW, capH);
                        } else {
                            synchronized (this) {
                                if (!active) break;
                                mirrorVd = ShellCast.createShellVirtualDisplay(capW, capH, inputSurface);
                            }
                        }
                    } else {
                        if (!attachDisplay(inputSurface, capW, capH, dpi, isDesktop)) break;
                        if (!launchedInitial) {
                            launchedInitial = true;
                            String nhex = pendingNotifHex;
                            pendingNotifHex = null;
                            String pkg = curPkg;
                            if ("app".equals(mode) && nhex != null) openNotif(nhex);
                            else if ("app".equals(mode) && pkg != null) launchApp(pkg);
                        }
                    }
                    System.out.println("OFFSTAGE2 [" + sid + "] up " + capW + "x" + capH + (dpi > 0 ? "@" + dpi : "")
                            + " -> " + targetHost + ":" + targetPort
                            + (isMirror ? (prompt ? " (mirror lock prompt)" : " (mirror display 0)") : " (display " + displayId + ")"));

                    MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                    byte[] csd = null;
                    byte[] frameBuf = new byte[256 * 1024];
                    int noteSeq = 0;
                    long lastCheckMs = System.currentTimeMillis();

                    while (active && generation == gen && !s.isClosed()) {
                        int idx;
                        try {
                            idx = codec.dequeueOutputBuffer(info, 50_000);
                        } catch (IllegalStateException e) {
                            break;
                        }
                        long nowMs = System.currentTimeMillis();
                        if (nowMs - lastCheckMs >= 100) {
                            lastCheckMs = nowMs;
                            if (isMirror) {
                                if (LockPrompt.wanted() != prompt) {
                                    System.out.println("OFFSTAGE2 [" + sid + "] " + (prompt
                                            ? "PIN pad gone: back to mirroring" : "PIN pad up: switching to lock prompt"));
                                    keepSocket = true;
                                    break;
                                }
                                if (prompt) {
                                    LockPrompt.draw(inputSurface, capW, capH);
                                    LockPrompt.keepAwake(true);
                                }
                            } else {
                                int[] want = captureDims();
                                if ((want[0] != capW || want[1] != capH || want[2] != dpi) && nowMs - reqAt >= 250) {
                                    System.out.println("OFFSTAGE2 [" + sid + "] resize -> " + want[0] + "x" + want[1] + "@" + want[2]);
                                    keepSocket = true;
                                    break;
                                }
                                if ("app".equals(mode) && displayId >= 0 && nowMs - lastFgCheckMs >= 500) {
                                    lastFgCheckMs = nowMs;
                                    if (nowMs - lastLaunchMs >= 2500 && nowMs >= takeoverSuppressUntil
                                            && PanelPower.isInteractive()) {
                                        String pkg = curPkg;
                                        if (pkg != null && Main.topPackageOnDisplay(displayId) == null
                                                && pkg.equals(Main.topPackageOnDisplay(0))) {
                                            System.out.println("OFFSTAGE2 [" + sid + "] " + pkg + " opened on phone screen; stopping session");
                                            keepSocket = false;
                                            peerClosed = true;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            csd = ShellCast.codecConfig(codec.getOutputFormat());
                        } else if (idx >= 0) {
                            boolean isConfig = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                            try {
                                if (!isConfig && info.size > 0) {
                                    ByteBuffer buf = codec.getOutputBuffer(idx);
                                    if (buf != null) {
                                        buf.position(info.offset);
                                        buf.limit(info.offset + info.size);
                                        if (frameBuf.length < info.size + NOTE_MAX) {
                                            frameBuf = new byte[info.size + (info.size >> 2) + NOTE_MAX];
                                        }
                                        buf.get(frameBuf, 0, info.size);
                                        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                                        long sendUs = System.nanoTime() / 1000;
                                        if (key && csd != null) out.write(csd);
                                        if (ShellCast.isAnnexB(frameBuf)) {
                                            // the frame and its timing note in one write
                                            int n = timingNote(frameBuf, info.size, ++noteSeq,
                                                    info.presentationTimeUs, sendUs, info.size, key);
                                            out.write(frameBuf, 0, n);
                                        } else {
                                            out.write(ShellCast.avccToAnnexB(Arrays.copyOf(frameBuf, info.size)));
                                            byte[] note = new byte[NOTE_MAX];
                                            out.write(note, 0, timingNote(note, 0, ++noteSeq,
                                                    info.presentationTimeUs, sendUs, info.size, key));
                                        }
                                        out.flush();
                                    }
                                }
                            } catch (IOException io) {
                                peerClosed = true;
                                break;
                            } finally {
                                codec.releaseOutputBuffer(idx, false);
                            }
                        }
                    }
                } catch (IOException io) {
                    if (!"align16 retry".equals(io.getMessage())) {
                        if (active && generation == gen) {
                            System.out.println("OFFSTAGE2 [" + sid + "] ended: " + io.getMessage());
                        }
                        peerClosed = true;
                    }
                } catch (Throwable t) {
                    if (active && generation == gen) {
                        System.out.println("OFFSTAGE2 [" + sid + "] err: " + t.getMessage());
                    }
                } finally {
                    activeSock = null;
                    detachDisplay();
                    if (codec != null) {
                        try { codec.stop(); } catch (Throwable ignored) {}
                        try { codec.release(); } catch (Throwable ignored) {}
                    }
                    if (inputSurface != null) {
                        try { inputSurface.release(); } catch (Throwable ignored) {}
                    }
                    if (keepSocket && !peerClosed && s != null && !s.isClosed()) {
                        resizeSock = s;
                    } else {
                        ShellCast.closeQuiet(s);
                    }
                }
                if (peerClosed) {
                    stopIfGen(gen);
                    break;
                }
                if (!keepSocket) ShellCast.sleepMs(100);
            }
        }
    }

    // Timing note sent right after every frame: an access unit delimiter, then an H.264 SEI "user data
    // unregistered" NAL that decoders skip.
    //  - The delimiter ends the frame for the PC's parser. A byte stream has no frame lengths, so without it the
    //    parser holds each frame until the next one starts: up to 33 ms at 30 fps, and up to 100 ms on a still
    //    screen, where frames only repeat every 100 ms. (The SEI alone does not do it: the parser cannot see where
    //    the SEI ends until the next start code arrives, but the delimiter's end is the SEI's start code.)
    //  - It carries "<seq> <capture us> <send us> <bytes> <key>" on the phone's monotonic clock (System.nanoTime,
    //    which the "clock" command reports), so the viewer can time each frame's trip.
    // All ASCII after a 16-byte ASCII id: no zero bytes, so no emulation-prevention escaping is needed.
    static final int NOTE_MAX = 128;
    private static final byte[] NOTE_ID = "GBOS-FRAME-TIME1".getBytes(java.nio.charset.StandardCharsets.US_ASCII);

    static int timingNote(byte[] dst, int off, int seq, long captureUs, long sendUs, int bytes, boolean key) {
        byte[] text = (seq + " " + captureUs + " " + sendUs + " " + bytes + " " + (key ? 1 : 0))
                .getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        int i = off;
        dst[i++] = 0; dst[i++] = 0; dst[i++] = 0; dst[i++] = 1;
        dst[i++] = 0x09;                                // NAL: access unit delimiter
        dst[i++] = (byte) 0xF0;                         // primary_pic_type 7 (any), rbsp trailing bits
        dst[i++] = 0; dst[i++] = 0; dst[i++] = 0; dst[i++] = 1;
        dst[i++] = 0x06;                                // NAL: SEI
        dst[i++] = 0x05;                                // payload: user data unregistered
        dst[i++] = (byte) (NOTE_ID.length + text.length);
        System.arraycopy(NOTE_ID, 0, dst, i, NOTE_ID.length);
        i += NOTE_ID.length;
        System.arraycopy(text, 0, dst, i, text.length);
        i += text.length;
        dst[i++] = (byte) 0x80;                         // rbsp trailing bits
        return i;
    }
}
