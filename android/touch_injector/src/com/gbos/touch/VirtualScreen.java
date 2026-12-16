package com.gbos.touch;

import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.hardware.display.VirtualDisplayConfig;
import android.media.ImageReader;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.view.Surface;

import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;

/**
 * Offstage casting: phone apps run on a virtual display of their own instead of on the phone's screen, which stays
 * untouched (and usable by whoever holds the phone). Same technique as scrcpy's --new-display, from the shell uid.
 *
 * MEASURED 2026-11-28 on the Pixel 7 (Android 17), VdProbe: the shell may create a trusted, always-unlocked,
 * app-hosting display (flags 0xfdc9); Settings, Reddit, Facebook, Messenger, Discord, X, Messages and YouTube all ran
 * and drew there with the phone locked. Input to it only lands while the phone is awake (the display joins the phone's
 * power group whatever the flags say), so a dozing phone is woken first (Main.wakeIfDozing, panel kept dark).
 *
 * The display outlives encoder rebuilds (setSurface swaps the encoder in and out); releasing it closes its apps
 * (DESTROY_CONTENT_ON_REMOVAL), never moving them onto the phone's screen.
 */
final class VirtualScreen {
    // DisplayManager.VIRTUAL_DISPLAY_FLAG_* (several are @hide)
    private static final int PUBLIC = 1, OWN_CONTENT_ONLY = 1 << 3, SUPPORTS_TOUCH = 1 << 6,
            ROTATES_WITH_CONTENT = 1 << 7, DESTROY_CONTENT_ON_REMOVAL = 1 << 8,
            SHOULD_SHOW_SYSTEM_DECORATIONS = 1 << 9, TRUSTED = 1 << 10,
            OWN_DISPLAY_GROUP = 1 << 11, ALWAYS_UNLOCKED = 1 << 12, TOUCH_FEEDBACK_DISABLED = 1 << 13,
            OWN_FOCUS = 1 << 14, DEVICE_DISPLAY_GROUP = 1 << 15;

    /** The phone agent reads this to start apps (and notification taps) on our display. */
    static final String ID_FILE = "/data/local/tmp/gb-vscreen-display";
    static final String SCALE_FILE = "/data/local/tmp/gb-vscreen-scale";

    private static VirtualDisplay vd;
    private static volatile int id = -1;
    private static int curW, curH, curDpi;
    private static boolean curDecorated;
    /** Laptop touches arrive in the phone screen's pixels; times this gives virtual screen pixels. */
    static volatile float inputScale = 1f;
    private static Context context;

    /** Phone Desktop displays made without the system's status bar and taskbar (see systemDesktop). Display ids are
     *  never reused, so an id staying here after its display is gone does no harm. */
    private static final java.util.Set<Integer> bareDesktops = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private static Boolean systemDesktop;       // asked once per helper run

    private VirtualScreen() {}

    /** False for a Phone Desktop made without the system's status bar and taskbar. */
    static boolean hasSystemBars(int displayId) {
        return !bareDesktops.contains(displayId);
    }

    /** The display id while it exists, else -1. */
    static int id() {
        return id;
    }

    static int width() {
        return curW;
    }

    static int height() {
        return curH;
    }

    static int dpi() {
        return curDpi;
    }

    /** Create the display (once) or point it at a new encoder surface. */
    static synchronized int attach(Surface surface, int w, int h, int dpi) throws Exception {
        return attach(surface, w, h, dpi, false);
    }

