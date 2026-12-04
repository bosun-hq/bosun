package dev.bosun.client.surfaces;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Private receiver for expiry and system notification dismissal. */
public final class ActivitySurfaceReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (ActivitySurfaces.EXPIRE.equals(intent.getAction())) ActivitySurfaces.expire(context);
        if (ActivitySurfaces.DISMISS.equals(intent.getAction())) ActivitySurfaces.dismiss(context, intent.getIntExtra("activityId", -1));
    }
}
