package dev.bosun.client;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import dev.bosun.client.surfaces.ActivityLinks;

final class BosunFcmNotices {
    private static final String CHANNEL = "bosun.notices";
    private static final String TAG = "bosun-fcm";

    private enum Notice {
        APPROVAL("approval", "A task needs your approval", null),
        TASK("task", "A task needs your attention", null),
        USAGE_LIMITED("usage_limited", "A thread paused at its usage limit", "bosun://usage"),
        USAGE_RESUMED("usage_resumed", "Usage reset, paused work continued", "bosun://usage"),
        USAGE_STOPPED("usage_stopped", "Auto-continue stopped", "bosun://usage");

        final String kind;
        final String text;
        final String link;

        Notice(String kind, String text, String link) {
            this.kind = kind;
            this.text = text;
            this.link = link;
        }
    }

    static boolean contains(String kind) { return notice(kind) != null; }

    static void show(Context context, String kind) {
        Notice notice = notice(kind);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (notice == null || manager == null || !manager.areNotificationsEnabled()) return;
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Bosun alerts", NotificationManager.IMPORTANCE_HIGH));
        int icon = context.getApplicationInfo().icon;
        if (icon == 0) icon = android.R.drawable.stat_notify_sync;
        Notification notification = new Notification.Builder(context, CHANNEL)
                .setSmallIcon(icon)
                .setContentTitle("Bosun")
                .setContentText(notice.text)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setContentIntent(ActivityLinks.pendingIntent(context, notice.link))
                .setAutoCancel(true)
                .build();
        try {
            manager.notify(TAG, notice.ordinal(), notification);
        } catch (SecurityException ignored) {
            // Android may change notification permission between the check and post.
        }
    }

    static void clear(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        for (Notice notice : Notice.values()) manager.cancel(TAG, notice.ordinal());
    }

    private static Notice notice(String kind) {
        for (Notice notice : Notice.values()) if (notice.kind.equals(kind)) return notice;
        return null;
    }

    private BosunFcmNotices() {}
}
