package com.gbos.touch;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.MotionEvent.PointerCoords;
import android.view.MotionEvent.PointerProperties;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Map;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.ArrayList;
import java.util.List;

/**
 * Persistent touch & key injector for the GBOS cast: started once as the adb-shell user
 * (app_process, no root, the same trick scrcpy uses) and kept running, so a finger dragged or a key
 * pressed on GBOS applies in REAL TIME on the phone.
 *
 * The network reaches this only over TLS: PhoneFiles' port takes "<token> control" and hands the connection here
 * (serveControl). The plaintext port below answers loopback only (adb forward, and the GBOS Cast app: "laptop", and
 * "local" for its tiles);
 * keystrokes and the token used to cross the network on it in clear.
 *
 * Wire format, one line per event, "<token> <verb> [args]":
 *   D <id> <x> <y>                    finger id goes down
 *   M <id> <x> <y>                    finger id moves
 *   U <id> <x> <y>                    finger id goes up
 *   C                                 cancel every finger
 *   K <action> <keyCode> <meta> [rep] inject KeyEvent (action 0=DOWN, 1=UP)
 *   KC                                release every held key (focus lost / disconnect)
 *   ping                              answers "pong v2 key" (capability & RTT probe)
 *   clock                             answers "clock <us>": the phone's monotonic clock, so a PC can line its own
 *                                     clock up with the timing notes in the Offstage video stream
 *   gesture <verb> [args]             passed to the gesture agent (loopback only); answers "gesture ok|fail"
 * Coordinates are phone pixels. Network peers must be on the same subnet as one of the phone's own addresses
 * (checked by PhoneFiles before TLS); the token is the credential. The explicit allowedIp argument, if given, is
 * only the laptop's address for ShellCast.
 *
 * Safety: if the laptop vanishes or goes quiet with a finger or key down, it is released — a stuck
 * finger or stuck modifier key on a phone is much worse than a dropped gesture/keystroke.
 *
 *   CLASSPATH=gb-touch.jar app_process /system/bin com.gbos.touch.Main <port> <token> [allowedIp]
 */
public class Main {
    /** The shared secret with the laptop; also keys discovery replies (ShellCast.discoverHost). */
    static volatile String TOKEN;
    private static Object inputManager;
    private static Method inject;

    private static final int MAX_FINGERS = 10;
    private static final long STUCK_MS = 4000;
    private static final long STUCK_KEY_MS = 10000;

    // Active fingers, in the order they went down (that order IS the MotionEvent pointer index).
    private static final List<float[]> fingers = new ArrayList<float[]>();   // {id, x, y}
    private static long downTime;
    private static long lastInjectTime;
    private static volatile long lastEventAt;

    // Held physical keys mapped keyCode -> {downTimeMs, metaState}.
    private static final Map<Integer, long[]> heldKeys = new HashMap<Integer, long[]>();
    private static volatile long lastKeyAt;

    private static long injected;

    public static void main(String[] args) throws Exception {
        PanelPower.recoverAfterKill();
        TabletMode.recoverAfterKill();
        MirrorPortrait.recoverAfterKill();
        // A panel left dark by ShellCast privacy must not outlive us (SIGTERM; a kill -9 cannot be caught, and then
        // the power button brings the panel back).
        Runtime.getRuntime().addShutdownHook(new Thread(new Runnable() {
            public void run() {
                ShellCast.restorePanel("touch injector exiting");
                TabletMode.shutdownRestore();    // restore phone's own screen size without blocking exit
                MirrorPortrait.shutdownRestore();
                OffstageStream.stop();
            }
        }));
        if (args.length < 2) { System.out.println("usage: Main <port> <token> [allowedIp]"); System.exit(1); }
        int port = Integer.parseInt(args[0]);
        String token = args[1];
        TOKEN = token;
        String allowed = args.length > 2 ? args[2] : null;

        if (!setup()) { System.out.println("TOUCH_FAIL no injection entry point"); System.exit(3); }
        if (allowed != null && !allowed.isEmpty()) {
            ShellCast.start(allowed);
        }

        ServerSocket srv;
        try {
            srv = new ServerSocket(port);
        } catch (Exception e) {
            System.out.println("TOUCH_FAIL bind " + port + ": " + e);
            System.exit(2);
            return;
        }
        // The TLS port: the laptop's only way in (control, and the phone's storage for its Files). Started before
        // TOUCH_READY so the laptop can connect as soon as it reads that.
        if (!PhoneFiles.start(PhoneFiles.PORT, token))
            System.out.println("WARN: no TLS port, so the laptop cannot control this phone (re-arm pushes the keystore)");
        System.out.println("TOUCH_READY port=" + port + " uid=" + android.os.Process.myUid());
        ShellCast.startPeerFinder();        // every paired PC on this network gets to know where the phone is
        // Widgets on the Offstage Desktop: GBOS Cast hosts the phone's widgets, which needs the widget bind
        // permission; the shell may grant it (an app alone would have to ask for each widget). Idempotent. Through the
        // widget service itself: this build has no "cmd appwidget" (MEASURED 2026-12-09: "No shell command").
        new Thread(() -> {
            try {
                Object b = Class.forName("android.os.ServiceManager").getMethod("getService", String.class)
                        .invoke(null, "appwidget");
                Object svc = Class.forName("com.android.internal.appwidget.IAppWidgetService$Stub")
                        .getMethod("asInterface", android.os.IBinder.class).invoke(null, b);
                svc.getClass().getMethod("setBindAppWidgetPermission", String.class, int.class, boolean.class)
                        .invoke(svc, "com.gbos.cast", 0, true);
                System.out.println("WIDGETS bind permission for GBOS Cast: granted");
            } catch (Throwable t) {
                System.out.println("WIDGETS bind permission: " + t);
            }
        }, "gb-widget-grant").start();

        Thread guard = new Thread(new Runnable() {
            public void run() {
                while (true) {
                    try { Thread.sleep(500); } catch (InterruptedException e) { return; }
                    synchronized (fingers) {
                        if (!fingers.isEmpty() && SystemClock.uptimeMillis() - lastEventAt > STUCK_MS) {
                            System.out.println("stuck finger: no events for " + STUCK_MS + " ms — cancelling");
                            cancelAll();
                        }
                    }
                    synchronized (heldKeys) {
                        if (!heldKeys.isEmpty() && SystemClock.uptimeMillis() - lastKeyAt > STUCK_KEY_MS) {
                            System.out.println("stuck key: no events for " + STUCK_KEY_MS + " ms — cancelling");
                            cancelAllKeys();
                        }
                    }
                }
            }
        }, "gb-touch-guard");
        guard.setDaemon(true);
        guard.start();

        while (true) {
            final Socket s = srv.accept();
            if (!s.getInetAddress().isLoopbackAddress()) {
                System.out.println("refused plaintext from " + s.getInetAddress().getHostAddress());
                s.close();
                continue;
            }
            // No "client <peer>" / "client gone" lines: every status poll from the laptop is a connection, and those two
            // lines were most of a log that grew to 14k+ lines a day (MEASURED 2026-11-30). Errors are still logged.
            // One client at a time is the contract; a new one replaces the old.
            new Thread(new Runnable() {
                public void run() {
                    try { serve(s, s.getInputStream(), token); } catch (java.io.IOException e) { System.out.println("client: " + e); }
                }
            }, "gb-touch-client").start();
        }
    }

