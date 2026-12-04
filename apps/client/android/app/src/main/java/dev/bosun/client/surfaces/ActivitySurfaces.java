package dev.bosun.client.surfaces;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import java.util.Map;
import org.json.JSONObject;

/** Shared, process-local state for the host notification and Glance provider. */
public final class ActivitySurfaces {
    static final String EXPIRE = "dev.bosun.client.surfaces.EXPIRE";
    static final String DISMISS = "dev.bosun.client.surfaces.DISMISS";
    private static final long MAX_AGE = 5 * 60_000;

    private static String account;
    private static int session;
    private static int activityId = (int) SystemClock.elapsedRealtime();
    private static boolean shown;
    private static boolean dismissed;
    private static boolean enabled;
    private static boolean showContent;
    private static boolean requestPromotion;
    private static boolean restoreBlocked;
    private static Lease local;
    private static Lease remote;

    private ActivitySurfaces() {}

    private static final class Lease {
        final ActivitySnapshot snapshot;
        final long deadline;

        Lease(ActivitySnapshot snapshot) {
            this.snapshot = snapshot;
            this.deadline = SystemClock.elapsedRealtime() + Math.min(MAX_AGE, snapshot.expiresAt - System.currentTimeMillis());
        }

        long remaining() {
            return Math.min(deadline - SystemClock.elapsedRealtime(), snapshot.expiresAt - System.currentTimeMillis());
        }
    }

    /** Called by the embedded app over its private NSH host channel. */
    public static synchronized Object execute(Context context, Object data) {
        if (!(data instanceof Map)) throw invalid();
        Map<?, ?> command = (Map<?, ?>) data;
        Object operation = command.get("command");
        if ("start".equals(operation)) {
            Object identity = command.get("account");
            if (!(identity instanceof String) || ((String) identity).isEmpty()) throw invalid();
            setPreferences(command.get("preferences"));
            return start(context, (String) identity);
        }
        Object expectedSession = command.get("session");
        if (account == null || !(expectedSession instanceof Number) || ((Number) expectedSession).doubleValue() != session) return null;
        if ("clear".equals(operation)) {
            account = null;
            restoreBlocked = true;
            enabled = false;
            showContent = false;
            requestPromotion = false;
            local = null;
            remote = null;
        } else if ("disconnect".equals(operation)) {
            local = null;
        } else if ("preferences".equals(operation)) {
            boolean previousEnabled = enabled;
            boolean previousContent = showContent;
            boolean previousPromotion = requestPromotion;
            setPreferences(command.get("preferences"));
            if (!enabled) {
                local = null;
                remote = null;
            }
            if (enabled == previousEnabled && showContent == previousContent && requestPromotion == previousPromotion) return null;
        } else if ("publish".equals(operation)) {
            if (!enabled) return null;
            Object snapshot = command.get("snapshot");
            if (!(snapshot instanceof Map)) throw invalid();
            Lease projection = new Lease(ActivitySnapshot.fromJson(new JSONObject((Map<?, ?>) snapshot)));
            if (projection.remaining() <= 0) return null;
            local = projection;
        } else throw invalid();
        update(context);
        return null;
    }

    /** Bootstrap a cold process from the caller's verified, Keystore-backed enrollment only. */
    public static synchronized int restoreVerifiedAccount(
            Context context, String verifiedAccount, boolean optedIn, boolean content, boolean promotion) {
        if (!optedIn || verifiedAccount == null || verifiedAccount.isEmpty()) return 0;
        if (account != null) return account.equals(verifiedAccount) && enabled ? session : 0;
        if (restoreBlocked) return 0;
        enabled = true;
        showContent = content;
        requestPromotion = promotion;
        return start(context, verifiedAccount);
    }

    /** Only call after decrypting and authenticating the remote projection for this account. */
    public static synchronized void publishVerifiedRemote(Context context, String verifiedAccount, int expectedSession, ActivitySnapshot snapshot) {
        if (!enabled || account == null || !account.equals(verifiedAccount) || expectedSession != session) return;
        Lease candidate = snapshot == null ? null : new Lease(snapshot);
        if (candidate != null && candidate.remaining() <= 0) return;
        remote = candidate;
        update(context);
    }

    public static synchronized boolean isRemoteLeaseCurrent(String verifiedAccount, int expectedSession) {
        return enabled && account != null && account.equals(verifiedAccount) && expectedSession == session;
    }

    private static int start(Context context, String verifiedAccount) {
        account = verifiedAccount;
        local = null;
        remote = null;
        dismissed = false;
        shown = false;
        session = session == Integer.MAX_VALUE ? 1 : session + 1;
        update(context);
        return session;
    }

    static synchronized ActivitySnapshot widgetSnapshot() {
        Lease current = current();
        if (current == null || !current.snapshot.active()) return null;
        return showContent ? current.snapshot : current.snapshot.withoutTitles();
    }

    static synchronized void expire(Context context) {
        update(context);
    }

    static synchronized void dismiss(Context context, int id) {
        if (!shown || id != activityId) return;
        dismissed = true;
        ProgressNotification.cancel(context);
    }

    private static Lease current() {
        if (local != null && local.remaining() <= 0) local = null;
        if (remote != null && remote.remaining() <= 0) remote = null;
        return local != null ? local : remote;
    }

    private static void update(Context context) {
        Lease current = current();
        if (current != null && current.snapshot.active()) {
            if (!shown) {
                shown = true;
                activityId++;
            }
            long remaining = current.remaining();
            if (!dismissed && remaining > 0) {
                ProgressNotification.show(context, current.snapshot.withoutTitles(), remaining, requestPromotion, signal(context, DISMISS, activityId));
            }
        } else {
            ProgressNotification.cancel(context);
            shown = false;
            dismissed = false;
        }
        ActivityWidgetData.refresh(context);
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        PendingIntent expiry = signal(context, EXPIRE, 0);
        long left = Math.min(local == null ? Long.MAX_VALUE : local.remaining(), remote == null ? Long.MAX_VALUE : remote.remaining());
        if (left == Long.MAX_VALUE) alarms.cancel(expiry);
        else alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + Math.max(0, left), expiry);
    }

    private static PendingIntent signal(Context context, String action, int id) {
        Intent intent = new Intent(context, ActivitySurfaceReceiver.class).setAction(action).putExtra("activityId", id);
        return PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_IMMUTABLE);
    }

    private static void setPreferences(Object value) {
        if (!(value instanceof Map)) throw invalid();
        Map<?, ?> preferences = (Map<?, ?>) value;
        if (!(preferences.get("enabled") instanceof Boolean)) throw invalid();
        enabled = Boolean.TRUE.equals(preferences.get("enabled"));
        showContent = Boolean.TRUE.equals(preferences.get("showContent"));
        requestPromotion = Boolean.TRUE.equals(preferences.get("requestPromotion"));
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid Android activity command");
    }
}
