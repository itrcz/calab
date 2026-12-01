-- Web Push (ADR-0173): a browser subscription is a push_devices row with provider 4. The
-- endpoint URL is the token (unique through the existing provider/app/token_hash key); the
-- RFC 8291 keys and an informational device label live next to it.
--
-- push_devices.web_p256dh       uncompressed P-256 public key of the subscription (65 bytes)
-- push_devices.web_auth         subscription auth secret (16 bytes)
-- push_devices.user_agent       device label from the registering request, informational only
-- push_devices.last_success_at  last push the push service accepted (not proof of display)

-- +goose Up
ALTER TABLE push_devices DROP CONSTRAINT push_devices_provider_check;
ALTER TABLE push_devices
    ADD CONSTRAINT push_devices_provider_check CHECK (provider BETWEEN 1 AND 4),
    ADD COLUMN web_p256dh bytea CHECK (octet_length(web_p256dh) = 65),
    ADD COLUMN web_auth bytea CHECK (octet_length(web_auth) = 16),
    ADD COLUMN user_agent text CHECK (char_length(user_agent) <= 200),
    ADD COLUMN last_success_at timestamptz,
    ADD CONSTRAINT push_devices_web_keys CHECK ((provider = 4) = (web_p256dh IS NOT NULL AND web_auth IS NOT NULL));

-- +goose Down
DELETE FROM push_devices WHERE provider = 4;
ALTER TABLE push_devices
    DROP CONSTRAINT push_devices_web_keys,
    DROP COLUMN last_success_at,
    DROP COLUMN user_agent,
    DROP COLUMN web_auth,
    DROP COLUMN web_p256dh,
    DROP CONSTRAINT push_devices_provider_check;
ALTER TABLE push_devices ADD CONSTRAINT push_devices_provider_check CHECK (provider BETWEEN 1 AND 3);
