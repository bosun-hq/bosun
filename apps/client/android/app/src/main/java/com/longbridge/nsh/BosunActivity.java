package com.longbridge.nsh;

import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;

import dev.bosun.client.BosunFcmBridge;
import dev.bosun.client.BosunNative;
import dev.bosun.client.surfaces.ActivitySurfaces;

/** Starts the bundled NSH app with Android's native services registered before TSX runs. */
public final class BosunActivity extends Activity {
    private NshView view;
    private Runnable stopFcmChanges;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        DevActivity.edgeToEdge(this);
        System.loadLibrary("nsh");
        BosunNative.initialize(this);
        view = new NshView(this);
        view.useStandaloneLimits();
        view.ownSystemBars();
        view.handle("bosun.android.activity", (data, reply) -> {
            try {
                Object result = ActivitySurfaces.execute(this, data);
                reply.resolve(result);
                // A new presentation lease may have superseded a cold FCM projection.
                if (result instanceof Integer) BosunFcmBridge.changed();
            } catch (RuntimeException ignored) {
                reply.reject("Android activity is unavailable");
            }
        });
        view.handle("bosun.android.fcm", (data, reply) -> BosunFcmBridge.execute(this, data, reply::resolve, reply::reject));
        stopFcmChanges = BosunFcmBridge.onChanged(() -> view.send("bosun.android.fcm.changed", null));
        setContentView(view);
        if (state == null) consumeIntent(getIntent());
        view.loadAssetBundle("nsh");
    }

    @Override
    protected void onResume() {
        super.onResume();
        BosunNative.setForegroundActivity(this);
    }

    @Override
    protected void onPause() {
        BosunNative.clearForegroundActivity(this);
        super.onPause();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        consumeIntent(intent);
    }

    private void consumeIntent(Intent intent) {
        view.handleNotificationIntent(intent);
        view.handleUrlSchemeIntent(intent);
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        DevActivity.systemBars(this);
        view.mounter().applySystemBars();
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (!BosunNative.onActivityResult(this, requestCode, resultCode, data)) {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (!view.handleBack()) super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        stopFcmChanges.run();
        view.destroy();
        super.onDestroy();
    }
}
