package dev.bosun.client.surfaces;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.os.UserManager;

/** Read on every Glance refresh. A null value means no verified, current activity. */
public final class ActivityWidgetData {
    private ActivityWidgetData() {}

    public static ActivitySnapshot current(Context context) {
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        UserManager user = context.getSystemService(UserManager.class);
        if (!user.isUserUnlocked() || keyguard.isKeyguardLocked() || keyguard.isDeviceLocked()) return null;
        return ActivitySurfaces.widgetSnapshot();
    }

    static void refresh(Context context) {
        AppWidgetManager widgets = AppWidgetManager.getInstance(context);
        for (AppWidgetProviderInfo provider : widgets.getInstalledProvidersForPackage(context.getPackageName(), null)) {
            int[] ids = widgets.getAppWidgetIds(provider.provider);
            if (ids.length == 0) continue;
            context.sendBroadcast(new Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE)
                    .setComponent(provider.provider)
                    .putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids));
        }
    }
}
