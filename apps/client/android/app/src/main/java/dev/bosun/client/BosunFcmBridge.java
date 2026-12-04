package dev.bosun.client;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.os.UserManager;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import dev.bosun.client.surfaces.ActivitySnapshot;
import dev.bosun.client.surfaces.ActivitySurfaces;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Account-scoped receiver authority and explicit Firebase registration. */
public final class BosunFcmBridge {
    private static final String SLOT = "dev.bosun.client.fcm.receiver.v1";
    private static final Pattern ACCOUNT = Pattern.compile("acc_[a-z2-7]{26}");
    private static final Pattern DEVICE = Pattern.compile("dev_[a-z2-7]{26}");
    private static final Pattern KEY = Pattern.compile("[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]");
    private static final Pattern TOKEN = Pattern.compile("[!-~]{1,2048}");
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final AtomicReference<Runnable> CHANGED = new AtomicReference<>();

    // Keep provider mutations in order even when the app clears its local scope during a fetch.
    private static Task<?> tokenJobs = Tasks.forResult(null);
    private static long generation;
    private static Scope pending;
    private static boolean suspended;
    private static String projectedAccount;
    private static int projectionLease;

    private record Scope(String account, String device) {
        boolean matches(JSONObject authority) {
            return authority != null && account.equals(authority.optString("account")) && device.equals(authority.optString("device"));
        }
    }

    public static Runnable onChanged(Runnable listener) {
        CHANGED.set(listener);
        return () -> CHANGED.compareAndSet(listener, null);
    }

    public static void changed() {
        Runnable listener = CHANGED.get();
        if (listener != null) listener.run();
    }

    public static void execute(Context context, Object data, Consumer<Object> resolve, Consumer<String> reject) {
        Context application = context.getApplicationContext();
        WORKER.execute(() -> {
            try {
                if (!(data instanceof Map)) throw invalid();
                Map<?, ?> command = (Map<?, ?>) data;
                Scope scope = new Scope(string(command.get("account"), ACCOUNT), string(command.get("device"), DEVICE));
                if ("clear".equals(command.get("command"))) {
                    clear(application, scope);
                    resolve.accept(null);
                } else if ("configure".equals(command.get("command"))) {
                    configure(application, scope, command, resolve, reject);
                } else throw invalid();
            } catch (Exception | LinkageError ignored) {
                reject.accept("Android push is unavailable");
            }
        });
    }

    private static synchronized void configure(Context context, Scope scope, Map<?, ?> command,
            Consumer<Object> resolve, Consumer<String> reject) throws Exception {
        FirebaseMessaging messaging = messaging(context);
        if (messaging == null || !unlocked(context)) {
            resolve.accept(null);
            return;
        }
        boolean notices = bool(command, "notices");
        boolean activity = bool(command, "activity");
        if (!notices && !activity) {
            clear(context, scope);
            resolve.accept(null);
            return;
        }
        JSONObject stored = read(context);
        boolean sameScope = !suspended && scope.matches(stored);
        long ticket = ++generation;
        pending = null;
        if (!sameScope) removeAuthority(context);

        JSONObject authority = new JSONObject()
                .put("account", scope.account()).put("device", scope.device())
                .put("notices", notices).put("activity", activity)
                .put("showContent", bool(command, "showContent"))
                .put("requestPromotion", bool(command, "requestPromotion"));
        if (sameScope) authority.put("notBefore", stored.getLong("notBefore"));
        JSONObject old = sameScope && stored.has("secret") ? stored : null;
        if (activity || old != null) {
            JSONObject keys = old == null ? new JSONObject(BosunFcmCrypto.nativeGenerateKey()) : old;
            authority.put("secret", string(keys.get("secret"), KEY));
            authority.put("key", string(keys.get("key"), KEY));
            authority.put("writers", writers(command.get("writers")));
            authority.put("receiver", old == null ? JSONObject.NULL : old.opt("receiver"));
        }
        if (sameScope) {
            if (!notices) BosunFcmNotices.clear(context);
            if (!activity) clearProjection(context);
            // Keep the receiver state current even when the provider token fetch fails.
            boolean changed = !authority.toString().equals(stored.toString());
            if (changed) write(context, authority);
            if (changed || !ActivitySurfaces.isRemoteLeaseCurrent(scope.account(), projectionLease)) {
                reproject(context, authority, null);
            }
        }

        pending = scope;
        Task<String> request = tokenJobs.continueWithTask(WORKER, ignored -> {
            if (!current(ticket)) return Tasks.forResult(null);
            if (sameScope) return messaging.getToken();
            // No durable owner means old provider deliveries cannot be attributed to the new owner.
            return messaging.deleteToken().onSuccessTask(WORKER,
                    deleted -> current(ticket) ? messaging.getToken() : Tasks.forResult(null));
        });
        tokenJobs = request;
        request.addOnCompleteListener(WORKER, result -> finishConfigure(context, ticket, sameScope,
                authority, result, resolve, reject));
    }