    /** Create the display (once) or point it at a new encoder surface, optionally decorated for Desktop Mode. */
    static synchronized int attach(Surface surface, int w, int h, int dpi, boolean decorated) throws Exception {
        if (vd != null && decorated != curDecorated) {
            try { vd.release(); } catch (Throwable ignored) {}
            vd = null;
            id = -1;
            curDecorated = false;
            writeIdFile(null);
        }
        if (vd == null) {
            DisplayManager dm = DisplayManager.class.getDeclaredConstructor(Context.class).newInstance(context());
            // No ROTATES_WITH_CONTENT: the display keeps the cast window's shape. With it, a portrait-locked app
            // (Facebook) rotated a wide 1920x930 display to portrait and the picture came out squeezed sideways,
            // with touches mapped through the rotation (MEASURED 2026-11-28). Without it, such apps are letterboxed.
            int flags = PUBLIC | OWN_CONTENT_ONLY | SUPPORTS_TOUCH | DESTROY_CONTENT_ON_REMOVAL
                    | TRUSTED | OWN_DISPLAY_GROUP | ALWAYS_UNLOCKED | TOUCH_FEEDBACK_DISABLED | OWN_FOCUS;
            if (decorated) {
                flags |= SHOULD_SHOW_SYSTEM_DECORATIONS;
            } else {
                flags |= DEVICE_DISPLAY_GROUP;
            }
            VirtualDisplayConfig.Builder b = new VirtualDisplayConfig.Builder("gbos-vscreen", w, h, dpi)
                    .setSurface(surface)
                    .setFlags(flags);
            if (decorated) {
                try { b.setHomeSupported(true); } catch (Throwable t) { System.out.println("VSCREEN setHomeSupported: " + t); }
            }
            try {
                vd = dm.createVirtualDisplay(b.build());
            } catch (Throwable t) {
                if (!decorated) throw t;
                System.out.println("VSCREEN desktop flags fallback (" + t + ")");
                b.setFlags(flags | DEVICE_DISPLAY_GROUP);
                vd = dm.createVirtualDisplay(b.build());
            }
            id = vd.getDisplay().getDisplayId();
            if (decorated) {
                try {
                    Class<?> sm = Class.forName("android.os.ServiceManager");
                    Object wb = sm.getMethod("getService", String.class).invoke(null, "window");
                    if (wb != null) {
                        Object wm = Class.forName("android.view.IWindowManager$Stub")
                                .getMethod("asInterface", Class.forName("android.os.IBinder")).invoke(null, wb);
                        try { wm.getClass().getMethod("setShouldShowSystemDecors", int.class, boolean.class).invoke(wm, id, true); }
                        catch (Throwable t) { System.out.println("VSCREEN setShouldShowSystemDecors: " + t); }
                        try { wm.getClass().getMethod("setDisplayImePolicy", int.class, int.class).invoke(wm, id, 2 /* DISPLAY_IME_POLICY_HIDE */); }
                        catch (Throwable t) { System.out.println("VSCREEN setDisplayImePolicy: " + t); }
                    }
                } catch (Throwable t) {
                    System.out.println("VSCREEN wm desktop config: " + t);
                }
            }
            curW = w; curH = h; curDpi = dpi; curDecorated = decorated;
            writeIdFile(String.valueOf(id));
            System.out.println("VSCREEN display " + id + " created " + w + "x" + h + "@" + dpi + "dpi"
                    + (decorated ? " (desktop)" : ""));
            if (decorated) DesktopSupport.onDesktopDisplayCreated(id);
        } else {
            // New encoder surface first, then the new shape: resizing a display that has no surface left it never
            // drawing into the next one (MEASURED 2026-11-28: every stream after the first resize sent no frames).
            vd.setSurface(surface);
            if (w != curW || h != curH || dpi != curDpi) {
                // Same display, new shape: the app stays running and relayouts (phone <-> tablet layout).
                vd.resize(w, h, dpi);
                curW = w; curH = h; curDpi = dpi;
                System.out.println("VSCREEN display " + id + " resized to " + w + "x" + h + "@" + dpi + "dpi");
            }
        }
        // Keep ID_FILE in sync even across re-attaches/resizes (a mode switch may have removed it mid-transition).
        writeIdFile(String.valueOf(id));
        // GBOS sends click coordinates in phone pixels for a phone-shaped stream and in stream pixels for a
        // window-shaped one (it tells them apart by aspect; ShellCast.offstageSize keeps the two distinct).
        int[] ph = phoneSize();
        boolean phoneShaped = Math.abs(w / (float) h - ph[0] / (float) ph[1]) < 0.01f;
        inputScale = phoneShaped ? w / (float) ph[0] : 1f;
        // Same scale for the phone agent's plain taps and swipes (it has only integer maths): "numerator denominator".
        try (FileOutputStream o = new FileOutputStream(SCALE_FILE)) {
            o.write(((phoneShaped ? w + " " + ph[0] : "1 1") + "\n").getBytes());
        } catch (Throwable ignored) {}
        return id;
    }

    /** Encoder going away: keep the display (and its apps), just stop drawing into the dead surface. */
    static synchronized void detach() {
        if (vd != null) {
            try { vd.setSurface(null); } catch (Throwable ignored) {}
        }
    }

