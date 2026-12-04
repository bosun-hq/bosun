package dev.bosun.client.surfaces;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;

final class ProgressNotification {
    private static final String CHANNEL = "bosun.progress";
    private static final int ID = 0x425350;
    // AndroidX NotificationCompat uses this key on Android 16. The SDK constant is public from 36.1.
    private static final String REQUEST_PROMOTION = "android.requestPromotedOngoing";

    private ProgressNotification() {}

    static void show(Context context, ActivitySnapshot activity, long remaining, boolean promote, PendingIntent dismissal) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return;
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Bosun progress", NotificationManager.IMPORTANCE_LOW));
        int icon = context.getApplicationInfo().icon;
        if (icon == 0) icon = android.R.drawable.stat_notify_sync;
        CharSequence appName = context.getApplicationInfo().loadLabel(context.getPackageManager());
        Notification.Builder builder = new Notification.Builder(context, CHANNEL)
                .setContentTitle(appName)
                .setSmallIcon(icon)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setShowWhen(false)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setTimeoutAfter(remaining)
                .setDeleteIntent(dismissal);
        String link = ActivityLinks.reviewLink(activity);
        if (link == null && !activity.rows.isEmpty()) link = activity.rows.get(0).link;
        builder.setContentIntent(ActivityLinks.pendingIntent(context, link));
        if (Build.VERSION.SDK_INT >= 36 && promote) {
            Bundle extras = new Bundle();
            extras.putBoolean(REQUEST_PROMOTION, true);
            builder.addExtras(extras).setStyle(new Notification.ProgressStyle().setProgressIndeterminate(true));
        } else builder.setProgress(0, 0, true);
        try {
            manager.notify(ID, builder.build());
        } catch (SecurityException ignored) {
            // Android notification permission can change between the check and notify().
        }
    }

    static void cancel(Context context) {
        context.getSystemService(NotificationManager.class).cancel(ID);
    }
}
