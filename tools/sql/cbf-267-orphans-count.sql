-- CBF-267 (ADR-0190), read-only: what migration 00191 will move on this database. Run before the
-- release and show the numbers to the owner — the migration changes owners of live data.
-- Live bots: their boards, wiki pages, disk items and persistent rooms go to the author (or the
-- workspace owner). Deleted bots (no bots row): everything goes to workspace owners.

SELECT 'live bots owning content' AS what, count(*)::text AS count FROM (
    SELECT bt.user_id FROM bots bt
    WHERE EXISTS (SELECT 1 FROM boards b WHERE b.created_by = bt.user_id)
       OR EXISTS (SELECT 1 FROM wiki_pages p WHERE p.owner_id = bt.user_id)
       OR EXISTS (SELECT 1 FROM disk_items i WHERE i.owner_id = bt.user_id)
       OR EXISTS (SELECT 1 FROM rooms r WHERE r.created_by = bt.user_id
                  AND r.expires_at IS NULL AND r.type IN ('voice', 'text'))
) t
UNION ALL
SELECT 'boards of live bots', count(*) FROM boards b JOIN bots bt ON bt.user_id = b.created_by
UNION ALL
SELECT 'boards of deleted bots (→ ws owner)', count(*)
FROM boards b JOIN users u ON u.id = b.created_by AND u.is_bot
WHERE NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = b.created_by)
UNION ALL
SELECT 'wiki pages of live bots', count(*) FROM wiki_pages p JOIN bots bt ON bt.user_id = p.owner_id
UNION ALL
SELECT 'wiki pages orphaned by deleted bots (→ ws owner)', count(*)
FROM wiki_pages p JOIN users u ON u.id = p.owner_id AND u.is_bot
WHERE NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = p.owner_id)
UNION ALL
SELECT 'disk items of live bots', count(*) FROM disk_items i JOIN bots bt ON bt.user_id = i.owner_id
UNION ALL
SELECT 'disk items orphaned by deleted bots (→ ws owner)', count(*)
FROM disk_items i JOIN users u ON u.id = i.owner_id AND u.is_bot
WHERE NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = i.owner_id)
UNION ALL
SELECT 'persistent rooms of live bots', count(*)
FROM rooms r JOIN bots bt ON bt.user_id = r.created_by
WHERE r.expires_at IS NULL AND r.type IN ('voice', 'text')
UNION ALL
SELECT 'persistent rooms orphaned by deleted bots (→ ws owner)', count(*)
FROM rooms r JOIN users u ON u.id = r.created_by AND u.is_bot
WHERE r.expires_at IS NULL AND r.type IN ('voice', 'text')
  AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = r.created_by)
UNION ALL
SELECT 'of those: private/restricted boards (audited)', count(*)
FROM boards b JOIN bots bt ON bt.user_id = b.created_by WHERE b.is_private OR b.restricted
UNION ALL
SELECT 'of those: private/restricted rooms (audited)', count(*)
FROM rooms r JOIN bots bt ON bt.user_id = r.created_by
WHERE r.expires_at IS NULL AND r.type IN ('voice', 'text') AND (r.is_private OR r.restricted)
UNION ALL
SELECT 'of those: wiki pages in restricted chains (audited)', count(*)
FROM wiki_pages p JOIN bots bt ON bt.user_id = p.owner_id
WHERE EXISTS (
    WITH RECURSIVE up(id, restricted, seen) AS (
        SELECT p2.id, p2.restricted, ARRAY[p2.id] FROM wiki_pages p2 WHERE p2.id = p.id
        UNION ALL
        SELECT parent.id, parent.restricted, up.seen || parent.id
        FROM wiki_pages parent JOIN up ON parent.id = (SELECT c.parent_id FROM wiki_pages c WHERE c.id = up.id)
        WHERE parent.id <> ALL(up.seen)
    )
    SELECT 1 FROM up WHERE restricted
)
UNION ALL
SELECT 'of those: disk items in restricted chains (audited)', count(*)
FROM disk_items i JOIN bots bt ON bt.user_id = i.owner_id
WHERE EXISTS (
    WITH RECURSIVE up(id, restricted, seen) AS (
        SELECT d.id, d.restricted, ARRAY[d.id] FROM disk_items d WHERE d.id = i.id
        UNION ALL
        SELECT parent.id, parent.restricted, up.seen || parent.id
        FROM disk_items parent JOIN up ON parent.id = (SELECT c.parent_id FROM disk_items c WHERE c.id = up.id)
        WHERE parent.id <> ALL(up.seen)
    )
    SELECT 1 FROM up WHERE restricted
);
