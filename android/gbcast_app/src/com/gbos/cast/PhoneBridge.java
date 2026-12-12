package com.gbos.cast;

import android.app.ActivityOptions;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.Person;
import android.app.RemoteInput;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Parcelable;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * This phone's notifications on every paired, reachable PC, kept in sync both ways (host side: gb-phone-bridge.py).
 *
 * Holds one TLS connection per active PC on TCP 8093. After "GBPHONE1 <token>" / "OK" both sides exchange JSON
 * lines: the phone sends every posted / removed notification plus a snapshot after each connect, and any PC can send
 * "dismiss" (clears here and thus on the other PCs too), "reply", "mediactl", "callctl" (answer / decline / hang up
 * a call through its own notification's buttons), or "dwctl" (phone widgets on the PC's desktop, see DeskWidgets).
 */
final class PhoneBridge {
    private static final String TAG = "GBPhoneBridge";
    static final int PORT = 8093;
    private static final int TEXT_MAX = 2000;

    private static PhoneBridge instance;

    private final NotificationListenerService listener;
    private final ConcurrentHashMap<String, PeerLink> peers = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, String> iconCache = new ConcurrentHashMap<>();
    private volatile boolean running = true;

    private final PhoneMedia media;
    private final DeskWidgets desk;

    private PhoneBridge(NotificationListenerService l) {
        listener = l;
        media = new PhoneMedia(l, this::broadcast);
        desk = new DeskWidgets(l, this::sendToPc, this::connectedPcs);
    }

    static synchronized void start(NotificationListenerService l) {
        if (instance != null) instance.stop();
        instance = new PhoneBridge(l);
        instance.media.start();
        instance.desk.start();
        LinkService.start(l);
        Thread t = new Thread(instance::supervise, "gb-phone-bridge-sup");
        t.setDaemon(true);
        t.start();
    }

    static synchronized void shutdown() {
        if (instance != null) {
            LinkService.stop(instance.listener);
            instance.stop();
        }
        instance = null;
    }

    static void posted(StatusBarNotification sbn) {
        PhoneBridge b = instance;
        if (b != null) b.broadcastNotif(sbn);
    }

    static void removed(StatusBarNotification sbn) {
        PhoneBridge b = instance;
        if (b == null || sbn == null) return;
        try {
            b.broadcast(new JSONObject().put("t", "removed").put("key", sbn.getKey()));
        } catch (Exception ignored) {
        }
    }

    private void stop() {
        running = false;
        media.stop();
        desk.stop();
        for (PeerLink p : peers.values()) p.stop();
        peers.clear();
    }

    private void broadcast(JSONObject o) {
        String s = o.toString();
        for (PeerLink p : peers.values()) p.offer(s);
    }

    /** To one paired PC only, by its certificate fingerprint ("": every PC); desk widgets belong to one PC. */
    private void sendToPc(String pin, JSONObject o) {
        String s = o.toString();
        for (PeerLink p : peers.values()) if (pin.isEmpty() || pin.equals(p.pin)) p.offer(s);
    }

    private java.util.List<String> connectedPcs() {
        java.util.List<String> r = new java.util.ArrayList<>();
        for (PeerLink p : peers.values()) if (p.sock != null && !p.pin.isEmpty()) r.add(p.pin);
        return r;
    }

    // ---- what we send

