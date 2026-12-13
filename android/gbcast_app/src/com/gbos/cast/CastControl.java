package com.gbos.cast;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.provider.Settings;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Starting and stopping the cast without any screen of ours. The phone helper (gb-touch.jar) does the casting, so we ask
 * it directly over loopback; the laptop is only needed to start the helper again after a phone reboot. FOUND 2026-12-04:
 * with every control going through the laptop, "off" did nothing while the laptop slept, although the tile showed Off.
 * All methods here block: never call them on the main thread.
 */
final class CastControl {
    private CastControl() {}

    /**
     * One command to the helper ("cast status", "cast start", ...). Its reply line, or null if there is no helper to
     * answer, this phone is not paired, or the helper refused. The helper sends a nonce and we answer with an HMAC under
     * the pairing's link secret, so the secret itself never goes to whatever is listening on the port.
     */
    static String helper(Context c, String cmd) {
        String reply = helperRaw(c, cmd, 6000);
        return reply != null && reply.startsWith("cast ") ? reply : null;
    }

    /** Send a desktop window/task command ("desktop tasks <d>", "desktop focus <d> <id>", ...) over local HMAC. */
    static String helperDesktop(Context c, String cmd) {
        String reply = helperRaw(c, cmd, 1500);
        return reply != null && reply.startsWith("desktop ") ? reply : null;
    }

    /** Query Display 0's topmost root task ("d0top <tid> <type> <pkg> <comp> <lastActive>" or "d0top none"). */
    static String helperD0Top(Context c) {
        String reply = helperRaw(c, "d0top", 1000);
        return reply != null && reply.startsWith("d0top ") ? reply : null;
    }

    private static String helperRaw(Context c, String cmd, int timeoutMs) {
        String secret = c.getSharedPreferences(Link.PREFS, Context.MODE_PRIVATE).getString("secret", "");
        if (secret.isEmpty()) return null;
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(InetAddress.getLoopbackAddress(), Discovery.HELPER_PORT), 500);
            s.setSoTimeout(timeoutMs);
            s.getOutputStream().write("local\n".getBytes(StandardCharsets.US_ASCII));
            BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
            String hello = in.readLine();
            if (hello == null || !hello.matches("nonce [0-9a-f]{32}")) return null;
            Mac m = Mac.getInstance("HmacSHA256");
            m.init(new SecretKeySpec(secret.getBytes(StandardCharsets.US_ASCII), "HmacSHA256"));
            StringBuilder mac = new StringBuilder(64);
            for (byte b : m.doFinal(("gbos-local-v1|" + hello.substring(6) + "|" + cmd).getBytes(StandardCharsets.US_ASCII)))
                mac.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            s.getOutputStream().write((cmd + " " + mac + "\n").getBytes(StandardCharsets.US_ASCII));
            String reply = in.readLine();
            return reply != null ? reply.trim() : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** Whether anything listens where the helper does. */
    private static boolean helperListening() {
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(InetAddress.getLoopbackAddress(), Discovery.HELPER_PORT), 500);
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** The laptop address in a status line, saved as the app's target so the next thing we send goes there. */
    private static String adoptHost(Context c, String status) {
        for (String f : status.split(" ")) {
            if (f.startsWith("host=") && f.substring(5).matches("[0-9a-fA-F:.]{2,45}")) {
                Discovery.save(c, f.substring(5), CaptureService.port(c));
                return f.substring(5);
            }
        }
        return null;
    }

    /**
     * Start casting. Null when it started, else a reason short enough for a tile. {@code rearming} runs if the helper
     * has to be started through the laptop first, which takes a while.
     */
    static String start(Context c, Runnable rearming) {
        String local = helper(c, "cast start");
        if (local != null) {
            if (!local.contains("enabled=true")) return "Laptop not found";
            adoptHost(c, local);
            return null;
        }
        // No helper (the phone rebooted): only the laptop can start one.
        String rep = MainActivity.askLaptop(c, "CAST_START", 4000);
        if (rep.startsWith("SHELL_CAST")) return null;
        if (!"NO_SHELL_CAST".equals(rep)) return Link.paired(c) ? "Laptop offline" : "Not paired";
        rearming.run();
        if (!rearm(c, CaptureService.host(c))) return "Needs re-arm: hold";
        rep = MainActivity.askLaptop(c, "CAST_START", 4000);
        return rep.startsWith("SHELL_CAST") ? null : "Couldn't start: hold";
    }

    /** Stop casting. True once nothing is casting. Works with the laptop asleep or on another network. */
    static boolean stop(Context c) {
        String local = helper(c, "cast stop");
        if (local != null) {
            // Let the laptop tidy up too, if it is there. One try at the address the helper holds, no searching.
            String host = adoptHost(c, local);
            if (host != null) MainActivity.askRearm(c, host, "CAST_STOP", 2000);
            return local.contains("enabled=false");
        }
        if (MainActivity.askLaptop(c, "CAST_STOP", 3000).startsWith("SHELL_CAST")) return true;
        return !helperListening();
    }

    /**
     * Have the laptop start the helper again, switching wireless debugging on for it if needed (the laptop switches it
     * off again when it is done; we do if it fails). True if the helper is armed.
     */
    static boolean rearm(Context c, String host) {
        if (c.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) != PackageManager.PERMISSION_GRANTED)
            return false;
        boolean weEnabled = false;
        boolean armed = false;
        try {
            if (Settings.Global.getInt(c.getContentResolver(), "adb_wifi_enabled", 0) != 1) {
                Settings.Global.putInt(c.getContentResolver(), "adb_wifi_enabled", 1);
                weEnabled = true;
                Thread.sleep(1500);     // let adbd bind before the laptop scans for it
            }
            String rep = MainActivity.askRearm(c, host, "REARM", 90000);
            armed = rep.startsWith("OK") || rep.startsWith("ALREADY_ARMED");
        } catch (Exception ignored) {
        }
        if (!armed && weEnabled) {
            try { Settings.Global.putInt(c.getContentResolver(), "adb_wifi_enabled", 0); }
            catch (Exception ignored) { }
        }
        return armed;
    }
}
