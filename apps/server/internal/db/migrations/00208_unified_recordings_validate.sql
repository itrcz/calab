-- +goose NO TRANSACTION
-- Unified recordings (ADR-0200): the validation of the crr_phrases CHECKs that 00207 added
-- NOT VALID. A scan of every partition under SHARE UPDATE EXCLUSIVE: the intake and the readers go
-- on (the pattern of 00196). Idempotent: validating a valid constraint does nothing, an
-- interrupted run is simply run again. lock_timeout bounds the wait for the lock, not the scan.

-- +goose Up
SET lock_timeout = '10s';
ALTER TABLE crr_phrases VALIDATE CONSTRAINT crr_phrases_hidden_check;
ALTER TABLE crr_phrases VALIDATE CONSTRAINT crr_phrases_author_kind_check;
ALTER TABLE crr_phrases VALIDATE CONSTRAINT crr_phrases_speaker_label_check;
RESET lock_timeout;

-- +goose Down
-- Nothing to undo: the constraints go with 00207.
SELECT 1;
