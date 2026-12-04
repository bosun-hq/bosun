-- Backfill only previously verified live projections. Preserve the original
-- header (including any T3 resume binding) and the local thread flags.
WITH legacy AS MATERIALIZED (
    SELECT id FROM threads
    WHERE json_type(header) = 'object' AND json_type(header, '$.cachedIndex') IS NULL
      AND EXISTS (SELECT 1 FROM cursors WHERE thread_id = threads.id AND head_hash IS NOT NULL)
), stats AS MATERIALIZED (
    SELECT r.thread_id,
           MAX(CASE WHEN json_type(r.item, '$.ts') = 'integer' THEN r.item ->> '$.ts' ELSE 0 END) AS updated_at,
           SUM(CASE WHEN r.item ->> '$.kind' = 'assistant_message'
                      OR (r.item ->> '$.kind' = 'user_message' AND r.item ->> '$.status' = 'completed')
                    THEN 1 ELSE 0 END) AS message_count
    FROM legacy JOIN records r ON r.thread_id = legacy.id
    GROUP BY r.thread_id
)
UPDATE threads AS t SET header = json_set(t.header, '$.cachedIndex', json_object(
    'title', COALESCE(NULLIF(t.header ->> '$.title', ''), NULLIF(t.header ->> '$.data.title', ''),
        NULLIF((
            SELECT substr(r.item ->> '$.data.text', 1, 100)
            FROM records r
            WHERE r.thread_id = t.id AND r.item ->> '$.kind' = 'user_message'
              AND r.item ->> '$.status' = 'completed'
            ORDER BY r.epoch, r.seq, r.item_id LIMIT 1
        ), ''), t.id),
    'updatedAt', stats.updated_at,
    'messageCount', stats.message_count
))
FROM stats WHERE t.id = stats.thread_id;
