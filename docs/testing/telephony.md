# Телефония

Что здесь: входящие по SIP-регистрации, контакты и набор номера, тоны и добавочный. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [SIP inbound over a registration (ADR-0121)](#sip-inbound-over-a-registration-adr-0121)
- [Telephony: contacts, dial pad, the personal call, tones (ADR-0137 T4)](#telephony-contacts-dial-pad-the-personal-call-tones-adr-0137-t4)
- [Telephony: tones and an extension in a room call (ADR-0046 addendum 29.10)](#telephony-tones-and-an-extension-in-a-room-call-adr-0046-addendum-2910)

## SIP inbound over a registration (ADR-0121)

1. Without a provider: `go test -race ./cmd/sipreg ./internal/sipreg ./internal/sip` (fake provider and fake LiveKit SIP in-process). Manual end-to-end: `docker compose -f infra/docker/compose.dev.yml --profile sip --profile sip-dev up -d` (Asterisk as the provider, comments in compose.dev.yml).
2. Stand: `SIPREG_AGENT_TOKEN` in `.env` and in the prod API env, `SIP_REGISTRAR_PUBLIC_IP` empty (flow mode, ADR-0125: no inbound port), `deploy.sh`; API log «sipreg: agent connected», agent log `"mode":"flow"`.
3. Settings → Телефония: telephony on (Plusofon host, login, password, Caller ID) → «Входящие» → «По регистрации», a target, save. Within seconds the line reads «Зарегистрировано до HH:MM · контакт sip:c…@<IP>:5080».
4. Wrong password: the line turns «Ошибка регистрации: провайдер не принял логин или пароль»; the agent does not retry for 5 minutes.
5. Call the Caller ID from a phone: the menu / group rings as in direct mode; the journal row has `provider_call_id`. Hang up on either side — the other side ends.
6. Switch back to «На адрес сервера»: the agent unregisters (Expires: 0); the line disappears.
7. `docker compose stop sipreg`: within 30 s the line reads «Регистратор недоступен»; start it — «Зарегистрировано» again.

## Telephony: contacts, dial pad, the personal call, tones (ADR-0137 T4)

Stand with a real provider (telephony on, a Caller ID), member A with `PLACE_CALLS`, a second phone.

1. «Телефония» → «Контакты» → «+»: name, company, the second phone's number as «8 916 …» → save. The card shows it as «+7 916 …»; the same number on another contact → «Номер уже у «…»» under the numbers (tap opens that contact).
2. Admin (`MANAGE_INTEGRATIONS`): «…» → «Импорт CSV» with a `;` file (one new row, one with that number, one without a name) → preview «Будет добавлено: 1 · пропущено: 2» with reasons → «Импортировать»; «Экспорт CSV» downloads the book.
3. Call the Caller ID from the second phone: the incoming sheet (and the system notification with the window hidden) shows the contact's name, company and number; decline.
4. «Недавние»: the missed row shows the name; on a phone a tap calls back (desktop: 📞 on hover). With A in a voice room: «Вызов…» (phone) / «Набираем…» in the island, ring-back plays, the room is paused; answer on the second phone → the call band; hang up → back in the room.
5. Answered call: «Клавиатура» → press 1 2 #; the second phone (or an IVR you call) hears / receives the tones. If not — record it in docs/12 (DTMF line).
6. «Набор»: type «101» → «Имя · вн. 101», call → internal call; long press «0» → «+»; paste «Тел.: 8 (916) 123-45-67» → «8 916 123-45-67». Member without `PLACE_CALLS`: the note, the call button only for internal numbers.

## Telephony: tones and an extension in a room call (ADR-0046 addendum 29.10)

Stand with a real provider, an IVR that reads back keys (or an office PBX with extensions), A and B in one voice room; A has `PLACE_CALLS`, B is a plain member.

1. A: «Позвонить на номер» → «+7 495 … доб. 101» (also try «…,101» and «…;101») → Enter. The row and the «В голосе» card show «доб. 101»; no «Клавиатура» while it rings.
2. Answer: ~2 s later the IVR / PBX receives 1 0 1 (the provider's CDR, or the PBX connects extension 101). Only the number reached the trunk (the provider's log).
3. A: island «Клавиатура» → «Тоновый набор: +7 495 … доб. 101» → press 2 #; the IVR reacts; a soft tick per key in A's speakers only (B hears no clicks).
4. B (no `MUTE_MEMBERS`): no «Клавиатура» anywhere; a moderator (`MUTE_MEMBERS`) has it. Phone (iPhone): the header's people stack → the line row → «Клавиатура» card.
5. A second room with its own line: keys pressed in room 1 never reach room 2's callee. Hang up mid-extension («…,,,,9») → no more tones, no errors.