    /** Create an independent non-singleton VirtualDisplay for an external Offstage session. */
    static synchronized VirtualDisplay createStandalone(String name, Surface surface, int w, int h, int dpi) throws Exception {
        return createStandalone(name, surface, w, h, dpi, false);
    }

    /** Create an independent non-singleton VirtualDisplay, optionally decorated for Desktop Mode. */
    static synchronized VirtualDisplay createStandalone(
            String name, Surface surface, int w, int h, int dpi, boolean decorated) throws Exception {
        DisplayManager dm = DisplayManager.class.getDeclaredConstructor(Context.class).newInstance(context());
        boolean bars = decorated && systemDesktop(dm, w, h, dpi);
        int flags = PUBLIC | OWN_CONTENT_ONLY | SUPPORTS_TOUCH | DESTROY_CONTENT_ON_REMOVAL
                | TRUSTED | OWN_DISPLAY_GROUP | ALWAYS_UNLOCKED | TOUCH_FEEDBACK_DISABLED | OWN_FOCUS;
        if (decorated) {
            if (bars) flags |= SHOULD_SHOW_SYSTEM_DECORATIONS;
        } else {
            flags |= DEVICE_DISPLAY_GROUP;
        }
        VirtualDisplayConfig.Builder b = new VirtualDisplayConfig.Builder("gbos-" + name, w, h, dpi)
                .setSurface(surface)
                .setFlags(flags);
        if (decorated) {
            try { b.setHomeSupported(true); } catch (Throwable t) { System.out.println("VSCREEN setHomeSupported: " + t); }
        }
        VirtualDisplay out;
        try {
            out = dm.createVirtualDisplay(b.build());
        } catch (Throwable t) {
            if (!decorated) throw t;
            System.out.println("VSCREEN desktop flags fallback (" + t + ")");
            b.setFlags(flags | DEVICE_DISPLAY_GROUP);
            out = dm.createVirtualDisplay(b.build());
        }
        int newId = out.getDisplay().getDisplayId();
        if (decorated && !bars) bareDesktops.add(newId);
        if (decorated) {
            try {
                Class<?> sm = Class.forName("android.os.ServiceManager");
                Object wb = sm.getMethod("getService", String.class).invoke(null, "window");
                if (wb != null) {
                    Object wm = Class.forName("android.view.IWindowManager$Stub")
                            .getMethod("asInterface", Class.forName("android.os.IBinder")).invoke(null, wb);
                    if (bars) {
                        try { wm.getClass().getMethod("setShouldShowSystemDecors", int.class, boolean.class).invoke(wm, newId, true); }
                        catch (Throwable t) { System.out.println("VSCREEN setShouldShowSystemDecors: " + t); }
                    }
                    try { wm.getClass().getMethod("setDisplayImePolicy", int.class, int.class).invoke(wm, newId, 2); }
                    catch (Throwable t) { System.out.println("VSCREEN setDisplayImePolicy: " + t); }
                }
            } catch (Throwable t) {
                System.out.println("VSCREEN wm desktop config: " + t);
            }
            DesktopSupport.onDesktopDisplayCreated(newId);
        }
        return out;
    }

