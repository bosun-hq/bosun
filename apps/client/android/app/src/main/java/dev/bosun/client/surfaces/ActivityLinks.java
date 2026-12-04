package dev.bosun.client.surfaces;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import java.util.List;
import java.util.regex.Pattern;

/** Every surface action can open the app only. Deep links carry navigation, never decisions. */
public final class ActivityLinks {
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9._:-]{1,128}");

    private ActivityLinks() {}

    public static boolean isThreadLink(String link) {
        if (link == null || link.length() > 1024) return false;
        Uri uri = Uri.parse(link);
        if (!"bosun".equals(uri.getScheme()) || !"thread".equals(uri.getAuthority()) || uri.getFragment() != null) return false;
        List<String> segments = uri.getPathSegments();
        if (segments.size() != 1 || !ID.matcher(segments.get(0)).matches()) return false;
        Uri.Builder canonical = new Uri.Builder().scheme("bosun").authority("thread").appendPath(segments.get(0));
        if (uri.getEncodedQuery() != null) {
            String item = uri.getQueryParameter("item");
            if (item == null || !ID.matcher(item).matches()) return false;
            canonical.appendQueryParameter("item", item);
        }
        return canonical.build().toString().equals(link);
    }

    /** For a Glance actionStartActivity or a platform PendingIntent. Null link opens the app root. */
    public static Intent open(Context context, String link) {
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch == null || launch.getComponent() == null) throw new IllegalStateException("Bosun launch activity unavailable");
        Intent intent = new Intent(Intent.ACTION_MAIN)
                .setComponent(launch.getComponent())
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (link != null) {
            if (!isThreadLink(link) && !"bosun://usage".equals(link)) throw new IllegalArgumentException("Invalid Bosun activity link");
            intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse(link));
        }
        return intent;
    }

    public static PendingIntent pendingIntent(Context context, String link) {
        return PendingIntent.getActivity(context, 0, open(context, link), PendingIntent.FLAG_IMMUTABLE);
    }

    /** A generic review tap opens the first explicitly verified approval. */
    public static String reviewLink(ActivitySnapshot snapshot) {
        for (ActivitySnapshot.Row row : snapshot.rows) {
            if (row.state == ActivitySnapshot.State.APPROVAL) return row.link;
        }
        return null;
    }
}
