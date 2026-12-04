package dev.bosun.client.surfaces;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Local presentation data produced after verifying the source. No credentials or commands. */
public final class ActivitySnapshot {
    private static final Pattern UNSAFE_TITLE = Pattern.compile("[\\p{Cc}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]");

    public enum State { RUNNING, WAITING, APPROVAL }

    public static final class Row {
        public final State state;
        public final String link;
        public final String title;

        private Row(State state, String link, String title) {
            this.state = state;
            this.link = link;
            this.title = title;
        }
    }

    public final int running;
    public final int waiting;
    public final int approvals;
    public final long expiresAt;
    public final boolean partial;
    public final List<Row> rows;

    private ActivitySnapshot(int running, int waiting, int approvals, long expiresAt, boolean partial, List<Row> rows) {
        this.running = running;
        this.waiting = waiting;
        this.approvals = approvals;
        this.expiresAt = expiresAt;
        this.partial = partial;
        this.rows = Collections.unmodifiableList(rows);
    }

    public static ActivitySnapshot fromJson(JSONObject value) {
        try {
            int running = (int) integer(value, "running", Integer.MAX_VALUE);
            int waiting = (int) integer(value, "waiting", Integer.MAX_VALUE);
            int approvals = (int) integer(value, "approvals", waiting);
            long expiry = integer(value, "expiresAt", 9_007_199_254_740_991L);
            Object suppliedPartial = value.opt("partial");
            if (suppliedPartial != null && !(suppliedPartial instanceof Boolean)) throw invalid();
            JSONArray supplied = value.getJSONArray("rows");
            if (supplied.length() > 8) throw invalid();

            int runningRows = 0;
            int waitingRows = 0;
            int approvalRows = 0;
            Set<String> links = new HashSet<>();
            List<Row> rows = new ArrayList<>();
            for (int i = 0; i < supplied.length(); i++) {
                JSONObject row = supplied.getJSONObject(i);
                String link = string(row, "link");
                if (!ActivityLinks.isThreadLink(link) || !links.add(link)) throw invalid();
                String title = row.has("title") ? string(row, "title") : null;
                if (title != null && (title.getBytes(StandardCharsets.UTF_8).length > 80 || UNSAFE_TITLE.matcher(title).find())) {
                    throw invalid();
                }
                State state;
                switch (string(row, "state")) {
                    case "running": state = State.RUNNING; runningRows++; break;
                    case "waiting": state = State.WAITING; waitingRows++; break;
                    case "approval": state = State.APPROVAL; approvalRows++; break;
                    default: throw invalid();
                }
                rows.add(new Row(state, link, title));
            }
            if (runningRows > running || waitingRows > waiting - approvals || approvalRows > approvals) throw invalid();
            boolean partial = Boolean.TRUE.equals(suppliedPartial) || (long) running + waiting > rows.size();
            return new ActivitySnapshot(running, waiting, approvals, expiry, partial, rows);
        } catch (JSONException ignored) {
            throw invalid();
        }
    }

    public boolean active() {
        return running > 0 || waiting > 0;
    }

    ActivitySnapshot withoutTitles() {
        List<Row> redacted = new ArrayList<>(rows.size());
        for (Row row : rows) redacted.add(new Row(row.state, row.link, null));
        return new ActivitySnapshot(running, waiting, approvals, expiresAt, partial, redacted);
    }

    private static long integer(JSONObject value, String field, long max) throws JSONException {
        Object supplied = value.get(field);
        if (!(supplied instanceof Number)) throw invalid();
        double number = ((Number) supplied).doubleValue();
        if (!Double.isFinite(number) || number < 0 || number > max || number != Math.floor(number)) throw invalid();
        return (long) number;
    }

    private static String string(JSONObject value, String field) throws JSONException {
        Object supplied = value.get(field);
        if (!(supplied instanceof String)) throw invalid();
        return (String) supplied;
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid activity projection");
    }
}
