# Проверки выпущенных версий и веток

Архив: разовые проверки ревью и хотфикса 0.1.1. То же поведение проверяют автотесты, названные в каждом разделе, и [M.1](../../testing/voice.md#m1-перемещение-участника-два-клиента). Действующие сценарии — в [указателе](../../../TESTING.md).

**Содержание**

- [3.7 Исправления код-ревью (H1–H2, M1–M13, L1–L16)](#37-исправления-код-ревью-h1h2-m1m13-l1l16) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [3.8 Второй проход ревью (R1–R9)](#38-второй-проход-ревью-r1r9) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [3.9 Третий проход ревью (B1–B4)](#39-третий-проход-ревью-b1b4) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [H.5 Код 4008: «rate limited» — не экран «Слишком много активных устройств»](#h5-код-4008-rate-limited--не-экран-слишком-много-активных-устройств)
- [H.6 Перемещение участника](#h6-перемещение-участника)

### 3.7 Исправления код-ревью (H1–H2, M1–M13, L1–L16)

```sh
cd apps/server
go test -race ./...                                                     # все ok
go test -race -tags integration -count=1 -v -run 'TestResumeAcrossInstances|TestJoinRevalidation|TestReconcileAndWebhookRetry|TestReviewFixes' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: четыре строки `--- PASS` и `ok` (нужен dev-LiveKit; `TestReconcileAndWebhookRetry` идёт ~4 с).

Что покрыто:
- **`TestResumeAcrossInstances` (H1)** — два экземпляра gateway на общем Redis:
  - обрыв на A, сообщение в разрыве, RESUME на B → сообщение досылается, затем `RESUMED`;
  - `Shutdown` B → `RECONNECT`, сообщение, RESUME на A → `INVALID_SESSION{resumable:false}`, `IDENTIFY` работает.
- **`TestJoinRevalidation` (H2)**:
  - потерял CONNECT после выдачи токена → удалён из LiveKit;
  - кикнутый → удалён;
  - `user_limit=1` и два одновременных `participant_joined` → в комнате ровно один.
- **`TestReconcileAndWebhookRetry` (M5, M6)**:
  - поздний `track_published` без участника не создаёт состояние;
  - webhook, упавший из-за занятой блокировки, при повторе обрабатывается;
  - reconcile не выкидывает свежий вход, но убирает старый отсутствующий.
- **`TestReviewFixes`**:
  - M11: правка длиннее 4000 символов → 422;
  - M1: web-refresh старой cookie после ротации → 409 без `Set-Cookie`;
  - M7: гость не видит участника вне своих комнат (REST и READY);
  - M8: гость без `ATTACH_FILES` не загружает файл;
  - M12: `PATCH` guest→member → 422;
  - L6: гостевой аккаунт с кодом приглашения → 403;
  - L4: ссылка не снимает явный deny;
  - L9: модератор без админ-битов может переслать оверрайды без изменений, но не удалить чужие;
  - L13: модератор-участник не может трогать владельца;
  - M3: флуд кадрами → 4008.
- **Unit**:
  - `frameBytes` совпадает с `proto.Marshal` кадра, событие кодируется один раз (M13);
  - пауза сохраняет порядок (M2);
  - входной token bucket (M3);
  - гостевая видимость в `wsState` (M7);
  - `events` round trip.

### 3.8 Второй проход ревью (R1–R9)

```sh
cd apps/server
go test ./internal/gateway/                                             # ok
go test -race -tags integration -count=1 -v -run 'TestLocalResumeOrdering|TestLocalResumeInvalidFirst|TestReleaseNotConfirmedForGoneSession|TestAdminMoveIntoFullRoom|TestSoftLimitAndGuestMemberAdd' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: пять строк `--- PASS` и `ok`. `TestReleaseNotConfirmedForGoneSession` идёт ~8 с (ожидание подтверждения передачи и lease).

Что покрыто:
- **`TestLocalResumeOrdering` (R1)**: 6 раундов «обрыв → RESUME на том же хабе под потоком из 40 событий». Каждый `seq` приходит строго по порядку и без пропусков, каждое событие — ровно один раз. На старом writer'е тест падал 3/3, на новом проходит.
- **`TestLocalResumeInvalidFirst` (R4)**: неудачный локальный RESUME → `INVALID_SESSION` в том же сокете, затем `IDENTIFY` в нём же.
- **`TestReleaseNotConfirmedForGoneSession` (R2)**: владелец жив, но сессию уже отпустил → передача не подтверждается → `INVALID_SESSION`.
- **`TestAdminMoveIntoFullRoom` (R3)**: админ переносит участника в полную комнату, и `participant_joined` в ней его не выкидывает.
- **`TestSoftLimitAndGuestMemberAdd` (R7, R8)**:
  - 40 `SUBSCRIBE` подряд → сокет жив, heartbeat отвечает;
  - гость получает синтетический `MEMBER_ADD` и `MEMBER_REMOVE`, когда участник становится видимым или скрытым.
- **Unit**:
  - `TestSkipSurvivesPause` (R6);
  - новый двухуровневый входной лимит (R7).
- **R9**: миграция 00005 — `CREATE INDEX CONCURRENTLY` вне транзакции; применяется в каждом интеграционном прогоне на чистой БД.

### 3.9 Третий проход ревью (B1–B4)

```sh
cd apps/server
go test -race -count=3 -v -run 'TestOverlappingPauses|TestHeldStashOverflowCloses|TestPresenceSoftExempt|TestVisibilityTransitions' ./internal/gateway/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: по три `--- PASS` на каждый из четырёх тестов и `ok`.

Что проверяется:
- **`TestOverlappingPauses` (B1)**: две пересекающиеся паузы, `resume` в прямом и обратном порядке. Порядок всегда `r7,r1,r8,r2`: каждое подготовленное событие встаёт на своё место паузы.
- **`TestHeldStashOverflowCloses` (B3)**: сокет в `hold` (RESUME читает replay), в него шлют больше 256 кадров. Ожидается закрытие `4008`, и ни одного кадра до закрытия.
- **`TestPresenceSoftExempt` (B4)**:
  - `PRESENCE_UPDATE` с новым статусом проходит сверх мягкого лимита;
  - повтор того же статуса и `TYPING` — не проходят.
- **`TestVisibilityTransitions` (B2)**:
  - кэш viewers комнаты сбрасывается при смене роли и overrides;
  - переименование комнаты (`ROOM_UPDATE` без смены overrides и категории) не запускает пересчёт гостевой видимости;
  - смена категории или overrides, а также неизвестная комната — запускают.
- Регрессия: `make test-integration` целиком (включая `TestSoftLimitAndGuestMemberAdd` и `TestLocalResumeOrdering`).

### H.5 Код 4008: «rate limited» — не экран «Слишком много активных устройств»

Для пользователя это выглядит так: экран «Слишком много активных устройств» появляется **только** при отказе по лимиту устройств (6-е устройство). Закрытие 4008 из-за лимита частоты или переполнения очереди — обычное переподключение с RESUME.

1. Клиент:
   ```sh
   cd apps/desktop && npx vitest run src/renderer/lib/gateway/client.test.ts -t "4008"
   ```
   Ожидается: 3 теста PASS:
   - «too many active devices» до READY → фатально;
   - «rate limited», пустая причина и «send queue overflow» → переподключение;
   - после READY → backoff и RESUME.
2. Строки сервера совпадают с тем, что ждёт клиент:
   ```sh
   grep -n 'closeGraceful(4008\|RATE_LIMITED.*"' apps/server/internal/gateway/*.go
   ```
   Ожидается: только у лимита устройств в причине есть слово `devices` («too many active devices»). У остальных — «rate limited» и «send queue overflow».
3. Лимит устройств по-прежнему работает (Docker):
   ```sh
   cd apps/server && go test -tags integration -count=1 -run TestGatewayDeviceLimit ./internal/app/
   ```
   Ожидается: `ok`.
4. Вручную: в 2.28 / H.1.2 (перезапуск API, RESUME) экрана «Слишком много активных устройств» не бывает.

### H.6 Перемещение участника

Выполнить раздел [M.1 Перемещение участника (два клиента)](../../testing/voice.md#m1-перемещение-участника-два-клиента) (шаги 1–9) и автотест из него. Сверх M.1 в 0.1.1 закрыто юнит-тестами:
- не удалось подключиться по токену перемещения → одна попытка обычного `/join`;
- «Отключиться» во время переподключения → пользователь не возвращается в голос;
- второе перемещение подряд побеждает первое;
- серверный mute переживает переподключение.

Команда из блока ниже (`-t "VOICE_MOVED"`) должна показать `11 passed` (все тесты `VOICE_MOVED (ADR-0019)`).