    /**
     * Whether the phone would run its own desktop (its taskbar and desktop windowing) on a display like the Phone
     * Desktop. Asked once per helper run, on a throwaway display of the same size. A phone that would (newer phones with
     * a desktop mode for connected displays) keeps the system's status bar and taskbar on the Phone Desktop. One that
     * would not (Pixel 7, MEASURED 2026-12-09: isEligibleForDesktopMode false) gets the Phone Desktop without them: the
     * taskbar there only repeated the Desktop's top panel and the PC window's buttons, and took 56dp. App windows keep
     * their title bars either way (MEASURED the same day). If the answer is unclear, the bars stay (the old behaviour).
     */
    private static synchronized boolean systemDesktop(DisplayManager dm, int w, int h, int dpi) {
        if (systemDesktop != null) return systemDesktop;
        boolean bars = true;
        VirtualDisplay probe = null;
        ImageReader ir = null;
        try {
            Object wm = Class.forName("android.view.IWindowManager$Stub")
                    .getMethod("asInterface", Class.forName("android.os.IBinder"))
                    .invoke(null, Class.forName("android.os.ServiceManager").getMethod("getService", String.class)
                            .invoke(null, "window"));
            Method decors = wm.getClass().getMethod("shouldShowSystemDecors", int.class);
            Method eligible = wm.getClass().getMethod("isEligibleForDesktopMode", int.class);
            ir = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
            VirtualDisplayConfig.Builder b = new VirtualDisplayConfig.Builder("gbos-desktop-check", w, h, dpi)
                    .setSurface(ir.getSurface())
                    .setFlags(PUBLIC | OWN_CONTENT_ONLY | DESTROY_CONTENT_ON_REMOVAL | TRUSTED | OWN_DISPLAY_GROUP
                            | ALWAYS_UNLOCKED | SHOULD_SHOW_SYSTEM_DECORATIONS);
            try { b.setHomeSupported(true); } catch (Throwable ignored) {}
            probe = dm.createVirtualDisplay(b.build());
            int pid = probe.getDisplay().getDisplayId();
            // The window manager learns of a new display a moment later; until then both answers read false.
            long until = SystemClock.uptimeMillis() + 3000;
            while (!(Boolean) decors.invoke(wm, pid)) {
                if (SystemClock.uptimeMillis() > until) throw new IllegalStateException("display " + pid + " not ready");
                SystemClock.sleep(30);
            }
            bars = (Boolean) eligible.invoke(wm, pid);
            System.out.println("VSCREEN the phone's own desktop mode on a display like the Phone Desktop: "
                    + (bars ? "yes, keeping its status bar and taskbar" : "no, Phone Desktop without the system bars"));
        } catch (Throwable t) {
            System.out.println("VSCREEN desktop-mode check failed, keeping the system bars: " + t);
            bars = true;
        } finally {
            if (probe != null) try { probe.release(); } catch (Throwable ignored) {}
            if (ir != null) ir.close();
        }
        systemDesktop = bars;
        return bars;
    }

    /** End of an Offstage session: close the display and the apps on it. */
    static synchronized void release(String why) {
        writeIdFile(null);
        if (vd == null) return;
        try { vd.release(); } catch (Throwable ignored) {}
        System.out.println("VSCREEN display " + id + " released (" + why + ")");
        vd = null;
        id = -1;
        curDecorated = false;
    }

    /** The phone's screen in portrait pixels (the coordinate space of a mirrored cast). */
    static int[] phoneSize() {
        try {
            Class<?> g = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object dmg = g.getMethod("getInstance").invoke(null);
            Object di = g.getMethod("getDisplayInfo", int.class).invoke(dmg, 0);
            int lw = di.getClass().getField("logicalWidth").getInt(di);
            int lh = di.getClass().getField("logicalHeight").getInt(di);
            return new int[]{Math.min(lw, lh), Math.max(lw, lh)};
        } catch (Throwable t) {
            return new int[]{1080, 2400};
        }
    }

    private static void writeIdFile(String v) {
        File f = new File(ID_FILE);
        if (v == null) { f.delete(); return; }
        try (FileOutputStream o = new FileOutputStream(f)) {
            o.write((v + "\n").getBytes());
        } catch (Throwable t) {
            System.out.println("VSCREEN id file: " + t);
        }
    }

    /**
     * createVirtualDisplay needs a Context that resolves system services (ShellContext wraps null). Build the system
     * context the way scrcpy does: a fresh ActivityThread installed as current, presented as com.android.shell.
     */
    /** The shell's system context (built once), for other helper features (PhoneExtras). */
    static Context systemContext() throws Exception {
        synchronized (VirtualScreen.class) {
            return context();
        }
    }

    private static Context context() throws Exception {
        if (context != null) return context;
        if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
        else if (Looper.myLooper() == null) Looper.prepare();
        Class<?> at = Class.forName("android.app.ActivityThread");
        Constructor<?> c = at.getDeclaredConstructor();
        c.setAccessible(true);
        Object thread = c.newInstance();
        Field cur = at.getDeclaredField("sCurrentActivityThread");
        cur.setAccessible(true);
        if (cur.get(null) == null) cur.set(null, thread);
        Method gsc = at.getDeclaredMethod("getSystemContext");
        gsc.setAccessible(true);
        final Context sys = (Context) gsc.invoke(thread);
        final AttributionSource src = new AttributionSource.Builder(Process.myUid())
                .setPackageName("com.android.shell").build();
        context = new ContextWrapper(sys) {
            @Override public String getPackageName() { return "com.android.shell"; }
            @Override public String getOpPackageName() { return "com.android.shell"; }
            @Override public AttributionSource getAttributionSource() { return src; }
            @Override public Context getApplicationContext() { return this; }
        };
        return context;
    }

