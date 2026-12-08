-- Recorder capabilities (ADR-0181, addendum 2026-12-08, implementation of 08.12).
--
-- crr_agents.no_audio  the agent said in its hello that it understands speech and no_audio
--                      (recorderwire.CapNoAudio). A meeting room (a lease without audio) goes only
--                      to such an agent: an older recorder ignores no_audio and would send phrases
--                      from it. An agent that never says so (older ones) stays false.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE crr_agents ADD COLUMN no_audio boolean NOT NULL DEFAULT false;

-- +goose Down
SET LOCAL lock_timeout = '10s';

ALTER TABLE crr_agents DROP COLUMN no_audio;
