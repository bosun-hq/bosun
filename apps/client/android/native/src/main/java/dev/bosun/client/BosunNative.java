package dev.bosun.client;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.UserManager;
import android.view.WindowManager;

import java.io.File;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.util.Arrays;

/** Android host hooks and Rust extension bridge. No credential is exported to another process. */
public final class BosunNative {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static volatile Context application;
    private static WeakReference<Activity> foreground = new WeakReference<>(null);
    private static boolean keepAwake;

    public static synchronized void initialize(Context context) {
        if (application == null) {
            if (!nativeInitialize()) throw new IllegalStateException("Bosun native bridge unavailable");
            application = context.getApplicationContext();
        }
    }

    /** Called from the host activity's onResume on the main thread. */
    public static synchronized void setForegroundActivity(Activity activity) {
        Activity previous = foreground.get();
        if (previous != null && previous != activity) applyKeepAwake(previous, false);
        foreground = new WeakReference<>(activity);
        applyKeepAwake(activity, keepAwake);
    }

    /** Called from the host activity's onPause on the main thread. */
    public static synchronized void clearForegroundActivity(Activity activity) {
        if (foreground.get() == activity) {
            foreground.clear();
            applyKeepAwake(activity, false);
            if (activity.isFinishing()) keepAwake = false;
        }
    }

    public static boolean onActivityResult(Activity activity, int request, int result, Intent data) {
        return BosunAttachmentExport.onActivityResult(activity, request, result, data);
    }

    private static native boolean nativeInitialize();

    private static Context context() {
        Context current = application;
        if (current == null) throw new IllegalStateException("Bosun native bridge unavailable");
        return current;
    }

    private static boolean isUserUnlocked() {
        UserManager user = context().getSystemService(UserManager.class);
        return user != null && user.isUserUnlocked();
    }

    private static void checkKeystore() throws Exception {
        BosunCredentialStore.check();
    }

    private static byte[] readCredential(String name) throws Exception {
        return BosunCredentialStore.read(context(), name);
    }

    private static void writeCredential(String name, byte[] bytes) throws Exception {
        BosunCredentialStore.write(context(), name, bytes);
    }

    private static void deleteCredential(String name) throws Exception {
        BosunCredentialStore.delete(context(), name);
    }

    private static String dataDirectory() throws IOException {
        File directory = context().getNoBackupFilesDir();
        if (directory == null) throw new IOException("App data directory unavailable");
        return new File(directory, "bosun-store").getAbsolutePath();
    }

    private static synchronized boolean setKeepAwake(boolean enabled) {
        if (keepAwake != enabled) {
            keepAwake = enabled;
            // NSH can invoke this on an engine worker. Apply the newest state
            // on the main thread, to whichever activity is still foreground.
            MAIN.post(BosunNative::refreshKeepAwake);
        }
        return enabled && foreground.get() != null;
    }

    private static synchronized void refreshKeepAwake() {
        Activity activity = foreground.get();
        if (activity != null) applyKeepAwake(activity, keepAwake);
    }

    private static void applyKeepAwake(Activity activity, boolean enabled) {
        int flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON;
        if (enabled) {
            activity.getWindow().addFlags(flag);
        } else {
            activity.getWindow().clearFlags(flag);
        }
    }

    private static synchronized Activity foregroundActivity() {
        return foreground.get();
    }

    private static boolean saveAttachment(String name, byte[] bytes) throws Exception {
        try {
            return BosunAttachmentExport.save(context(), foregroundActivity(), name, bytes);
        } finally {
            Arrays.fill(bytes, (byte) 0);
        }
    }

    private BosunNative() {}
}