    /** Start pkg's launcher activity on our display (moves its task here if it already runs on the phone). */
    static void launch(String pkg) {
        launch(pkg, false);
    }

    /**
     * fresh: clear the app's task and start it again (FLAG_ACTIVITY_NEW_TASK | CLEAR_TASK), so its window is rebuilt for
     * the display as it is now. Used after a density switch: MEASURED 2026-12-01, YT Music keeps parts of its UI (top
     * bar, mini-player, nav bar) at the density its window was created at, so they came out tiny or huge after Offstage
     * switched between the phone's density and its own. Playback carries on (it lives in the app's service).
     */
    static void launch(String pkg, boolean fresh) {
        launchOnDisplay(id, pkg, fresh);
    }

    /** Start or cleanly relaunch pkg on any VirtualDisplay id. */
    static void launchOnDisplay(int displayId, String pkg, boolean fresh) {
        if (displayId < 0 || pkg == null || !pkg.matches("[A-Za-z0-9._]{1,256}")) return;
        try {
            java.lang.Process p = Runtime.getRuntime().exec(new String[]{"sh", "-c",
                    "c=$(cmd package resolve-activity --brief -a android.intent.action.MAIN"
                            + " -c android.intent.category.LAUNCHER " + pkg + " | tail -n 1);"
                            + " case \"$c\" in */*) am start --display " + displayId + (fresh ? " -f 0x10008000" : "") + " -n \"$c\" >/dev/null 2>&1 ;; esac"});
            p.waitFor();
            System.out.println("VSCREEN " + (fresh ? "restarted " : "launched ") + pkg + " on display " + displayId);
        } catch (Throwable t) {
            System.out.println("VSCREEN launch " + pkg + " failed: " + t);
        }
    }

    /** Start a page of the phone's Settings on a display. `action` comes from the helper's own list, never the wire. */
    static void openSettingsAction(int displayId, String action) {
        String out = shOut("am start --display " + displayId + " -a " + action + " -p com.android.settings");
        System.out.println("VSCREEN " + action + " on display " + displayId + ": " + out.trim());
    }

    /**
     * Open pkg on an Offstage display showing what the phone has open for it, not the app's start page: the phone's
     * own task for pkg (the one on the phone's screen first) is moved to the display as it is, page and all. FOUND
     * 2026-12-08: Continue On opened Chrome on its start page while the phone showed a page; the launch cleared the
     * task (fresh), and the page was a Chrome Custom Tab inside the Google app's task, which no Chrome launch can
     * reach. Offstage windows use the phone's density, so the moved task needs no rebuild. No task for pkg on the
     * phone's screen, or the move fails: started on the display as before.
     */
    static void openOnDisplay(int displayId, String pkg) {
        if (displayId < 0 || pkg == null || !pkg.matches("[A-Za-z0-9._]{1,256}")) return;
        int root = phoneRootTaskFor(pkg);
        if (root > 0) {
            String out = shOut("am display move-stack " + root + " " + displayId);
            if (!out.contains("Error") && !out.contains("Exception") && rootTaskDisplay(root) == displayId) {
                System.out.println("VSCREEN moved " + pkg + " (root task " + root + ") from the phone to display " + displayId);
                return;
            }
            System.out.println("VSCREEN move " + pkg + " (root task " + root + ") failed: " + out.trim());
        }
        launchOnDisplay(displayId, pkg, true);
    }

    /** The root task on the phone's own screen (display 0) whose top activity, else whose base, is pkg's; -1 if none.
     *  "am stack list" lists the frontmost first, so the task on the phone's screen wins. */
    static int phoneRootTaskFor(String pkg) {
        int byBase = -1, root = -1, disp = -1;
        for (String line : shOut("am stack list").split("\n")) {
            String t = line.trim();
            if (t.startsWith("RootTask id=")) {
                root = intAfter(t, "RootTask id=");
                disp = intAfter(t, "displayId=");
            } else if (t.startsWith("taskId=") && disp == 0 && root > 0) {
                int top = t.indexOf("topActivity=ComponentInfo{");
                if (top >= 0 && t.startsWith(pkg + "/", top + "topActivity=ComponentInfo{".length())) return root;
                int colon = t.indexOf(": ");
                if (byBase < 0 && colon > 0 && t.startsWith(pkg + "/", colon + 2)) byBase = root;
            }
        }
        return byBase;
    }