    private static synchronized boolean current(long ticket) { return ticket == generation; }

    private static synchronized void finishConfigure(Context context, long ticket, boolean sameScope,
            JSONObject authority, Task<String> result, Consumer<Object> resolve, Consumer<String> reject) {
        if (!current(ticket)) { resolve.accept(null); return; }
        pending = null;
        String token = result.isSuccessful() ? result.getResult() : null;
        if (token == null || !TOKEN.matcher(token).matches()) { resolve.accept(null); return; }
        try {
            if (!sameScope) {
                authority.put("notBefore", System.currentTimeMillis());
                write(context, authority);
            }
            suspended = false;
            Map<String, Object> registration = new HashMap<>();
            registration.put("token", token);
            registration.put("key", authority.optBoolean("activity") ? authority.opt("key") : null);
            resolve.accept(registration);
        } catch (Exception ignored) {
            reject.accept("Android push is unavailable");
        }
    }

    private static synchronized void clear(Context context, Scope scope) throws Exception {
        if (!unlocked(context)) throw invalid();
        JSONObject stored = read(context);
        if (!scope.matches(stored) && !scope.equals(pending)) return;
        generation++;
        pending = null;
        removeAuthority(context);
        FirebaseMessaging messaging = messaging(context);
        if (messaging != null) tokenJobs = tokenJobs.continueWithTask(WORKER, ignored -> messaging.deleteToken());
    }

    private static void removeAuthority(Context context) throws Exception {
        suspended = true;
        BosunFcmNotices.clear(context);
        clearProjection(context);
        BosunCredentialStore.delete(context, SLOT);
    }

    static synchronized void receive(Context context, String kind, String sealed, long sentAt) {
        if (!unlocked(context) || suspended) return;
        try {
            JSONObject authority = read(context);
            if (authority == null) return;
            if (sentAt < authority.getLong("notBefore")) return;
            if (kind.equals("activity")) reproject(context, authority, sealed);
            else if (kind.equals("wake")) changed();
            else if (authority.optBoolean("notices")) BosunFcmNotices.show(context, kind);
        } catch (Exception | LinkageError ignored) {
            clearProjection(context);
        }
    }

    static void expire(Context context, Runnable finished) {
        WORKER.execute(() -> {
            try { receive(context, "activity", null, Long.MAX_VALUE); }
            finally { finished.run(); }
        });
    }