    private String iconBase64(String pkg) {
        if (pkg == null || pkg.isEmpty()) return null;
        String cached = iconCache.get(pkg);
        if (cached != null) return cached;
        try {
            byte[] png = AppSync.render(listener.getPackageManager().getApplicationIcon(pkg));
            if (png != null) {
                String b64 = Base64.encodeToString(png, Base64.NO_WRAP);
                iconCache.put(pkg, b64);
                return b64;
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private JSONObject buildNotifJson(StatusBarNotification sbn) {
        if (sbn == null) return null;
        Notification n = sbn.getNotification();
        if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return null;
        try {
            String pkg = sbn.getPackageName();
            Bundle x = n.extras;
            CharSequence title = x.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE);
            if (title == null) title = x.getCharSequence(Notification.EXTRA_TITLE);
            CharSequence text = lastMessage(x);
            if (text == null) text = x.getCharSequence(Notification.EXTRA_BIG_TEXT);
            if (text == null) text = x.getCharSequence(Notification.EXTRA_TEXT);
            JSONObject o = new JSONObject()
                    .put("t", "notif").put("key", sbn.getKey()).put("pkg", pkg).put("app", label(pkg))
                    .put("title", clip(title)).put("text", clip(text))
                    .put("reply", replyAction(n) != null)
                    .put("silent", isSilent(sbn))
                    .put("ongoing", (n.flags & Notification.FLAG_ONGOING_EVENT) != 0);
            JSONObject call = callInfo(x);
            if (call != null) o.put("call", call);
            return o;
        } catch (Exception e) {
            Log.w(TAG, "notif " + sbn.getKey() + ": " + e);
            return null;
        }
    }

    private void enqueueNotifForPeer(PeerLink p, StatusBarNotification sbn, JSONObject payload, String b64Icon) {
        String pkg = sbn.getPackageName();
        if (b64Icon != null && p.markIconSent(pkg)) {
            try {
                p.offer(new JSONObject().put("t", "icon").put("pkg", pkg).put("png", b64Icon).toString());
            } catch (Exception ignored) {
            }
        }
        p.offer(payload.toString());
    }

    /** Group summaries repeat their children, so they're skipped; everything else goes (the laptop applies the blocklist). */
    private void broadcastNotif(StatusBarNotification sbn) {
        JSONObject payload = buildNotifJson(sbn);
        if (payload == null) return;
        String pkg = sbn.getPackageName();
        String b64Icon = iconBase64(pkg);
        for (PeerLink p : peers.values()) {
            enqueueNotifForPeer(p, sbn, payload, b64Icon);
        }
    }

    /**
     * A call notification (Notification.CallStyle: the phone app's, and VoIP apps' that use it): what kind of call and
     * which of its buttons exist, so a PC can offer them. Null for anything else.
     */
    private static JSONObject callInfo(Bundle x) throws Exception {
        int type = x.getInt(Notification.EXTRA_CALL_TYPE, 0);
        if (type == 0) return null;
        String kind = type == Notification.CallStyle.CALL_TYPE_INCOMING ? "incoming"
                : type == Notification.CallStyle.CALL_TYPE_ONGOING ? "ongoing"
                : type == Notification.CallStyle.CALL_TYPE_SCREENING ? "screening" : "other";
        Person who = x.getParcelable(Notification.EXTRA_CALL_PERSON, Person.class);
        return new JSONObject().put("type", kind)
                .put("caller", who != null && who.getName() != null ? clip(who.getName()) : "")
                .put("answer", callIntent(x, Notification.EXTRA_ANSWER_INTENT) != null)
                .put("decline", callIntent(x, Notification.EXTRA_DECLINE_INTENT) != null)
                .put("hangup", callIntent(x, Notification.EXTRA_HANG_UP_INTENT) != null);
    }

    private static PendingIntent callIntent(Bundle x, String extra) {
        try {
            return x.getParcelable(extra, PendingIntent.class);
        } catch (Exception e) {
            return null;
        }
    }

    private static CharSequence lastMessage(Bundle x) {
        Parcelable[] msgs = x.getParcelableArray(Notification.EXTRA_MESSAGES, Parcelable.class);
        if (msgs == null || msgs.length == 0) return null;
        Object last = msgs[msgs.length - 1];
        if (!(last instanceof Bundle)) return null;
        Bundle m = (Bundle) last;
        CharSequence body = m.getCharSequence("text");
        CharSequence sender = m.getCharSequence("sender");
        return sender != null && body != null ? sender + ": " + body : body;
    }

    private boolean isSilent(StatusBarNotification sbn) {
        try {
            NotificationListenerService.Ranking r = new NotificationListenerService.Ranking();
            if (listener.getCurrentRanking().getRanking(sbn.getKey(), r)) {
                return r.getImportance() <= android.app.NotificationManager.IMPORTANCE_LOW;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private String label(String pkg) {
        try {
            PackageManager pm = listener.getPackageManager();
            return pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString();
        } catch (Exception e) {
            return pkg;
        }
    }

    private static String clip(CharSequence s) {
        if (s == null) return "";
        String v = s.toString();
        return v.length() > TEXT_MAX ? v.substring(0, TEXT_MAX) + "…" : v;
    }

    // ---- what we receive

    private static Notification.Action replyAction(Notification n) {
        if (n.actions == null) return null;
        for (Notification.Action a : n.actions) {
            RemoteInput[] ri = a.getRemoteInputs();
            if (ri == null) continue;
            for (RemoteInput r : ri) if (r.getAllowFreeFormInput()) return a;
        }
        return null;
    }

    private void handle(JSONObject m, PeerLink from) {
        String t = m.optString("t"), key = m.optString("key");
        if ("dismiss".equals(t) && !key.isEmpty()) {
            try {
                listener.cancelNotification(key);   // also clears other paired PCs via onNotificationRemoved
            } catch (Exception e) {
                Log.w(TAG, "dismiss " + key + ": " + e);
            }
        } else if ("reply".equals(t) && !key.isEmpty()) {
            reply(key, m.optString("text"));
        } else if ("mediactl".equals(t)) {
            media.control(m.optString("cmd"));
        } else if ("callctl".equals(t) && !key.isEmpty()) {
            callControl(key, m.optString("action"));
        } else if ("dwctl".equals(t)) {
            if (!from.pin.isEmpty()) desk.handle(m, from.pin, o -> from.offer(o.toString()));
        }
    }

    /**
     * Press a call notification's own Answer / Decline / Hang up button, exactly as the shade would. A ringing call
     * offers Decline, a live one Hang up; either stands in for the other.
     */
    private void callControl(String key, String action) {
        try {
            StatusBarNotification[] found = listener.getActiveNotifications(new String[]{key});
            if (found == null || found.length == 0) {
                Log.i(TAG, "callctl: notification gone " + key);
                return;
            }
            Bundle x = found[0].getNotification().extras;
            PendingIntent pi = null;
            if ("answer".equals(action)) {
                pi = callIntent(x, Notification.EXTRA_ANSWER_INTENT);
            } else if ("decline".equals(action) || "hangup".equals(action)) {
                boolean decline = "decline".equals(action);
                pi = callIntent(x, decline ? Notification.EXTRA_DECLINE_INTENT : Notification.EXTRA_HANG_UP_INTENT);
                if (pi == null)
                    pi = callIntent(x, decline ? Notification.EXTRA_HANG_UP_INTENT : Notification.EXTRA_DECLINE_INTENT);
            }
            if (pi == null) {
                Log.i(TAG, "callctl: no " + action + " button on " + key);
                return;
            }
            // the phone app may answer by bringing up its in-call screen: let that start from here
            Bundle opts = ActivityOptions.makeBasic().setPendingIntentBackgroundActivityStartMode(
                    ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED).toBundle();
            pi.send(listener, 0, null, null, null, null, opts);
            Log.i(TAG, "callctl " + action + " sent to " + found[0].getPackageName());
        } catch (PendingIntent.CanceledException e) {
            Log.w(TAG, "callctl: button cancelled " + key);
        } catch (Exception e) {
            Log.w(TAG, "callctl " + key + ": " + e);
        }
    }

    private void reply(String key, String text) {
        if (text == null || text.isEmpty()) return;
        try {
            StatusBarNotification[] found = listener.getActiveNotifications(new String[]{key});
            if (found == null || found.length == 0) {
                Log.i(TAG, "reply: notification gone " + key);
                return;
            }
            Notification.Action a = replyAction(found[0].getNotification());
            if (a == null) {
                Log.i(TAG, "reply: no reply action on " + key);
                return;
            }
            RemoteInput[] inputs = a.getRemoteInputs();
            Bundle results = new Bundle();
            for (RemoteInput r : inputs) if (r.getAllowFreeFormInput()) results.putCharSequence(r.getResultKey(), text);
            Intent fill = new Intent().addFlags(Intent.FLAG_RECEIVER_FOREGROUND);
            RemoteInput.addResultsToIntent(inputs, fill, results);
            RemoteInput.setResultsSource(fill, RemoteInput.SOURCE_FREE_FORM_INPUT);
            a.actionIntent.send(listener, 0, fill);
            Log.i(TAG, "reply sent to " + found[0].getPackageName());
        } catch (PendingIntent.CanceledException e) {
            Log.w(TAG, "reply: action cancelled " + key);
        } catch (Exception e) {
            Log.w(TAG, "reply " + key + ": " + e);
        }
    }

    // ---- multi-PC fanout

    private void supervise() {
        while (running) {
            try {
                LinkedHashSet<String> want = new LinkedHashSet<>(Discovery.allFromHelper());
                String primary = CaptureService.host(listener);
                if (primary != null && !primary.isEmpty()) want.add(primary);

                for (String host : want) {
                    PeerLink existing = peers.get(host);
                    if (existing == null) {
                        PeerLink created = new PeerLink(host);
                        if (peers.putIfAbsent(host, created) == null) created.start();
                    }
                }

                for (Map.Entry<String, PeerLink> e : peers.entrySet()) {
                    PeerLink p = e.getValue();
                    if (!want.contains(e.getKey()) && p.sock == null && p.fails >= 2) {
                        if (peers.remove(e.getKey(), p)) p.stop();
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "supervise: " + e);
            }
            sleep(10_000);
        }
    }

    private final class PeerLink {
        final String host;
        final LinkedBlockingQueue<String> out = new LinkedBlockingQueue<>(500);
        final Set<String> iconsSent = new HashSet<>();
        volatile boolean alive = true;
        volatile Socket sock;
        volatile int fails;
        /** Which paired PC this is (its certificate fingerprint), once connected. */
        volatile String pin = "";

        PeerLink(String host) {
            this.host = host;
        }

        void start() {
            Thread t = new Thread(this::run, "gb-phone-bridge-" + host);
            t.setDaemon(true);
            t.start();
        }

        void stop() {
            alive = false;
            Socket s = sock;
            if (s != null) {
                try { s.close(); } catch (Exception ignored) { }
            }
        }

        void offer(String line) {
            // A PC that is not connected gets nothing queued: on connecting the queue is cleared and it gets a fresh
            // snapshot anyway (notifications, its widgets' pictures), so saving lines for it only costs memory.
            if (sock == null) return;
            if (!out.offer(line)) {         // a slow PC: drop the oldest
                out.poll();
                out.offer(line);
            }
        }

        boolean markIconSent(String pkg) {
            synchronized (iconsSent) {
                return iconsSent.add(pkg);
            }
        }

        void clearIconsSent() {
            synchronized (iconsSent) {
                iconsSent.clear();
            }
        }

        private void run() {
            long backoff = 2000;
            while (running && alive) {
                try (Socket s = Link.connect(listener, host, PORT, 3000)) {
                    s.setSoTimeout(20_000);              // the PCs heartbeat every 5 s (older ones every 2 s)
                    sock = s;
                    pin = Link.peerPin(s);
                    OutputStream o = s.getOutputStream();
                    BufferedReader in = new BufferedReader(
                            new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
                    o.write(("GBPHONE1 " + CaptureService.INPUT_TOKEN + "\n").getBytes(StandardCharsets.UTF_8));
                    o.flush();
                    if (!"OK".equals(in.readLine())) throw new java.io.IOException("refused");
                    Log.i(TAG, "connected to " + host);
                    backoff = 2000;
                    fails = 0;
                    clearIconsSent();
                    out.clear();
                    sendSnapshotTo(this);
                    media.resend();
                    if (host.equals(CaptureService.host(listener))) {
                        AppSync.pushIfStale(listener);
                    }
                    Thread reader = new Thread(() -> readLoop(in, s, this), "gb-phone-bridge-in-" + host);
                    reader.setDaemon(true);
                    reader.start();
                    long lastBeat = 0;
                    while (running && alive && !s.isClosed()) {
                        String line = out.poll(500, TimeUnit.MILLISECONDS);
                        long now = System.currentTimeMillis();
                        // every 4 s: the PCs drop a phone that is silent for 10 s
                        if (line == null && now - lastBeat >= 4000) line = "{\"t\":\"hb\"}";
                        if (line == null) continue;
                        if (line.startsWith("{\"t\":\"hb\"")) lastBeat = now;
                        o.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                        o.flush();
                    }
                } catch (Exception e) {
                    if (running && alive) Log.i(TAG, "link to " + host + " ended: " + e.getMessage());
                    fails++;
                } finally {
                    sock = null;
                }
                if (running && alive && fails >= 2 && host.equals(CaptureService.host(listener))
                        && Discovery.relocate(listener, host) != null) {
                    fails = 0;
                    backoff = 2000;
                    continue;
                }
                if (running && alive) {
                    sleep(backoff);
                    backoff = Math.min(backoff * 2, 30_000);
                }
            }
        }
    }

    private void readLoop(BufferedReader in, Socket s, PeerLink from) {
        try {
            String line;
            while ((line = in.readLine()) != null) {
                try {
                    handle(new JSONObject(line), from);
                } catch (Exception ignored) {
                }
            }
        } catch (Exception ignored) {
        } finally {
            try { s.close(); } catch (Exception ignored) { }   // also ends the writer loop
        }
    }

    /** Every active notification, then the full key list so the laptop can drop what was cleared meanwhile. */
    private void sendSnapshotTo(PeerLink p) {
        try {
            StatusBarNotification[] all = listener.getActiveNotifications();
            JSONArray keys = new JSONArray();
            if (all != null) {
                for (StatusBarNotification sbn : all) {
                    JSONObject payload = buildNotifJson(sbn);
                    if (payload != null) {
                        enqueueNotifForPeer(p, sbn, payload, iconBase64(sbn.getPackageName()));
                    }
                    keys.put(sbn.getKey());
                }
            }
            p.offer(new JSONObject().put("t", "snapshot").put("keys", keys).toString());
            desk.connected(p.pin);
            for (JSONObject pic : desk.latestPictures(p.pin)) p.offer(pic.toString());
        } catch (Exception e) {
            Log.w(TAG, "snapshot: " + e);
        }
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }
}
