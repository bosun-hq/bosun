package dev.bosun.client;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Reprojects any remaining unexpired writers when the earliest sealed row expires. */
public final class BosunFcmExpiryReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        PendingResult result = goAsync();
        BosunFcmBridge.expire(context, result::finish);
    }
}
