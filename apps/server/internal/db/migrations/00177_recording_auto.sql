-- room_recordings.auto (ADR-0181 §2, mode B): the recording was started by the meeting
-- autorecord, not by a person. Until now an empty started_by meant it — but started_by is also
-- emptied when the starter's account is deleted (ON DELETE SET NULL), so a manual recording of a
-- deleted account looked like an autorecord (auto-stop «one person alone», the failure pause, the
-- «Автозапись» label). The flag says it outright.
--
-- Safe on a populated database: a constant default (no table rewrite) and a backfill of the rows
-- that have no starter (before this flag those were all the autorecords the clients knew).

-- +goose Up
ALTER TABLE room_recordings ADD COLUMN auto boolean NOT NULL DEFAULT false;
UPDATE room_recordings SET auto = true WHERE started_by IS NULL;

-- +goose Down
ALTER TABLE room_recordings DROP COLUMN auto;
