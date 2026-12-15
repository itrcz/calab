-- The iCalendar UID of a meeting added from a mail invitation (CBF-310): the mail reader asks
-- «is this invitation already in my calendar» by that UID across all the user's workspaces.
-- Native meetings keep NULL (their export UID is <id>@calab).
--
-- Safe on a populated database: a nullable column without a default is metadata only; the
-- partial index is empty until the first invitation is added.

-- +goose Up
ALTER TABLE events ADD COLUMN ical_uid text;
CREATE INDEX events_ical_uid_idx ON events (ical_uid) WHERE ical_uid IS NOT NULL;

-- +goose Down
DROP INDEX events_ical_uid_idx;
ALTER TABLE events DROP COLUMN ical_uid;