    static int rootTaskDisplay(int rootId) {
        for (String line : shOut("am stack list").split("\n")) {
            String t = line.trim();
            if (t.startsWith("RootTask id=") && intAfter(t, "RootTask id=") == rootId) return intAfter(t, "displayId=");
        }
        return -1;
    }

    private static int intAfter(String s, String key) {
        int i = s.indexOf(key);
        if (i < 0) return -1;
        i += key.length();
        int j = i;
        while (j < s.length() && Character.isDigit(s.charAt(j))) j++;
        try {
            return Integer.parseInt(s.substring(i, j));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private static String shOut(String cmd) {
        try {
            java.lang.Process p = Runtime.getRuntime().exec(new String[]{"sh", "-c", cmd + " 2>&1"});
            java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
            java.io.InputStream in = p.getInputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            p.waitFor();
            return b.toString("UTF-8");
        } catch (Throwable t) {
            return "Exception " + t;
        }
    }

    private static final String DWM_PREFIX = "64776d6f76650000";

    /** Open a phone notification via OpenNotifActivity directly on an Offstage VirtualDisplay,
     *  or move an already-launched Display-0 task onto displayId when keyHex encodes a dwmove token. */
    static void moveTaskToDisplay(int displayId, String pkg, int rootTaskId) {
        if (displayId < 0 || pkg == null || !pkg.matches("[A-Za-z0-9._]{1,256}")) return;
        if (rootTaskId > 0 && rootTaskDisplay(rootTaskId) == 0) {
            String out = shOut("am display move-stack " + rootTaskId + " " + displayId);
            if (!out.contains("Error") && !out.contains("Exception") && rootTaskDisplay(rootTaskId) == displayId) {
                System.out.println("VSCREEN moved widget task " + pkg + " (root task " + rootTaskId
                        + ") from display 0 to display " + displayId);
                return;
            }
            System.out.println("VSCREEN move widget task " + pkg + " (root task " + rootTaskId + ") failed: " + out.trim());
        }
        openOnDisplay(displayId, pkg);
    }

    private static String decodeHexUtf8(String hex) {
        if (hex == null || (hex.length() & 1) != 0) return null;
        try {
            byte[] b = new byte[hex.length() / 2];
            for (int i = 0; i < b.length; i++) {
                b[i] = (byte) Integer.parseInt(hex.substring(2 * i, 2 * i + 2), 16);
            }
            return new String(b, "UTF-8");
        } catch (Throwable t) {
            return null;
        }
    }

    /** Open a phone notification via OpenNotifActivity directly on an Offstage VirtualDisplay. */
    static void openNotifOnDisplay(int displayId, String keyHex) {
        if (displayId < 0 || keyHex == null || !keyHex.matches("[0-9a-fA-F]{2,2048}")) return;
        String decoded = decodeHexUtf8(keyHex);
        if (decoded != null && decoded.startsWith("dw|")) {
            String[] parts = decoded.split("\\|", 4);
            if (parts.length == 3 && parts[1].matches("[A-Za-z0-9._]{1,256}")
                    && parts[2].length() == 32 && parts[2].startsWith(DWM_PREFIX)
                    && parts[2].matches("[0-9a-f]{32}")) {
                int rootId = (int) Long.parseLong(parts[2].substring(16), 16);
                moveTaskToDisplay(displayId, parts[1], rootId);
                return;
            }
        }
        try {
            java.lang.Process p = Runtime.getRuntime().exec(new String[]{
                    "am", "start", "--display", String.valueOf(displayId),
                    "-f", "0x10800000",
                    "-n", "com.gbos.cast/.OpenNotifActivity",
                    "--es", "keyhex", keyHex
            });
            p.waitFor();
            System.out.println("VSCREEN opened notification on display " + displayId);
        } catch (Throwable t) {
            System.out.println("VSCREEN openNotif on display " + displayId + " failed: " + t);
        }
    }
}