    private static int agentPort() {
        try (BufferedReader r = new BufferedReader(new java.io.FileReader("/data/local/tmp/gb-agent-input.port"))) {
            String l = r.readLine();
            if (l != null && l.trim().matches("[0-9]{2,5}")) return Integer.parseInt(l.trim());
        } catch (Throwable ignored) {}
        return -1;
    }

    /** One line to the gesture agent (phone_agent.sh), which listens on loopback only. */
    private static boolean toAgent(String line) {
        int port = agentPort();
        if (port <= 0) return false;
        try (Socket a = new Socket()) {
            a.connect(new java.net.InetSocketAddress("127.0.0.1", port), 1000);
            a.getOutputStream().write((line + "\n").getBytes("UTF-8"));
            a.getOutputStream().flush();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** True when peer shares a subnet with any address this phone currently has (re-read per connection). */
    static boolean onLocalSubnet(InetAddress peer) {
        byte[] p = peer.getAddress();
        try {
            for (Enumeration<NetworkInterface> e = NetworkInterface.getNetworkInterfaces(); e.hasMoreElements();) {
                NetworkInterface ni = e.nextElement();
                if (ni.isLoopback() || !ni.isUp()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    byte[] a = ia.getAddress().getAddress();
                    int bits = ia.getNetworkPrefixLength();
                    if (a.length != p.length || bits <= 0) continue;
                    boolean same = true;
                    for (int i = 0; i < bits && same; i++) {
                        int m = 0x80 >> (i & 7);
                        if ((a[i >> 3] & m) != (p[i >> 3] & m)) same = false;
                    }
                    if (same) return true;
                }
            }
        } catch (Throwable t) { System.out.println("subnet check failed: " + t); }
        return false;
    }

    private static boolean setup() {
        String[][] candidates = {
            {"android.hardware.input.InputManagerGlobal"},   // Android 14+
            {"android.hardware.input.InputManager"},         // older
        };
        for (String[] c : candidates) {
            try {
                Class<?> k = Class.forName(c[0]);
                Object inst = k.getMethod("getInstance").invoke(null);
                Method m = k.getMethod("injectInputEvent", InputEvent.class, int.class);
                inputManager = inst; inject = m;
                System.out.println("injecting via " + c[0]);
                return true;
            } catch (Throwable t) {
                System.out.println("no " + c[0] + ": " + t);
            }
        }
        return false;
    }

    // 0/null = legacy auto, 1 = Display 0 mirror, 2 = Offstage VirtualScreen (raw stream coords).
    private static final ThreadLocal<Integer> CONN_TARGET = new ThreadLocal<Integer>();
    private static final ThreadLocal<String> CONN_OFFSTAGE_SID = new ThreadLocal<String>();
    private static final ThreadLocal<String> CONN_PEER_IP = new ThreadLocal<String>();
    private static int activeFingerDisplay = -1;

    static void cancelFingersOnDisplay(int displayId) {
        if (displayId < 0) return;
        synchronized (fingers) {
            if (!fingers.isEmpty() && activeFingerDisplay == displayId) cancelAll();
        }
    }

    private static boolean offstageInputAllowed() {
        Integer t = CONN_TARGET.get();
        if (t != null && t == 2) {
            return OffstageStream.isOwnedBy(CONN_OFFSTAGE_SID.get(), CONN_PEER_IP.get());
        }
        return true;
    }

    private static int resolvedDisplayId() {
        Integer t = CONN_TARGET.get();
        if (t != null) {
            if (t == 1) return -1;
            if (t == 2) {
                String sid = CONN_OFFSTAGE_SID.get();
                if (OffstageStream.isMirrorSid(sid)) return -1;
                return OffstageStream.displayIdFor(sid);
            }
        }
        return ShellCast.inputDisplayId();
    }

    /** Touch coordinates arrive in phone-screen pixels for mirror, or stream pixels for Offstage2 / VirtualScreen. */
    private static float resolvedScale() {
        Integer t = CONN_TARGET.get();
        if (t != null) {
            if (t == 1) return 1f;
            if (t == 2) return OffstageStream.inputScaleFor(CONN_OFFSTAGE_SID.get());
        }
        return vscreenScale();
    }

    /** The control protocol on one connection: a loopback socket, or a TLS one handed over by PhoneFiles (with the
     * stream it has been reading from). */
    /**
     * Cast controls for the GBOS Cast app on this phone, so its tiles work with the laptop asleep or out of reach. We
     * send "nonce <hex>"; the app answers "<command> <HMAC-SHA256(link secret, "gbos-local-v1|nonce|command")>". The
     * secret came to the app with its pairing and never crosses this socket, so neither another app asking here nor one
     * squatting the port while the helper is down gets anything it can use.
     */
    private static void serveApp(BufferedReader in, OutputStream out, String token) throws Exception {
        byte[] nb = new byte[16];
        new java.security.SecureRandom().nextBytes(nb);
        String nonce = LinkTls.hex(nb);
        out.write(("nonce " + nonce + "\n").getBytes("US-ASCII"));
        out.flush();
        String line = in.readLine();
        int cut = line == null ? -1 : line.trim().lastIndexOf(' ');
        if (cut < 0) return;
        String cmd = line.trim().substring(0, cut);
        String want = LinkTls.hmacHex(LinkTls.secret(), "gbos-local-v1|" + nonce + "|" + cmd);
        if (!java.security.MessageDigest.isEqual(want.getBytes("US-ASCII"),
                line.trim().substring(cut + 1).getBytes("US-ASCII"))) {
            out.write("denied\n".getBytes("US-ASCII"));
            out.flush();
            return;
        }
        if ("cast start".equals(cmd)) {
            String host = ShellCast.trustedLaptop();
            if (host == null) {
                out.write("cast nolaptop\n".getBytes("US-ASCII"));
                out.flush();
                return;
            }
            ShellCast.start(host);
        } else if ("cast stop".equals(cmd)) {
            ShellCast.stop();
        } else if ("cast privacy on".equals(cmd) || "cast privacy off".equals(cmd)) {
            ShellCast.setPrivacy(cmd.endsWith(" on"));
        } else if ("cast audio laptop".equals(cmd) || "cast audio phone".equals(cmd)) {
            ShellCast.setCastAudio(cmd.endsWith(" laptop"));
        } else if (cmd.startsWith("desktop ")) {
            String[] dp = cmd.split("\\s+");
            int d = dp.length >= 3 ? parseIntSafe(dp[2], -1) : -1;
            int tid = dp.length >= 4 ? parseIntSafe(dp[3], -1) : -1;
            if (d < 0) d = OffstageStream.desktopDisplayId();
            if (d < 0 && ShellCast.isDesktopMode()) d = VirtualScreen.id();
            if ("tasks".equals(dp.length >= 2 ? dp[1] : "")) {
                out.write(("desktop tasks " + DesktopWindows.tasksJson(d) + "\n").getBytes("UTF-8"));
                out.flush();
                return;
            }
            if (dp.length >= 2) {
                String op = dp[1];
                if ("focus".equals(op) && tid >= 0) DesktopWindows.focusTask(d, tid);
                else if ("toggle".equals(op) && tid >= 0) DesktopWindows.toggleTask(d, tid);
                else if ("minimize".equals(op) && tid >= 0) DesktopWindows.minimizeTask(d, tid);
                else if ("close".equals(op) && tid >= 0) DesktopWindows.closeTask(d, tid);
                else if ("closeall".equals(op)) DesktopWindows.closeAllTasks(d);
                else if ("home".equals(op)) DesktopWindows.homeOnDesktopAsync(d);
                else if ("back".equals(op)) DesktopWindows.backOnDesktopAsync(d);
                else if ("recents".equals(op)) DesktopSupport.openRecentsAsync(d, true);
                else if ("apps".equals(op)) DesktopSupport.openAppsAsync(d, true);
                else if ("shade".equals(op)) DesktopSupport.openShadeAsync(d, true);
                else {
                    out.write("denied\n".getBytes("US-ASCII"));
                    out.flush();
                    return;
                }
                out.write("desktop ok\n".getBytes("US-ASCII"));
                out.flush();
                return;
            }
            out.write("denied\n".getBytes("US-ASCII"));
            out.flush();
            return;
        } else if ("d0top".equals(cmd)) {
            OffstageStream.suppressTakeover();
            out.write((display0TopLine() + "\n").getBytes("UTF-8"));
            out.flush();
            return;
        } else if (!"cast status".equals(cmd)) {
            out.write("denied\n".getBytes("US-ASCII"));
            out.flush();
            return;
        }
        out.write((ShellCast.statusLine() + "\n").getBytes("US-ASCII"));
        out.flush();
    }

    static void serve(Socket s, java.io.InputStream raw, String token) {
        CONN_PEER_IP.set(s.getInetAddress().getHostAddress());
        boolean usedTouch = false;
        boolean usedKeys = false;
        try {
            s.setTcpNoDelay(true);
            BufferedReader in = new BufferedReader(new InputStreamReader(raw));
            OutputStream out = s.getOutputStream();
            String line;
            while ((line = in.readLine()) != null) {
                if ("laptop".equals(line.trim()) && s.getInetAddress().isLoopbackAddress()) {
                    // The GBOS Cast app on this phone asks where the laptop is. No token: the answer is not secret,
                    // and only this phone can ask. What it gets is an address the helper trusts (one the laptop
                    // reached it from with the token, or a discovery reply signed with it), not whatever answered an
                    // open probe on this network.
                    String ip = ShellCast.trustedLaptop();
                    out.write(("laptop " + (ip != null ? ip : "none") + "\n").getBytes("US-ASCII"));
                    out.flush();
                    continue;
                }
                if ("laptops".equals(line.trim()) && s.getInetAddress().isLoopbackAddress()) {
                    java.util.List<String> ips = ShellCast.activeLaptops();
                    String rep = ips.isEmpty() ? "laptops none\n" : "laptops " + String.join(" ", ips) + "\n";
                    out.write(rep.getBytes("US-ASCII"));
                    out.flush();
                    continue;
                }
                if ("local".equals(line.trim()) && s.getInetAddress().isLoopbackAddress()) {
                    serveApp(in, out, token);
                    return;
                }
                String[] p = line.trim().split("\\s+");
                if (p.length < 2 || !token.equals(p[0])) continue;
                ShellCast.updateHost(s.getInetAddress().getHostAddress(), false);
                String v = p[1];
                try {
                    if (v.equals("ping")) { out.write("pong v63 key fg close scroll cast rediscover privacy keyframe vwatch lockprompt vscreen osize agentport waitok phonesize pocket battery dnd ring unlock desktop tablet desktopshade desktophome audioroute mirrorportrait offstage2 offstageaudio offstagemulti offstagemodes offstagephonesize offstagephonedpi offstageallphonedpi files tlsunlock authdiscover applaptop tlscontrol applocal multipc appspull multipcnotifs offstagenotif offstagetakeover offstagephonetakeover netmove peerfind offstagemovetask desktopwindows widgetbind desktop300 desktopnav rightclick latency frameend desktopbare btdevices btnearby btcaseclosed dwidgetmove offstagepage\n".getBytes()); out.flush(); }
                    else if (v.equals("target") && p.length >= 3) {
                        if ("mirror".equals(p[2])) {
                            CONN_TARGET.set(1);
                            CONN_OFFSTAGE_SID.remove();
                        } else if ("offstage".equals(p[2])) {
                            CONN_TARGET.set(2);
                            if (p.length >= 4) CONN_OFFSTAGE_SID.set(p[3]);
                            else CONN_OFFSTAGE_SID.remove();
                        } else {
                            CONN_TARGET.set(0);
                            CONN_OFFSTAGE_SID.remove();
                        }
                        out.write("ok\n".getBytes()); out.flush();
                    }
                    else if (v.equals("gesture") && p.length >= 3) {
                        StringBuilder g = new StringBuilder(p[0]);
                        for (int i = 2; i < p.length; i++) g.append(' ').append(p[i]);
                        out.write((toAgent(g.toString()) ? "gesture ok\n" : "gesture fail\n").getBytes("US-ASCII"));
                        out.flush();
                    }
                    else if (v.equals("agentport")) {
                        // The gesture agent's current port (it falls back to 8100+ when 8099 is still in TIME_WAIT
                        // after a restart); the laptop relay asks when its connection to the agent is refused.
                        // "none" unless something is really listening: the laptop reads this as "the agent is alive".
                        int ap = agentPort();
                        out.write(("agentport " + (ap > 0 && toAgent(p[0] + " ping") ? String.valueOf(ap) : "none") + "\n")
                                .getBytes("US-ASCII"));
                        out.flush();
                    }
                    else if (v.equals("battery")) { out.write((PhoneExtras.battery() + "\n").getBytes()); out.flush(); }
                    else if (v.equals("btdevices")) { out.write((PhoneDevices.list() + "\n").getBytes()); out.flush(); }
                    else if (v.equals("clock")) { out.write(("clock " + System.nanoTime() / 1000 + "\n").getBytes()); out.flush(); }
                    else if (v.equals("dnd")) { out.write((PhoneExtras.dnd(p.length >= 3 ? p[2] : "status") + "\n").getBytes()); out.flush(); }
                    else if (v.equals("unlock")) { out.write("unlock failed use-tls\n".getBytes()); out.flush(); }   // the PIN goes only over PhoneFiles' TLS port
                    else if (v.equals("ring")) { out.write((PhoneExtras.ring(p.length >= 3 ? p[2] : "on") + "\n").getBytes()); out.flush(); }
                    else if (v.equals("fg")) { out.write(("fg " + queryForegroundPackage() + "\n").getBytes()); out.flush(); }
                    else if (v.equals("cast")) {
                        String sub = p.length >= 3 ? p[2] : "status";
                        if ("discover".equals(sub)) {
                            // Diagnostic: run one (signed) discovery and report it; nothing changes.
                            String found = ShellCast.discoverHost();
                            out.write(("discover " + (found != null ? found : "none") + "\n").getBytes());
                            out.flush();
                            continue;
                        }
                        if ("start".equals(sub)) {
                            ShellCast.start(p.length >= 4 ? p[3] : s.getInetAddress().getHostAddress());
                        } else if ("stop".equals(sub)) {
                            ShellCast.stop();
                        } else if ("pocket".equals(sub) && p.length >= 4) {
                            ShellCast.setPocket(p[3]);
                        } else if ("privacy".equals(sub) && p.length >= 4) {
                            ShellCast.setPrivacy("on".equals(p[3]));
                        } else if ("zoom".equals(sub) && p.length >= 4) {
                            try { ShellCast.setZoom(Float.parseFloat(p[3])); } catch (NumberFormatException ignored) {}
                        } else if ("size".equals(sub) && p.length >= 6) {
                            ShellCast.setOffstageSize(Integer.parseInt(p[3]), Integer.parseInt(p[4]), Integer.parseInt(p[5]));
                        } else if ("vscreen".equals(sub) && p.length >= 4) {
                            ShellCast.setVscreen("on".equals(p[3]));
                        } else if ("audio".equals(sub) && p.length >= 4) {
                            boolean toLaptop = "on".equals(p[3]) || "laptop".equals(p[3]);
                            if (toLaptop) ShellCast.updateHost(s.getInetAddress().getHostAddress(), true);
                            ShellCast.setCastAudio(toLaptop);
                        } else if ("offstage".equals(sub) && p.length >= 4) {
                            String act = p[3];
                            if ("start".equals(act) && p.length >= 9) {
                                ShellCast.updateHost(s.getInetAddress().getHostAddress(), true);   // its window: its PC
                                String host = p[4];
                                int pt = Integer.parseInt(p[5]);
                                int w = Integer.parseInt(p[6]);
                                int h = Integer.parseInt(p[7]);
                                int dpi = Integer.parseInt(p[8]);
                                String pkg = p.length >= 10 ? p[9] : null;
                                OffstageStream.start(host, pt, w, h, dpi, pkg);
                            } else if ("resize".equals(act) && p.length >= 7) {
                                OffstageStream.resize(Integer.parseInt(p[4]), Integer.parseInt(p[5]), Integer.parseInt(p[6]));
                            } else if ("launch".equals(act) && p.length >= 5) {
                                OffstageStream.launchApp(p[4]);
                            } else if ("stop".equals(act)) {
                                OffstageStream.stop();
                            }
                            out.write((OffstageStream.statusLine() + "\n").getBytes());
                            out.flush();
                            continue;
                        } else if ("offstage2".equals(sub) && p.length >= 4) {
                            String act = p[3];
                            String peerIp = s.getInetAddress().getHostAddress();
                            if ("owner".equals(act) && p.length >= 5) {
                                out.write((OffstageStream.ownerOf(p[4]) + "\n").getBytes());
                                out.flush();
                                continue;
                            } else if ("start".equals(act) && p.length >= 10) {
                                ShellCast.updateHost(peerIp, true);
                                String sid = p[4];
                                String host = p[5];
                                int pt = Integer.parseInt(p[6]);
                                int w = Integer.parseInt(p[7]);
                                int h = Integer.parseInt(p[8]);
                                int dpi = Integer.parseInt(p[9]);
                                String pkg = p.length >= 11 ? p[10] : null;
                                String notifHex = p.length >= 12 ? p[11] : null;
                                OffstageStream.start(sid, host, pt, w, h, dpi, pkg, notifHex);
                            } else if ("resize".equals(act) && p.length >= 8) {
                                OffstageStream.resizeIfOwner(p[4], peerIp, Integer.parseInt(p[5]), Integer.parseInt(p[6]), Integer.parseInt(p[7]));
                            } else if ("launch".equals(act) && p.length >= 6) {
                                ShellCast.updateHost(peerIp, true);
                                OffstageStream.launchAppIfOwner(p[4], peerIp, p[5]);
                            } else if ("page".equals(act) && p.length >= 6) {
                                ShellCast.updateHost(peerIp, true);
                                OffstageStream.openPageIfOwner(p[4], peerIp, p[5]);
                            } else if ("notif".equals(act) && p.length >= 6) {
                                ShellCast.updateHost(peerIp, true);
                                OffstageStream.openNotifIfOwner(p[4], peerIp, p[5]);
                            } else if ("stop".equals(act) && p.length >= 5) {
                                OffstageStream.stopIfOwner(p[4], peerIp);
                            } else if ("shade".equals(act) && p.length >= 5) {
                                OffstageStream.toggleShadeIfOwner(p[4], peerIp);
                            } else if (("back".equals(act) || "home".equals(act) || "recents".equals(act) || "apps".equals(act))
                                    && p.length >= 5) {
                                OffstageStream.desktopActionIfOwner(p[4], peerIp, act);
                            }
                            out.write((OffstageStream.statusLine() + "\n").getBytes());
                            out.flush();
                            continue;
                        } else if ("lockprompt".equals(sub) && p.length >= 4) {
                            LockPrompt.forced = "on".equals(p[3]);   // test hook: prompt without locking
                        } else if ("seed".equals(sub)) {
                            DesktopSupport.syncLauncherSeed();
                        }
                        out.write((ShellCast.statusLine() + "\n").getBytes());
                        out.flush();
                    }
                    else if (v.equals("close") && p.length >= 3) { closePackage(p[2]); out.write("ok\n".getBytes()); out.flush(); }
                    else if (v.equals("D") && p.length >= 5 && offstageInputAllowed() && wakeIfDozing()) { usedTouch = true; down(Integer.parseInt(p[2]), f(p[3]), f(p[4])); }
                    else if (v.equals("M") && p.length >= 5 && offstageInputAllowed()) { usedTouch = true; move(Integer.parseInt(p[2]), f(p[3]), f(p[4])); }
                    else if (v.equals("U") && p.length >= 5 && offstageInputAllowed()) { usedTouch = true; up(Integer.parseInt(p[2]), f(p[3]), f(p[4])); }
                    else if (v.equals("S") && p.length >= 6 && offstageInputAllowed() && wakeIfDozing()) injectScroll(f(p[2]), f(p[3]), f(p[4]), f(p[5]));
                    else if (v.equals("R") && p.length >= 4 && offstageInputAllowed() && wakeIfDozing()) { usedTouch = true; injectRightClick(f(p[2]), f(p[3])); }
                    else if (v.equals("C") && offstageInputAllowed()) { usedTouch = true; synchronized (fingers) { cancelAll(); } }
                    else if (v.equals("K") && p.length >= 5 && offstageInputAllowed() && ("1".equals(p[2]) || wakeIfDozing())) { usedKeys = true; injectKey(Integer.parseInt(p[2]), Integer.parseInt(p[3]), Integer.parseInt(p[4]), p.length >= 6 ? Integer.parseInt(p[5]) : 0); }
                    else if (v.equals("KC") && offstageInputAllowed()) { usedKeys = true; synchronized (heldKeys) { cancelAllKeys(); } }
                } catch (Throwable t) {
                    System.out.println("bad line '" + line + "': " + t);
                }
            }
        } catch (Throwable t) {
            System.out.println("client error: " + t);
        } finally {
            // The laptop went away mid-gesture or mid-key: never leave a finger or modifier down (unless taken over).
            boolean ownInput = offstageInputAllowed();
            if (ownInput && usedTouch) {
                synchronized (fingers) { cancelAll(); }
            }
            if (ownInput && usedKeys) {
                synchronized (heldKeys) { cancelAllKeys(); }
            }
            CONN_TARGET.remove();
            CONN_OFFSTAGE_SID.remove();
            CONN_PEER_IP.remove();
            try { s.close(); } catch (Throwable ignored) {}
        }
    }

    /**
     * MEASURED 2026-11-28: the phone dozed to its always-on display while a cast window was open (a lock while
     * casting, Lockdown); the cast kept showing the live AOD but every tap and swipe went nowhere, because a dozing
     * phone ignores injected touches. So input from an open cast window wakes it first (the touch itself then goes
     * through, so one swipe up both wakes the phone and opens the PIN pad), and ShellCast darkens the panel again.
     * Always returns true: it only ever adds the wake, it never drops the event.
     */
    /** Wake a dozing phone (KEYCODE_WAKEUP stays on the phone) and let ShellCast darken the panel again. */
    static void wakePhone(String why) {
        injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_WAKEUP, 0, 0);
        injectKey(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_WAKEUP, 0, 0);
        System.out.println("WAKE " + why);
        ShellCast.afterWake();
    }

    /** Lock the phone (screen off; the keyguard comes on). */
    static void sleepPhone() {
        injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SLEEP, 0, 0);
        injectKey(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_SLEEP, 0, 0);
    }

