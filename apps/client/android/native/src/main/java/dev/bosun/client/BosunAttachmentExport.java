package dev.bosun.client;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Looper;
import android.provider.DocumentsContract;

import java.io.IOException;
import java.io.OutputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;

final class BosunAttachmentExport {
    private static final int CREATE_DOCUMENT = 0xb05a;
    private static CompletableFuture<Uri> pending;

    static boolean save(Context context, Activity activity, String name, byte[] bytes)
            throws IOException {
        if (activity == null || Looper.myLooper() == Looper.getMainLooper()) {
            throw new IOException("An active host is required to save an attachment");
        }
        CompletableFuture<Uri> result = begin();
        activity.runOnUiThread(() -> {
            try {
                if (activity.isFinishing() || activity.isDestroyed()) {
                    throw new IOException("The host activity is closing");
                }
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("application/octet-stream")
                        .putExtra(Intent.EXTRA_TITLE, name);
                activity.startActivityForResult(intent, CREATE_DOCUMENT);
            } catch (IOException | RuntimeException failure) {
                clear(result);
                result.completeExceptionally(failure);
            }
        });

        Uri uri;
        try {
            uri = result.get();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            result.cancel(false);
            throw new IOException("Attachment export was interrupted");
        } catch (ExecutionException failure) {
            throw new IOException("Could not open the storage picker");
        }
        if (uri == null) return false;
        try (OutputStream out = context.getContentResolver().openOutputStream(uri, "wt")) {
            if (out == null) throw new IOException("Destination unavailable");
            out.write(bytes);
        } catch (IOException | RuntimeException failure) {
            // ACTION_CREATE_DOCUMENT creates a new document. Remove a partial
            // export when the selected provider supports deletion.
            deleteIncomplete(context, uri);
            throw failure;
        }
        return true;
    }

    static boolean onActivityResult(Activity activity, int request, int result, Intent data) {
        if (request != CREATE_DOCUMENT) return false;
        Uri uri = result == Activity.RESULT_OK && data != null ? data.getData() : null;
        if (uri != null && !"content".equals(uri.getScheme())) uri = null;
        CompletableFuture<Uri> active = take();
        if (active != null && !active.complete(uri) && uri != null) deleteIncomplete(activity, uri);
        return true;
    }

    private static void deleteIncomplete(Context context, Uri uri) {
        try {
            DocumentsContract.deleteDocument(context.getContentResolver(), uri);
        } catch (IOException | RuntimeException ignored) {
            // The provider may not support deletion.
        }
    }

    private static synchronized CompletableFuture<Uri> begin() throws IOException {
        if (pending != null) throw new IOException("An attachment save is already in progress");
        pending = new CompletableFuture<>();
        return pending;
    }

    private static synchronized CompletableFuture<Uri> take() {
        CompletableFuture<Uri> active = pending;
        pending = null;
        return active;
    }

    private static synchronized void clear(CompletableFuture<Uri> request) {
        if (pending == request) pending = null;
    }

    private BosunAttachmentExport() {}
}
