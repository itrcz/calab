-- crr_conversations.id: random (v4) instead of uuidv7 (ADR-0181 §6.4). A uuidv7 carries the time
-- it was made — about the conversation's first remark — and a participant who heard only a part
-- of a conversation must not learn its bounds beyond what they heard. The lists and search order
-- conversations by (started_at, id), never by id. Existing uuidv7 ids stay as they are: nothing
-- reads time from an id.

-- +goose Up
ALTER TABLE crr_conversations ALTER COLUMN id SET DEFAULT gen_random_uuid();

-- +goose Down
ALTER TABLE crr_conversations ALTER COLUMN id SET DEFAULT uuidv7();
