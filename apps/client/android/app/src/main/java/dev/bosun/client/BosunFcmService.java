package dev.bosun.client;

import android.content.Intent;
import android.os.Bundle;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/** Receives only the authenticated gateway's data-only v0 envelopes. */
public final class BosunFcmService extends FirebaseMessagingService {
    @Override
    public void handleIntent(Intent intent) {
        // The pinned SDK can render provider-authored notifications before onMessageReceived.
        Bundle extras = intent.getExtras();
        if (extras != null) {
            for (String name : extras.keySet()) {
                if (name.startsWith("gcm.n.") || name.startsWith("gcm.notification.")) return;
            }
        }
        super.handleIntent(intent);
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        if (message.getNotification() != null || message.getRawData() != null) return;
        Map<String, String> data = message.getData();
        if (!"0".equals(data.get("v"))) return;
        String kind = data.get("kind");
        if (kind == null) return;
        if (kind.equals("activity")) {
            String sealed = data.get("sealed");
            if (data.size() == 3 && sealed != null && sealed.length() <= 3584 && sealed.matches("[A-Za-z0-9_-]+") &&
                    (sealed.length() == 1024 || sealed.length() == 2048 || sealed.length() == 3584)) {
                BosunFcmBridge.receive(this, kind, sealed, message.getSentTime());
            }
            return;
        }
        if (data.size() == 2 && (kind.equals("wake") || BosunFcmNotices.contains(kind))) {
            BosunFcmBridge.receive(this, kind, null, message.getSentTime());
        }
    }

    @Override
    public void onNewToken(String ignored) {
        BosunFcmBridge.changed();
    }

    @Override
    public void onDeletedMessages() {
        BosunFcmBridge.changed();
    }
}