    private static void reproject(Context context, JSONObject authority, String sealed) throws Exception {
        if (!authority.optBoolean("activity")) return;
        String account = authority.getString("account");
        long now = System.currentTimeMillis();
        // The cryptographic verifier consumes a closed shape. Preferences and transport
        // activation timestamps are handled by the receiver and never enter that boundary.
        JSONObject verified = new JSONObject()
                .put("account", account).put("device", authority.get("device"))
                .put("secret", authority.get("secret")).put("key", authority.get("key"))
                .put("writers", authority.get("writers")).put("receiver", authority.get("receiver"));
        String received = BosunFcmCrypto.nativeReceive(verified.toString(), sealed, now);
        if (received == null) { clearProjection(context); return; }
        JSONObject result = new JSONObject(received);
        JSONObject snapshotValue = result.optJSONObject("snapshot");
        ActivitySnapshot snapshot = snapshotValue == null ? null : ActivitySnapshot.fromJson(snapshotValue);
        JSONObject state = result.getJSONObject("state");
        JSONObject before = authority.optJSONObject("receiver");
        if (before == null || !before.toString().equals(state.toString())) {
            authority.put("receiver", state);
            // The native state contains only sealed rows and their replay fences.
            write(context, authority);
        }
        int lease = ActivitySurfaces.restoreVerifiedAccount(context, account, true,
                authority.optBoolean("showContent"), authority.optBoolean("requestPromotion"));
        if (lease != 0) {
            ActivitySurfaces.publishVerifiedRemote(context, account, lease, snapshot);
            projectedAccount = account;
            projectionLease = lease;
        }
        alarm(context, snapshot == null ? 0 : snapshot.expiresAt - now);
    }

    private static void clearProjection(Context context) {
        if (projectedAccount != null) {
            ActivitySurfaces.publishVerifiedRemote(context, projectedAccount, projectionLease, null);
            projectedAccount = null;
            projectionLease = 0;
        }
        alarm(context, 0);
    }

    private static void alarm(Context context, long remaining) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms == null) return;
        Intent expiry = new Intent(context, BosunFcmExpiryReceiver.class);
        PendingIntent pendingExpiry = PendingIntent.getBroadcast(context, 0, expiry, PendingIntent.FLAG_IMMUTABLE);
        if (remaining > 0) alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + remaining, pendingExpiry);
        else alarms.cancel(pendingExpiry);
    }

    private static FirebaseMessaging messaging(Context context) {
        if (FirebaseApp.getApps(context).isEmpty()) return null;
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        // Runtime settings can override manifest defaults in restored SDK preferences.
        messaging.setAutoInitEnabled(false);
        messaging.setDeliveryMetricsExportToBigQuery(false);
        return messaging;
    }

    private static boolean unlocked(Context context) {
        UserManager user = context.getSystemService(UserManager.class);
        return user != null && user.isUserUnlocked();
    }

    private static JSONObject read(Context context) throws Exception {
        byte[] bytes = BosunCredentialStore.read(context, SLOT);
        if (bytes == null) return null;
        try { return new JSONObject(new String(bytes, StandardCharsets.UTF_8)); }
        finally { Arrays.fill(bytes, (byte) 0); }
    }

    private static void write(Context context, JSONObject authority) throws Exception {
        BosunCredentialStore.write(context, SLOT, authority.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static JSONObject writers(Object value) throws Exception {
        if (!(value instanceof Map)) throw invalid();
        Map<?, ?> supplied = (Map<?, ?>) value;
        if (supplied.size() > 2048) throw invalid();
        JSONObject writers = new JSONObject();
        for (Map.Entry<?, ?> writer : supplied.entrySet()) {
            writers.put(string(writer.getKey(), DEVICE), string(writer.getValue(), KEY));
        }
        return writers;
    }

    private static String string(Object value, Pattern pattern) {
        if (!(value instanceof String) || !pattern.matcher((String) value).matches()) throw invalid();
        return (String) value;
    }

    private static boolean bool(Map<?, ?> command, String key) {
        if (!(command.get(key) instanceof Boolean)) throw invalid();
        return (Boolean) command.get(key);
    }

    private static IllegalArgumentException invalid() { return new IllegalArgumentException("Invalid Android push command"); }

    private BosunFcmBridge() {}
}