    /** One key press on the phone's own display (never redirected to Offstage, not counted by the lock prompt): the
     * pocket-mode unlock types the PIN with this. Waits until each event is handled so the digits arrive in order. */
    static void typeOnPhone(int keyCode, int meta) {
        long now = SystemClock.uptimeMillis();
        for (int action : new int[]{KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
            KeyEvent ev = new KeyEvent(now, SystemClock.uptimeMillis(), action, keyCode, 0, meta,
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
            try {
                inject.invoke(inputManager, ev, 2 /* INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH */);
            } catch (Throwable t) {
                System.out.println("key inject failed: " + t);
            }
        }
    }

    private static long lastWakeAt;
    private static boolean wakeIfDozing() {
        if (!ShellCast.windowOpen() && !OffstageStream.isActive()) return true;
        long now = SystemClock.uptimeMillis();
        if (now - lastWakeAt < 1500 || PanelPower.isInteractive()) return true;
        lastWakeAt = now;
        injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_WAKEUP, 0, 0);
        injectKey(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_WAKEUP, 0, 0);
        System.out.println("WAKE phone was dozing; woke it for cast-window input");
        ShellCast.afterWake();
        try { Thread.sleep(250); } catch (InterruptedException ignored) {}
        return true;
    }

    private static Method setDisplayId;

    /**
     * Offstage: aim an injected event at the virtual screen (ShellCast.inputDisplayId) instead of the phone's screen.
     * Power-ish keys stay on the phone: they are about the phone, not the app.
     */
    private static void target(android.view.InputEvent ev, int keyCode) {
        int d = resolvedDisplayId();
        if (d < 0) return;
        if (keyCode == KeyEvent.KEYCODE_WAKEUP || keyCode == KeyEvent.KEYCODE_SLEEP || keyCode == KeyEvent.KEYCODE_POWER) return;
        try {
            if (setDisplayId == null) setDisplayId = android.view.InputEvent.class.getMethod("setDisplayId", int.class);
            setDisplayId.invoke(ev, d);
        } catch (Throwable t) {
            System.out.println("VSCREEN setDisplayId failed: " + t);
        }
    }

    /** Touch coordinates arrive in phone-screen pixels; the virtual screen is smaller. */
    private static float vscreenScale() {
        return ShellCast.inputDisplayId() >= 0 ? VirtualScreen.inputScale : 1f;
    }

    private static void injectKey(int action, int keyCode, int metaState, int repeat) {
        if ((action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) || keyCode <= 0) return;
        int targetD = resolvedDisplayId();
        boolean isDeskKeyTarget = targetD >= 0
                && (OffstageStream.isDesktopDisplay(targetD)
                || (targetD == VirtualScreen.id() && ShellCast.isDesktopMode()));
        if (isDeskKeyTarget && (keyCode == KeyEvent.KEYCODE_BACK
                || keyCode == KeyEvent.KEYCODE_HOME
                || keyCode == KeyEvent.KEYCODE_APP_SWITCH)) {
            if (action == KeyEvent.ACTION_DOWN && repeat == 0) {
                if (keyCode == KeyEvent.KEYCODE_BACK) DesktopWindows.backOnDesktopAsync(targetD);
                else if (keyCode == KeyEvent.KEYCODE_HOME) DesktopWindows.homeOnDesktopAsync(targetD);
                else DesktopWindows.recentsOnDesktopAsync(targetD);
            }
            return;
        }
        LockPrompt.beforeKey(action, keyCode, metaState);
        synchronized (heldKeys) {
            long now = SystemClock.uptimeMillis();
            lastKeyAt = now;
            long down;
            if (action == KeyEvent.ACTION_DOWN) {
                if (repeat == 0 || !heldKeys.containsKey(keyCode)) {
                    down = now;
                    heldKeys.put(keyCode, new long[]{now, metaState});
                } else {
                    long[] info = heldKeys.get(keyCode);
                    down = info[0];
                    info[1] = metaState;
                }
            } else {
                long[] info = heldKeys.remove(keyCode);
                down = (info != null) ? info[0] : now;
            }
            KeyEvent ev = new KeyEvent(down, now, action, keyCode, repeat, metaState,
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
            target(ev, keyCode);
            try {
                inject.invoke(inputManager, ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
                injected++;
            } catch (Throwable t) {
                System.out.println("key inject failed: " + t);
            }
        }
    }

    /** Caller holds the heldKeys lock. */
    private static void cancelAllKeys() {
        if (heldKeys.isEmpty()) return;
        long now = SystemClock.uptimeMillis();
        for (Map.Entry<Integer, long[]> e : heldKeys.entrySet()) {
            long[] info = e.getValue();
            KeyEvent ev = new KeyEvent(info[0], now, KeyEvent.ACTION_UP, e.getKey(), 0, (int) info[1],
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, KeyEvent.FLAG_CANCELED, InputDevice.SOURCE_KEYBOARD);
            target(ev, e.getKey());
            try {
                inject.invoke(inputManager, ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
                injected++;
            } catch (Throwable t) {
                System.out.println("key cancel failed: " + t);
            }
        }
        heldKeys.clear();
    }

    static void injectRawKeyToDisplay(int displayId, int keyCode) {
        if (displayId < 0 || keyCode <= 0 || inputManager == null || inject == null) return;
        long now = SystemClock.uptimeMillis();
        for (int action : new int[]{KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
            KeyEvent ev = new KeyEvent(now, SystemClock.uptimeMillis(), action, keyCode, 0, 0,
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
            try {
                if (setDisplayId == null) setDisplayId = android.view.InputEvent.class.getMethod("setDisplayId", int.class);
                setDisplayId.invoke(ev, displayId);
                inject.invoke(inputManager, ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
                injected++;
            } catch (Throwable t) {
                System.out.println("raw desktop key inject failed: " + t);
            }
        }
    }

    private static int parseIntSafe(String s, int def) {
        try { return Integer.parseInt(s); } catch (Exception e) { return def; }
    }

    private static float f(String s) { return Float.parseFloat(s); }

    private static int indexOf(int id) {
        for (int i = 0; i < fingers.size(); i++) if ((int) fingers.get(i)[0] == id) return i;
        return -1;
    }

    /** Caller holds the fingers lock. Never mutates downTime mid-gesture; keeps eventTime monotonic. */
    private static long resolveEventTime(boolean isDown) {
        long now = SystemClock.uptimeMillis();
        if (isDown) {
            downTime = now;
            lastInjectTime = now;
            return now;
        }
        long t = Math.max(lastInjectTime, now);
        lastInjectTime = t;
        return t;
    }

    private static float desktopWallpaperDownY = -1f;
    private static boolean desktopWallpaperSuppressed;
    private static boolean desktopStatusBarTouch;
    private static float desktopStatusBarDownY;
    private static boolean desktopShadeTriggered;
    private static int desktopNavTouch;      // 1=Back, 2=Home, 3=Recents
    private static float desktopNavDownX, desktopNavDownY;
    private static int activeDesktopDisplay = -1;

    private static void down(int id, float x, float y) {
        synchronized (fingers) {
            lastEventAt = SystemClock.uptimeMillis();
            int targetD = resolvedDisplayId();
            if (!fingers.isEmpty() && activeFingerDisplay != targetD) cancelAll();
            activeFingerDisplay = targetD;
            if (indexOf(id) >= 0) { move(id, x, y); return; }
            if (fingers.size() >= MAX_FINGERS) return;
            if (fingers.isEmpty()) {
                desktopWallpaperSuppressed = false;
                desktopStatusBarTouch = false;
                desktopShadeTriggered = false;
                desktopNavTouch = 0;
                boolean isDesk = ShellCast.isDesktopMode() || OffstageStream.isDesktopDisplay(targetD);
                int deskD = isDesk ? (targetD >= 0 ? targetD : VirtualScreen.id()) : -1;
                activeDesktopDisplay = deskD;
                float scaledX = isDesk ? x : (x * vscreenScale());
                float scaledY = isDesk ? y : (y * vscreenScale());
                int vd = isDesk ? OffstageStream.dpiForDisplay(deskD) : VirtualScreen.dpi();
                float dpUnit = (vd > 0 ? vd : 300) / 160f;
                float sbH = Math.max(30f, 32f * (vd > 0 ? vd : 180) / 160f);
                boolean bars = isDesk && VirtualScreen.hasSystemBars(deskD);   // else the top panel and windows reach the edges
                if (bars && scaledY >= 0f && scaledY <= sbH) {
                    // Intercept top status-bar touches/pulldowns so SystemUI never opens NotificationShade on display 0.
                    desktopStatusBarTouch = true;
                    desktopStatusBarDownY = scaledY;
                    return;
                }
                int vw = isDesk ? OffstageStream.widthForDisplay(deskD) : VirtualScreen.width();
                int vh = isDesk ? OffstageStream.heightForDisplay(deskD) : VirtualScreen.height();
                if (bars && vw > 0 && vh > 0
                        && scaledY >= vh - 56f * dpUnit
                        && scaledX >= vw - 226f * dpUnit) {
                    if (scaledX < vw - 160f * dpUnit) desktopNavTouch = 1;
                    else if (scaledX < vw - 96f * dpUnit) desktopNavTouch = 2;
                    else desktopNavTouch = 3;
                    desktopNavDownX = scaledX;
                    desktopNavDownY = scaledY;
                    return;
                }
                boolean checkDeskLauncher = false;
                if (new java.io.File(DesktopSupport.STOCK_HOME_FLAG).exists()) {
                    checkDeskLauncher = ShellCast.desktopLauncherFocused();
                    if (!checkDeskLauncher && isDesk && deskD >= 0) {
                        String dTop = topPackageOnDisplay(deskD);
                        checkDeskLauncher = (dTop == null || "com.google.android.apps.nexuslauncher".equals(dTop)
                                || "com.android.launcher3".equals(dTop));
                    }
                }
                if (checkDeskLauncher && vh > 0 && scaledY < vh * 0.81f) {
                    desktopWallpaperDownY = scaledY;
                } else {
                    desktopWallpaperDownY = -1f;
                }
            }
            if (desktopStatusBarTouch || desktopNavTouch != 0 || desktopWallpaperSuppressed) return;
            fingers.add(new float[]{id, x, y});
            int idx = fingers.size() - 1;
            int action;
            long evT;
            if (idx == 0) {
                evT = resolveEventTime(true);
                action = MotionEvent.ACTION_DOWN;
            } else {
                evT = resolveEventTime(false);
                action = MotionEvent.ACTION_POINTER_DOWN | (idx << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
            }
            send(action, evT);
        }
    }

    private static void move(int id, float x, float y) {
        synchronized (fingers) {
            lastEventAt = SystemClock.uptimeMillis();
            if (desktopStatusBarTouch) {
                float dy = (activeDesktopDisplay >= 0 ? y : y * vscreenScale()) - desktopStatusBarDownY;
                if (!desktopShadeTriggered && dy > 36f) {
                    desktopShadeTriggered = true;
                    int dd = activeDesktopDisplay >= 0 ? activeDesktopDisplay : VirtualScreen.id();
                    DesktopSupport.openShadeAsync(dd, false);
                }
                return;
            }
            if (desktopNavTouch != 0) return;
            if (desktopWallpaperSuppressed) return;
            if (desktopWallpaperDownY >= 0f) {
                float scaledY = activeDesktopDisplay >= 0 ? y : (y * vscreenScale());
                if (Math.abs(scaledY - desktopWallpaperDownY) > 16f) {
                    // Cancel before Pixel Launcher's workspace triggers NotificationShade/All-Apps on display 0.
                    desktopWallpaperSuppressed = true;
                    desktopWallpaperDownY = -1f;
                    cancelAll();
                    return;
                }
            }
            int i = indexOf(id);
            if (i < 0) return;
            float[] fg = fingers.get(i);
            if (fg[1] == x && fg[2] == y) return;
            fg[1] = x; fg[2] = y;
            send(MotionEvent.ACTION_MOVE, resolveEventTime(false));
        }
    }

    private static void up(int id, float x, float y) {
        synchronized (fingers) {
            long now = SystemClock.uptimeMillis();
            lastEventAt = now;
            if (desktopStatusBarTouch) {
                boolean wasTriggered = desktopShadeTriggered;
                float dy = Math.abs((activeDesktopDisplay >= 0 ? y : y * vscreenScale()) - desktopStatusBarDownY);
                desktopStatusBarTouch = false;
                desktopShadeTriggered = false;
                if (!wasTriggered && dy <= 24f) {
                    int dd = activeDesktopDisplay >= 0 ? activeDesktopDisplay : VirtualScreen.id();
                    DesktopSupport.openShadeAsync(dd, true);
                }
                return;
            }
            if (desktopNavTouch != 0) {
                int nav = desktopNavTouch;
                desktopNavTouch = 0;
                int dd = activeDesktopDisplay >= 0 ? activeDesktopDisplay : VirtualScreen.id();
                float sx = activeDesktopDisplay >= 0 ? x : (x * vscreenScale());
                float sy = activeDesktopDisplay >= 0 ? y : (y * vscreenScale());
                int vd = dd >= 0 ? OffstageStream.dpiForDisplay(dd) : 300;
                float dpUnit = (vd > 0 ? vd : 300) / 160f;
                if (dd >= 0 && Math.hypot(sx - desktopNavDownX, sy - desktopNavDownY) <= 32f * dpUnit) {
                    if (nav == 1) DesktopWindows.backOnDesktopAsync(dd);
                    else if (nav == 2) DesktopWindows.homeOnDesktopAsync(dd);
                    else DesktopWindows.recentsOnDesktopAsync(dd);
                }
                return;
            }
            if (desktopWallpaperSuppressed) {
                if (fingers.isEmpty()) {
                    desktopWallpaperSuppressed = false;
                    desktopWallpaperDownY = -1f;
                }
                return;
            }
            int i = indexOf(id);
            if (i < 0) return;
            float[] fg = fingers.get(i);
            boolean moved = (fg[1] != x || fg[2] != y);
            if (moved && now > lastInjectTime) {
                fg[1] = x; fg[2] = y;
                lastInjectTime = now;
                send(MotionEvent.ACTION_MOVE, now);
            }
            fg[1] = x; fg[2] = y;
            long evT = resolveEventTime(false);
            int action = (fingers.size() == 1)
                ? MotionEvent.ACTION_UP
                : (MotionEvent.ACTION_POINTER_UP | (i << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
            send(action, evT);
            fingers.remove(i);
            if (fingers.isEmpty()) {
                desktopWallpaperDownY = -1f;
                ShellCast.invalidateDesktopTop();
            }
        }
    }

    /** Caller holds the fingers lock. */
    private static void cancelAll() {
        desktopStatusBarTouch = false;
        desktopShadeTriggered = false;
        desktopNavTouch = 0;
        if (fingers.isEmpty()) return;
        send(MotionEvent.ACTION_CANCEL, resolveEventTime(false));
        fingers.clear();
    }

    private static void injectScroll(float x, float y, float vs, float hs) {
        long now = SystemClock.uptimeMillis();
        PointerProperties[] props = new PointerProperties[1];
        PointerProperties pp = new PointerProperties();
        pp.id = 0;
        pp.toolType = MotionEvent.TOOL_TYPE_MOUSE;
        props[0] = pp;
        PointerCoords[] coords = new PointerCoords[1];
        PointerCoords pc = new PointerCoords();
        pc.x = x;
        pc.y = y;
        pc.pressure = 0f;
        pc.size = 0f;
        pc.setAxisValue(MotionEvent.AXIS_VSCROLL, vs);
        pc.setAxisValue(MotionEvent.AXIS_HSCROLL, hs);
        coords[0] = pc;
        float k = resolvedScale();
        if (k != 1f) { coords[0].x *= k; coords[0].y *= k; }
        MotionEvent ev = MotionEvent.obtain(now, now, MotionEvent.ACTION_SCROLL, 1, props, coords,
                0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        target(ev, 0);
        try {
            inject.invoke(inputManager, ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
            injected++;
        } catch (Throwable t) {
            System.out.println("scroll inject failed: " + t);
        } finally {
            ev.recycle();
        }
    }

    private static void injectRightClick(float x, float y) {
        synchronized (fingers) {
            if (!fingers.isEmpty()) cancelAll();
        }
        float k = resolvedScale();
        float sx = x * k, sy = y * k;
        PointerProperties[] props = new PointerProperties[1];
        PointerProperties pp = new PointerProperties();
        pp.id = 0;
        pp.toolType = MotionEvent.TOOL_TYPE_MOUSE;
        props[0] = pp;
        PointerCoords[] coords = new PointerCoords[1];
        PointerCoords pc = new PointerCoords();
        pc.x = sx;
        pc.y = sy;
        pc.pressure = 1f;
        pc.size = 1f;
        coords[0] = pc;
        long downT = SystemClock.uptimeMillis();
        MotionEvent[] evs = new MotionEvent[4];
        evs[0] = MotionEvent.obtain(downT, downT, MotionEvent.ACTION_DOWN, 1, props, coords,
                0, MotionEvent.BUTTON_SECONDARY, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        evs[1] = MotionEvent.obtain(downT, downT, MotionEvent.ACTION_BUTTON_PRESS, 1, props, coords,
                0, MotionEvent.BUTTON_SECONDARY, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        evs[1].setActionButton(MotionEvent.BUTTON_SECONDARY);
        PointerCoords[] upCoords = new PointerCoords[1];
        PointerCoords upPc = new PointerCoords();
        upPc.x = sx;
        upPc.y = sy;
        upPc.pressure = 0f;
        upPc.size = 1f;
        upCoords[0] = upPc;
        evs[2] = MotionEvent.obtain(downT, downT + 10, MotionEvent.ACTION_BUTTON_RELEASE, 1, props, upCoords,
                0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        evs[2].setActionButton(MotionEvent.BUTTON_SECONDARY);
        evs[3] = MotionEvent.obtain(downT, downT + 10, MotionEvent.ACTION_UP, 1, props, upCoords,
                0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        for (MotionEvent ev : evs) {
            target(ev, 0);
            try {
                inject.invoke(inputManager, ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
                injected++;
            } catch (Throwable t) {
                System.out.println("right-click inject failed: " + t);
            } finally {
                ev.recycle();
            }
        }
    }

    /** Caller holds the fingers lock. Builds one MotionEvent holding every active finger. */
    private static void send(int action, long eventTime) {
        int n = fingers.size();
        PointerProperties[] props = new PointerProperties[n];
        PointerCoords[] coords = new PointerCoords[n];
        for (int i = 0; i < n; i++) {
            float[] fg = fingers.get(i);
            PointerProperties pp = new PointerProperties();
            pp.id = (int) fg[0];
            pp.toolType = MotionEvent.TOOL_TYPE_FINGER;
            props[i] = pp;
            PointerCoords pc = new PointerCoords();
            float k = resolvedScale();
            pc.x = fg[1] * k; pc.y = fg[2] * k;
            pc.pressure = 1f; pc.size = 1f;
            coords[i] = pc;
        }
        MotionEvent ev = MotionEvent.obtain(downTime, eventTime, action, n, props, coords,
                0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
        target(ev, 0);
        if (resolvedDisplayId() < 0 && action == MotionEvent.ACTION_CANCEL && activeFingerDisplay >= 0 && setDisplayId != null) {
            try { setDisplayId.invoke(ev, activeFingerDisplay); } catch (Throwable ignored) {}
        }
        try {
            inject.invoke(inputManager, ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
            injected++;
        } catch (Throwable t) {
            System.out.println("inject failed: " + t);
        } finally {
            ev.recycle();
        }
    }

    /**
     * Return the current foreground package name on the phone, or "none" if the screen is off,
     * the keyguard is locked, or no app activity is focused. Uses binder reflection directly
     * (no subprocess fork) so 2 s polling has negligible CPU/battery cost.
     */
    /** Foreground app the cast is showing: the virtual screen's top app while Offstage, else the phone's. */
    private static String queryForegroundPackage() {
        // The Offstage display's app only while a cast window shows it. With no window, Continue On needs the
        // phone's own foreground app - MEASURED 2026-11-29: Offstage stays "active" after its window closes (until
        // Open/Home), so fg reported the empty virtual screen ("none") and Chrome opened on the phone never surfaced.
        int d = ShellCast.windowOpen() ? ShellCast.inputDisplayId() : -1;
        if (d >= 0) {
            if (ShellCast.isDesktopMode()) return "offstage-desktop";
            // No app left on the Offstage display (e.g. it was reopened on the phone, which moves its task back): the
            // laptop closes the now-blank cast window when it sees this.
            String pkg = topPackageOnDisplay(d);
            return pkg != null ? pkg : "offstage-empty";
        }
        return foregroundOnPhone();
    }

    /** Top visible app on a display, via IActivityTaskManager.getAllRootTaskInfosOnDisplay (hidden). */
    static String topPackageOnDisplay(int displayId) {
        try {
            Object ab = Class.forName("android.os.ServiceManager").getMethod("getService", String.class)
                    .invoke(null, "activity_task");
            Object atm = Class.forName("android.app.IActivityTaskManager$Stub")
                    .getMethod("asInterface", Class.forName("android.os.IBinder")).invoke(null, ab);
            java.util.List<?> infos = (java.util.List<?>) atm.getClass()
                    .getMethod("getAllRootTaskInfosOnDisplay", int.class).invoke(atm, displayId);
            for (Object info : infos) {
                Object vis = info.getClass().getField("visible").get(info);
                Object top = info.getClass().getField("topActivity").get(info);
                if (top != null && Boolean.TRUE.equals(vis)) {
                    return (String) top.getClass().getMethod("getPackageName").invoke(top);
                }
            }
        } catch (Throwable t) {
            System.out.println("VSCREEN top-app query failed: " + t);
        }
        return null;
    }

    /** Topmost non-always-on-top task on Display 0 (whether screen/keyguard is on or off). */
    static String display0TopLine() {
        try {
            Object ab = Class.forName("android.os.ServiceManager").getMethod("getService", String.class)
                    .invoke(null, "activity_task");
            Object atm = Class.forName("android.app.IActivityTaskManager$Stub")
                    .getMethod("asInterface", Class.forName("android.os.IBinder")).invoke(null, ab);
            java.util.List<?> infos = (java.util.List<?>) atm.getClass()
                    .getMethod("getAllRootTaskInfosOnDisplay", int.class).invoke(atm, 0);
            if (infos != null) {
                for (Object o : infos) {
                    if (!(o instanceof android.app.TaskInfo)) continue;
                    android.app.TaskInfo t = (android.app.TaskInfo) o;
                    if (t.topActivity == null || t.configuration == null) continue;
                    android.app.WindowConfiguration wc = t.configuration.windowConfiguration;
                    if (wc.isAlwaysOnTop() || wc.getWindowingMode() == android.app.WindowConfiguration.WINDOWING_MODE_PINNED) {
                        continue;
                    }
                    int tid = t.taskId;
                    int atype = wc.getActivityType();
                    String pkg = t.topActivity.getPackageName();
                    String comp = t.topActivity.flattenToShortString();
                    long lastActive = t.lastActiveTime;
                    return "d0top " + tid + " " + atype + " " + pkg + " " + comp + " " + lastActive;
                }
            }
            return "d0top none";
        } catch (Throwable t) {
            System.out.println("VSCREEN d0top query failed: " + t);
            return "d0top err";
        }
    }

    static boolean isHomeOrSystem(String pkg) {
        return pkg.equals("android") || pkg.equals("com.android.systemui") || pkg.equals("com.gbos.cast")
                || pkg.equals("com.google.android.apps.nexuslauncher") || pkg.equals("com.android.launcher3");
    }

    /** Foreground app on the phone's own screen ("none" when off, locked or nothing focused). */
    static String foregroundOnPhone() {
        try {
            Class<?> sm = Class.forName("android.os.ServiceManager");
            Class<?> ib = Class.forName("android.os.IBinder");
            Method getSvc = sm.getMethod("getService", String.class);

            // Screen off -> none
            try {
                Object pb = getSvc.invoke(null, "power");
                if (pb != null) {
                    Object pm = Class.forName("android.os.IPowerManager$Stub")
                            .getMethod("asInterface", ib).invoke(null, pb);
                    if (!(Boolean) pm.getClass().getMethod("isInteractive").invoke(pm)) {
                        return "none";
                    }
                }
            } catch (Throwable ignored) {}

            // Keyguard locked -> none
            try {
                Object wb = getSvc.invoke(null, "window");
                if (wb != null) {
                    Object wm = Class.forName("android.view.IWindowManager$Stub")
                            .getMethod("asInterface", ib).invoke(null, wb);
                    if ((Boolean) wm.getClass().getMethod("isKeyguardLocked").invoke(wm)) {
                        return "none";
                    }
                }
            } catch (Throwable ignored) {}

            // Display 0's own top task (avoid picking up a focused Offstage virtual display).
            String top0 = topPackageOnDisplay(0);
            if (top0 != null && !top0.isEmpty()) return top0;
            if (OffstageStream.isActive()) return "none";

            // Focused root task fallback -> topActivity packageName
            Object ab = getSvc.invoke(null, "activity_task");
            if (ab != null) {
                Object atm = Class.forName("android.app.IActivityTaskManager$Stub")
                        .getMethod("asInterface", ib).invoke(null, ab);
                Object info = atm.getClass().getMethod("getFocusedRootTaskInfo").invoke(atm);
                if (info != null) {
                    Object top = info.getClass().getField("topActivity").get(info);
                    if (top != null) {
                        String pkg = (String) top.getClass().getMethod("getPackageName").invoke(top);
                        if (pkg != null && !pkg.isEmpty()) return pkg;
                    }
                }
            }
        } catch (Throwable t) {
            System.out.println("fg query failed: " + t);
        }
        return "none";
    }

    /**
     * Close a foreground app on the phone when its App Cast window is closed:
     * send KEYCODE_HOME first (smooth return to home screen), then force-stop the package
     * via IActivityManager (skipping system UI / launchers / com.gbos.cast).
     */
    private static void closePackage(String pkg) {
        if (pkg == null || !pkg.matches("[A-Za-z0-9._-]{1,256}")) return;
        if (pkg.equals("android") || pkg.equals("com.android.systemui")
                || pkg.equals("com.gbos.cast")
                || pkg.equals("com.google.android.apps.nexuslauncher")
                || pkg.equals("com.android.launcher3")) {
            return;
        }
        // Offstage: the app lives on our display; Home would act on the phone's screen, which isn't ours to touch.
        Integer tgt = CONN_TARGET.get();
        if (resolvedDisplayId() < 0 && (tgt == null || tgt != 2)) {
            try {
                injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_HOME, 0, 0);
                injectKey(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_HOME, 0, 0);
            } catch (Throwable ignored) {}
        }
        try {
            Class<?> sm = Class.forName("android.os.ServiceManager");
            Class<?> ib = Class.forName("android.os.IBinder");
            Object ab = sm.getMethod("getService", String.class).invoke(null, "activity");
            if (ab != null) {
                Object am = Class.forName("android.app.IActivityManager$Stub")
                        .getMethod("asInterface", ib).invoke(null, ab);
                // userId = -2 (UserHandle.USER_CURRENT)
                am.getClass().getMethod("forceStopPackage", String.class, int.class)
                        .invoke(am, pkg, -2);
                System.out.println("closed package " + pkg);
            }
        } catch (Throwable t) {
            System.out.println("closePackage failed for " + pkg + ": " + t);
        }
    }
}
