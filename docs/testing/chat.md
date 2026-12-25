# Чат, личные сообщения, треды, поиск, уведомления

Что здесь: сообщения, реакции, стикеры, «Заметки», «Личные», треды, единый поиск, «Недавние», упоминания и уровни уведомлений. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [2.16 Стикеры ST.1–ST.5 (ADR-0030)](#216-стикеры-st1st5-adr-0030)
- [2.17 «Заметки» N.1–N.6 (ADR-0039)](#217-заметки-n1n6-adr-0039)
- [3.4 UI-бэклог (категории, поиск, unfurl, реакции, статус, закрепы, время звонка)](#34-ui-бэклог-категории-поиск-unfurl-реакции-статус-закрепы-время-звонка) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [3.10 Voice_started_at в событиях, упоминания, уведомления комнаты](#310-voice_started_at-в-событиях-упоминания-уведомления-комнаты) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [3.12 Счётчики непрочитанного в READY](#312-счётчики-непрочитанного-в-ready) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [Built-in Calab Stikers (ADR-0057)](#built-in-calab-stikers-adr-0057)
- [Единый поиск, сервер (ADR-0062, этапы 1–2)](#единый-поиск-сервер-adr-0062-этапы-12)
- [Server: личные сообщения (ADR-0020, ветка `feat/dm-server`)](#server-личные-сообщения-adr-0020-ветка-featdm-server)
- [Client: личные сообщения (ADR-0020, ветка `feat/dm-client`)](#client-личные-сообщения-adr-0020-ветка-featdm-client) — «Личные» в рейле, список DM, новый DM, «Написать», ⌘K, ссылки; `dm-*` снимки, `dm.web.spec.ts`; нужно: мок или 2 аккаунта на стенде; ~15 мин
- [Уровни уведомлений (docs/09 п. 22, ветка `feat/notify-levels`)](#уровни-уведомлений-docs09-п-22-ветка-featnotify-levels)
- [Лимит реакций (docs/09 п. 27, ветка `feat/reaction-limit`)](#лимит-реакций-docs09-п-27-ветка-featreaction-limit)
- [Голосовые сообщения (docs/09 #43)](#голосовые-сообщения-docs09-43)
- [Личные: архив и «Удалить чат» (docs/09 #51)](#личные-архив-и-удалить-чат-docs09-51)
- [Notifications lead to the source; «Упоминания» with task events (ADR-0141, #99)](#notifications-lead-to-the-source-упоминания-with-task-events-adr-0141-99)
- [Форматирование в поле, подчёркнутый / цитата / спойлер (CBF-177, ADR-0172)](#форматирование-в-поле-подчёркнутый--цитата--спойлер-cbf-177-adr-0172)
- [«Недавние»: сортировка и время в строке (CBF-223)](#недавние-сортировка-и-время-в-строке-cbf-223)
- [Треды сообщений: клиент (ADR-0192, CBF-258 S3)](#треды-сообщений-клиент-adr-0192-cbf-258-s3)
- [Треды сообщений: боты, MCP, «Удалить чат» (ADR-0192, CBF-258 S6)](#треды-сообщений-боты-mcp-удалить-чат-adr-0192-cbf-258-s6)
- [Треды сообщений: поиск и ссылки (ADR-0192 §3, §6, CBF-258 S5)](#треды-сообщений-поиск-и-ссылки-adr-0192-3-6-cbf-258-s5)
- [Треды: раздел, непрочитанное, уведомления (ADR-0192, CBF-258 S4)](#треды-раздел-непрочитанное-уведомления-adr-0192-cbf-258-s4)

### 2.16 Стикеры ST.1–ST.5 (ADR-0030)
Авто: `go test -race -tags integration ./internal/app -run Sticker` (права, WebP, лимиты, события), `go test ./internal/stickers`, мок — `vitest --config e2e-support/vitest.config.ts`, снимки — `e2e:visual -g "sticker"`, `e2e:visual:mobile -g m-sticker-picker`. Файлы для руками: `apps/server/internal/stickers/testdata/*.webp` (`big.webp` 600×600 — должен отклоняться).
| # | Проверка | Ожидается |
|---|---|---|
| ST.1 | А (владелец): Настройки пространства → «Стикеры» → «Новый пак», перетащить 3 WebP, эмодзи каждому, «Загрузить» | Пак с 3 стикерами; у Б (участник) событие — пак в «Паки пространств» пикера. `big.webp` / PNG — ошибка, ничего не загружено |
| ST.2 | Б: 😊 в композере → «Стикеры» → «Добавить» пак → клик по стикеру | Сообщение-стикер 160 px без пузыря; у А — «☀️ Стикер» в уведомлении и списке DM (если в DM) |
| ST.3 | А: клик по стикеру Б | Карточка пака, «Убрать из моих»; у гостя — без кнопки; у гостя нет отправки («Гости не отправляют стикеры») |
| ST.4 | Анимированный стикер: прокрутить за экран, свернуть окно, включить «Уменьшить движение» в ОС | Играет только на экране; в остальных случаях — первый кадр; CPU окна без звонка ≤ 1 % |
| ST.5 | Суперадмин: тариф custom `sticker_packs: 1`; второй пак | Тост «Тариф пространства: не больше 1 паков стикеров» с «Связаться» |

### 2.17 «Заметки» N.1–N.6 (ADR-0039)

Авто: `go test -tags integration ./internal/app -run Notes`; `e2e-web/notes.web.spec.ts` (мок + `dist-web`); снимки `notes-shelf`, `m-notes`.
- N.1 «Личные» → «ЗАМЕТКИ» «+» → имя «Идеи», Enter → полка открыта, в шапке «📝 Идеи · Только для вас»; Esc в форме — полки нет.
- N.2 Написать заметку, прикрепить файл, закрепить, поиск ⌘F по полке — работает как в DM; галочек прочтения нет.
- N.3 Сообщение из комнаты: ⠿ в панели действий → на полку — «Сохранено в «📝 Идеи»», копия в полке; на заголовок «ЗАМЕТКИ» — в первую полку; на плитку «Личные» в рейле, удержать 0,5 с — список полок.
- N.4 Из полки: ⠿ → на строку DM / комнаты — «Переслано: …»; «Переслать…» — группа «Заметки» первая.
- N.5 Файл из Finder на строку полки — отправлен в полку; порядок полок — перетаскиванием (после перезапуска тот же).
- N.6 «⋯» → Удалить полку → подтверждение → полка и её сообщения исчезли на всех устройствах; 21-я полка — «Можно создать не больше 20 полок».

### 3.4 UI-бэклог (категории, поиск, unfurl, реакции, статус, закрепы, время звонка)

```sh
cd apps/server
go test -race ./internal/unfurl/ ./internal/voice/        # ok
go test -tags integration -count=1 -v -run 'TestCategories|TestSearch|TestUnfurl|TestReactionsPinsStatus|TestVoiceTimes' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: пять строк `--- PASS` (TestVoiceTimes требует dev-LiveKit, иначе `SKIP`) и `ok`.

Что покрыто:
- **Категории**: CRUD, `categoryId` при создании и `PATCH` комнаты, чужая категория → 422, batch-reorder, категории в READY, удаление → `ROOM_UPDATE` с пустой категорией, у member нет прав → 403.
- **Поиск**: стемминг («кошка» находит «Кошки»), точное слово (`deploy`), `VIEW_ROOM` (bob не видит приватную комнату), фильтры `author_id`/`room_id`, курсор `before`, лимиты.
- **Unfurl**: карточка из OG-тегов, кэш (сайт не запрашивается повторно), картинка через прокси с `nosniff`, подделка подписи → 403, не-HTML → 404, ftp → 422. SSRF-блок loopback/private проверяется unit-тестом `TestFetchSSRFAndLimits`: интеграционный тест для локального сайта разрешает loopback только через тестовый хук `Deps.UnfurlAllowAddr`.
- **Реакции**: идемпотентность, `me`, события ADD/REMOVE, «не эмодзи» → 422.
- **Закрепы**: только `MANAGE_MESSAGES`, `MESSAGE_UPDATE` с `pinnedAt` и счётчиками реакций, `GET /pins`.
- **Статус**: `PRESENCE_UPDATE` со статусом, истёкший статус отдаётся пустым.
- **Время звонка**: `joined_at` в `VOICE_STATE_UPDATE`, `voice_started_at` в READY: сохраняется, пока в комнате кто-то есть, и пропадает, когда комната пуста.

Ручная проверка unfurl на реальном сайте (сервер запущен как в 3.2, `$BT` — токен). **Если на машине VPN/прокси в режиме fake-IP** (проверка: `dig +short github.com` отдаёт `198.18.x.x`), без доп. настройки SSRF-фильтр справедливо блокирует все сайты — запусти сервер с `UNFURL_ALLOW_CIDRS=198.18.0.0/15` (только dev).
```sh
curl -s "$A/api/unfurl?url=https%3A%2F%2Fgithub.com" -H "Authorization: Bearer $BT" | jq -c '{title,siteName,img:(.imageUrl|length>0)}'
curl -s -o /dev/null -w '%{http_code}\n' "$A/api/unfurl?url=http%3A%2F%2F127.0.0.1%3A3900%2Fhealthz" -H "Authorization: Bearer $BT"
curl -s -o /dev/null -w '%{http_code}\n' "$A/api/unfurl?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data" -H "Authorization: Bearer $BT"
```
Ожидается:
- карточка GitHub: `title` непустой, `img:true` (нужен выход в интернет);
- `404` — свой loopback не запрашивается;
- `404` — metadata-адрес облака заблокирован.

### 3.10 Voice_started_at в событиях, упоминания, уведомления комнаты

```sh
cd apps/server
go test ./internal/messages/ -run TestParseMentions -v 2>&1 | grep -E '^(--- |ok|FAIL)'
go test -race -tags integration -count=1 -v -run 'TestVoiceTimes|TestMentions|TestRoomNotificationSettings' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: `--- PASS` для каждого теста и `ok`. `TestVoiceTimes` пропускается (`SKIP`), если dev-LiveKit не запущен.

Что проверяется:
- **`TestVoiceTimes`**:
  - первый участник в пустой комнате → `ROOM_UPDATE` с `voiceStartedAt`, равным его `joined_at`;
  - переименование комнаты во время звонка → `ROOM_UPDATE` с тем же `voiceStartedAt`;
  - последний вышел → `ROOM_UPDATE` без `voiceStartedAt`.
- **`TestMentions`**:
  - `@<user_id>` и `@everyone` попадают в `GET /api/me/mentions`;
  - код в `` `…` ``, `mail@…`, упоминание себя, своё `@everyone` и упоминание в невидимой (приватной) комнате — не попадают;
  - пагинация `limit` / `before`, фильтр `workspace_id`;
  - правка, убравшая упоминание, и удаление сообщения убирают его из истории, правка с новым упоминанием — добавляет;
  - `after` → 400.
- **`TestRoomNotificationSettings`**:
  - `PUT` `MENTIONS` + `mutedUntil` → ответ, `ROOM_NOTIFICATION_UPDATE` своему устройству, настройки в новом READY (и не видны другому пользователю);
  - `mutedUntil` > 1 года и неизвестный `level` → 422, невидимая комната → 404;
  - `ALL` без `mutedUntil` → сброс, READY пустой.

### 3.12 Счётчики непрочитанного в READY

```sh
cd apps/server
go test -race -tags integration -count=1 -v -run TestReadStateCounts ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: `--- PASS: TestReadStateCounts` и `ok`.

Что проверяется:
- после маркера bob три сообщения owner'а, из них `@bob` и `@here` → `unread_count = 3`, `mention_count = 2`;
- свои сообщения owner'а не считаются (0 / 0);
- удаление сообщения с `@here` → 2 / 1;
- `PUT …/read` до последнего → 0 / 0.

### Built-in Calab Stikers (ADR-0057)

- `go test ./internal/builtinstickers ./internal/stickers ./internal/pbconv ./internal/messages` in `apps/server`: embedded WebP validation and public allowlist/cache.
- PG17 + Valkey 9/Redis 7.4: `go test -tags integration -run 'Test(BuiltinStickers|Sticker)' ./internal/app` with isolated TEST_PG_URL / TEST_REDIS_URL.
- Desktop Vitest: `src/renderer/lib/{stickers,builtinStickers,stickerSuggest}.test.ts`; build:web + build:app include the same 16 assets.
- Manual: fresh account → stickers → Calab Stikers; emoji search, send to room and DM, reload history, view pack, check fixed built-in label in My stickers.
- Guest with SEND_MESSAGES: send and forward succeed; without SEND_MESSAGES: send rejected. Free workspace: custom pack allowance unchanged.
- Unknown asset ID: 404; public built-in route never serves uploads.

### Единый поиск, сервер (ADR-0062, этапы 1–2)

1. Unit: `cd apps/server && go test ./internal/searchq/ ./internal/search/` — разбор запроса (префикс, фразы, `-`, `or`, Unicode, пунктуация → 422), курсоры.
2. Интеграция (PG17 + Valkey, свой `TEST_PG_URL`/`TEST_REDIS_URL`): `go test -tags integration -count=1 -run 'TestSearch|TestTaskScopedAccess|TestBotRouteTable|TestIdentityMutation' ./internal/app/` — ok.
3. Руками (`make dev-server`, владелец O и участник B, комната «общий», закрытая «секрет», доска с задачей «Подготовить презентацию»):
   - `curl "$CALAB/api/search?q=рел&scope=$WS" -H "Authorization: Bearer $B"` → в `sections[messages]` сообщение «релиз» из «общий», не из «секрет»; `snippet` с `\u0002релиз\u0003`.
   - `q=презинтацию` → задача в `tasks` (опечатка); `q=<KEY>-1` → задача первой с `keyMatch: true`.
   - Встреча C с D без комнаты: B по её названию/описанию — `events` пустой; O-встреча в комнате, которую B видит, — находится.
   - `scope=all` → появляются DM и `notes` (свои полки); у бота-токена `notes` пустой.
   - `type=messages&limit=2` → `nextCursor`; следующая страница с `cursor=…` без повторов; курсор с другим `q` → 400.
4. Нагрузка (опционально, минуты): `createdb calaba_search_perf; CALABA_SEARCH_PERF_URL=postgres://…/calaba_search_perf go test -tags integration -run TestSearchPerf -v -timeout 60m ./internal/search/` — EXPLAIN разделов и p50/p95 сводки (docs/14).
5. Клиент (этап 3): `pnpm --filter @calaba/desktop test -- lib/search` — подсветка, подписи, кэш, debounce/отмена, клавиши ⌘K, фильтры панели. Руками (тот же стенд, десктоп или веб):
   - ⌘K «рел» → свои комнаты/люди мгновенно, затем разделы с подсветкой и «Все: N →»; `<KEY>-1` → задача первой строкой, Enter открывает панель задачи. «Везде» → DM и «Заметки», выбор помнится после перезапуска.
   - Tab — к следующему разделу, ⌘Enter — панель «Результаты поиска»; фильтры «Автор», «7 дней», «Только с файлами», «Сначала новые» меняют ленту, прокрутка догружает страницы.
   - Переходы: сообщение (прыжок с подсветкой), комментарий (панель задачи у комментария), событие (карточка вхождения), картинка («Показать в чате»), расшифровка (транскрипт на реплике).

## Server: личные сообщения (ADR-0020, ветка `feat/dm-server`)

```sh
cd apps/server
go test -race -count=1 ./internal/perm/ ./internal/dms/ && pnpm -F @calaba/protocol test
TEST_PG_URL=postgres://calaba:calaba@localhost:55432/calaba_test_dm TEST_REDIS_URL=redis://localhost:56379/5 TEST_RTC_REDIS_DB=4 \
  go test -race -tags integration -count=1 -v -run 'TestDirectMessage' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: `ok` у юнитов (DM-векторы в `proto/testdata/permissions.json` — Go и TS) и `--- PASS` у `TestDirectMessages`, `TestDirectMessageGuests`, `TestDirectMessageRateLimit`. Проверяется:
- **Создание.** `POST /api/dms` → 201 + `DM_CREATE` обоим; повтор с любой стороны → 200, та же комната; себе → 422; без общего пространства → 404; 11-й новый DM подряд → 429.
- **Доступ.** Третий пользователь получает 404 на комнату, историю, отправку, реакции, read, закрепы, файлы DM; участник не может удалить/править чужое, менять комнату, звать в голос.
- **События и READY.** `MESSAGE_CREATE`/реакции/закреп приходят обоим с пустым `workspace_id`; typing — только подписанной сессии peer; в READY `dms[]` с peer и `unread_count = mention_count`, read-state и настройки уведомлений DM.
- **Гости.** Гостевой аккаунт: 403 на все `/api/dms*`, не кандидат, READY без DM.

## Client: личные сообщения (ADR-0020, ветка `feat/dm-client`)

```sh
cd apps/desktop && pnpm -s typecheck && pnpm -s lint && pnpm test && npx vitest run --config e2e-support/vitest.config.ts
CALABA_VISUAL_MOCK_PORT=39570 MOCK_LIVEKIT_ROOM_PREFIX=dm_ pnpm e2e:visual -g "dm-"     # dm-list / dm-chat / dm-new × 4
npx tsx e2e-support/mock-server.ts --port 39571 --static dist-web &                     # после build:web
CALABA_WEB_URL=http://127.0.0.1:39571 npx playwright test --config playwright.web.config.ts --project=chromium dm.web
```
Ожидается: всё зелёное (12 снимков, `dm.web` 1 passed). Руками (два аккаунта, стенд или мок `boris@`/`vera@calaba.test`):
- Рейл: сверху «Личные» (иконка Calab) со счётчиком непрочитанных DM; клик — слева список DM (аватар с присутствием, имя, последнее сообщение и время, счётчик), справа «Выберите переписку».
- «Новое сообщение» / «Найти или начать беседу» → поиск по имени/нику → выбор → открывается чат DM; у второго аккаунта DM появляется сразу, с непрочитанным и звуком/уведомлением (кроме «Не беспокоить» и выключенных уведомлений DM).
- «Написать» в профиле участника и в его контекстном меню открывает (или создаёт) DM; у гостя этих пунктов и «Личных» нет.
- В DM работают вложения, реакции, ответ, правка, закреп обоими; заголовок — собеседник с присутствием и «печатает…»; нет участников и голоса.
- ⌘K находит DM по имени; ссылка `https://<сервер>/dm/<id>` (контекстное меню DM → «Копировать ссылку») открывает DM в вебе, `calab://dm/<id>` — в десктопе; чужая ссылка — тост «Переписка по ссылке недоступна».
- Превью последних сообщений приходят в READY (`DmSummary.last_message`): при открытии «Личных» в Network нет запросов `…/messages?limit=1`.
- Телефон (≤ 768 px): `CALABA_MOBILE_MOCK_PORT=39572 npx playwright test --config playwright.web.config.ts --project=iphone-14 --project=pixel-7` — тест «Личные» (список DM в шторке ☰, переписка на весь экран) и прежние мобильные сценарии зелёные.

## Уровни уведомлений (docs/09 п. 22, ветка `feat/notify-levels`)
Авто: `go test ./internal/notifications` (88 векторов `proto/testdata/notifications.json`) и `go test -tags integration -run "NotificationSettings|MigrationWorkspaceLevels" ./internal/app/ ./internal/notifications/`; клиент — `pnpm -s test` (`notify.test.ts`, `rooms.test.ts`, `packages/protocol` notifications), mock — «workspace level»; снимок `-g "room-notify-menu"` (dark 960).
Руками (A и B в пространстве, у A окно не в фокусе):
1. B пишет в #общий без упоминания → у A нет звука/уведомления, точка и счётчик есть; `@A` → звук «Упоминание»; сообщение в DM → звук и уведомление.
2. Колокольчик комнаты → «Все сообщения» (иконка `BellRing`) → обычное сообщение даёт «Новое сообщение»; меню пространства → «Все сообщения» при комнате «Как в пространстве» — так же во всех комнатах.
3. «Заглушить → На 1 ч» в пространстве → тишина даже на `@A`, у комнат нет точки, счётчик упоминаний и бейдж Dock остаются; «Включить уведомления» возвращает.
4. Бейдж Dock/заголовок окна = упоминания + непрочитанные DM; открыть эти чаты → бейдж пропадает. Второе устройство A получает смену уровня сразу.

## Лимит реакций (docs/09 п. 27, ветка `feat/reaction-limit`)
Авто: `go test -tags integration -run ReactionLimit ./internal/app/` (комната и DM: 3 ок, 4-я → 409 `REACTION_LIMIT`, снятие освобождает место, 8 параллельных → ровно 3); клиент — `reactionLimit.test.ts`, mock — «reactions: at most 3».
Руками: поставить 3 разные реакции → в панели при наведении остальные быстрые реакции тусклые с подсказкой, пикер показывает «Не больше 3 реакций на сообщение» и не добавляет новые; клик по своей — снимает, после этого можно добавить другую; чужие реакции на лимит не влияют.

## Голосовые сообщения (docs/09 #43)

1. `cd apps/server && TEST_DATABASE_URL=… TEST_REDIS_URL=… go test -tags integration -run Voice ./internal/app` — ok (загрузка в комнату и DM, `422` на WebM/Vorbis/не `audio/ogg`/плохие параметры, `413` сверх лимита).
2. `pnpm -F @calaba/desktop e2e:visual -g "chat-voice-recording|chat-voice-bubble"` и `e2e:visual:mobile -g m-chat-voice` — зелёные (запись фейковым микрофоном через настоящий Opus-энкодер).
3. Вручную (десктоп): пустое поле → удерживать микрофон 3 с → отпустить: пузырь с волной, play играет в выбранные наушники/колонки. Удержать → вверх: «Отмена»/«Отправить». Удержать → влево или Esc: ничего не ушло.
4. В звонке с включённым микрофоном записать голосовое: собеседников слышно всё время, эха у них нет.
5. Телефон (веб): те же жесты касанием; iPhone на iOS 18.4+ играет, на iOS 17 — кнопка «Скачать».

## Личные: архив и «Удалить чат» (docs/09 #51)
1. `cd apps/server && TEST_DATABASE_URL=… TEST_REDIS_URL=… go test -race -tags integration -run 'Dm|Direct' ./internal/app` — ok (`TestDmArchiveAndDelete`: архив только у себя, входящее снимает архив + `DM_STATE_UPDATE`, после удаления история/поиск/закрепы/счётчики пустые у меня и без изменений у собеседника, чужой DM → 404).
2. `pnpm -F @calaba/desktop e2e:visual -g "dm-list|dm-archive|dm-delete-confirm"` и `e2e:visual:mobile -g m-dm-list` — зелёные (свайп строки влево → «В архив»).
3. Вручную: правый клик по диалогу → «В архив» — диалог уходит в свёрнутый «Архив — 1» внизу; собеседник пишет — диалог вернулся с непрочитанным.
4. «⋯» в заголовке DM → «Удалить чат» → «Удалить»: переписка закрылась, диалога нет в списке; «Написать» ему же — лента пуста. У собеседника история на месте.
5. Собеседник пишет снова — диалог появился «чистым» с одним новым сообщением.

## Notifications lead to the source; «Упоминания» with task events (ADR-0141, #99)

macOS desktop build, two workspaces, member B in both; A mentions and assigns B.

1. B hides the window with the red button (app in the tray). A writes «@B» in #общий of the second workspace → the notification title is «#общий (Вторая) · A»; click → the window appears, the second workspace opens #общий at that message.
2. B minimises the window (yellow button). A assigns B a task → «KEY-N · Название», body «A назначил(а) вас»; click → the window restores, the task opens.
3. Same with the window open but another app in front; and with notifications grouped in the Notification Center (click an older one).
4. Title bar «Упоминания»: the mention and the task event are listed (dot = unread); after reading them they stay, without the dot; a reload keeps both.

## Форматирование в поле, подчёркнутый / цитата / спойлер (CBF-177, ADR-0172)
1. Десктоп: пустое поле чата, комментария задачи, холста и встречи — кнопка «Развернуть редактор» видна; ⌘⇧E открывает редактор. Телефон: кнопка — только в углу длинного текста.
2. Набрать «три слова тут», выделить «слова» — над ним панель форматирования; ⌘B → `три **слова** тут`; ⌘Z → как было; ⌘B ещё раз и Enter — в ленте «слова» жирным.
3. Кнопками панели: подчёркнутый (`++`), спойлер (`||`), цитата (строка с `> `); повторное нажатие снимает; ⇧⌘N убирает всё.
4. Десктоп: правый клик по выделению — меню с «Форматирование» и клавишами; пункт применяется к выделению.
5. Сообщение со спойлером: в ленте заливка, клик / Enter показывает; в ответе, закрепе, списке DM и пуше на телефоне — `▒▒▒▒`.
6. Телефон: панель полосой над полем, кнопка «Развернуть» не налезает на текст и кнопки стикера/эмодзи.
7. Вне звонка ⇧⌘M с выделением — моноширинный; в звонке ⇧⌘M в поле всегда выключает микрофон (моноширинный — ⌘E).

## «Недавние»: сортировка и время в строке (CBF-223)
1. «Мои задачи» → «Недавние»: справа вверху ⇅ «Сортировка» (только в этой вкладке): «По времени просмотра» (по умолчанию), «По последнему событию», «По сроку».
2. Открыть задачу из середины списка, вернуться: при «По времени просмотра» она первая, справа у строки — время открытия («14:32» сегодня, «вчера», «30 нояб.»).
3. Ни разу не открытая задача — «не просмотрена», в конце списка.
4. «По последнему событию»: порядок как раньше, у каждой строки время последнего события; «По сроку» — ближайший срок первым, без срока в конце, время — события.
5. Наведение на время — подсказка «Просмотрена: …» и «Последнее событие: …» (полная дата и время).
6. Выбор помнится после перезапуска; ✕, точка непрочитанного и другие вкладки не изменились.

## Треды сообщений: клиент (ADR-0192, CBF-258 S3)
1. Сервер с `threads_enabled`. В комнате навести на чужое сообщение → «Ответить в треде» (или пункт меню): справа открывается панель «Тред · #комната», в ней корень, «Ответов пока нет», композер «Ответить в треде…».
2. Отправить ответ: в ленте под корнем — полоса «1 ответ · Последний ответ ЧЧ:ММ», лента не прыгает. Второй клиент в той же комнате видит полосу сразу; новые ответы в ленту не попадают.
3. Отметить «Также отправить в #комната» и отправить: ответ есть и в треде, и в ленте (один раз), под ним «Ответ в треде» открывает тред на этом ответе.
4. Черновик треда и черновик комнаты независимы; цитата ответа из треда выключает чекбокс.
5. Окно ≥ 1280 px — колонка 380 px вместо участников; уже — плавающая панель; Esc / ✕ закрывают.
6. Удалить корень с ответами: в ленте и панели «Сообщение удалено» с полосой. Удалить последний ответ — полоса пропадает, плашка удалённого корня уходит.
7. ЛС — «Также отправить в ЛС». Архив временной комнаты → «Открыть историю» → полоса → тред только для чтения.
8. Телефон: долгое нажатие → «Ответить в треде» → экран треда, «Назад» возвращает в чат.
9. Без флага (`threads_enabled=false`): ни полос, ни пунктов, ни кнопки.
10. Автотесты: `pnpm -F @calaba/desktop exec vitest run src/renderer/stores/threads.test.ts src/renderer/features/chat/threads.renders.test.tsx`.

## Треды сообщений: боты, MCP, «Удалить чат» (ADR-0192, CBF-258 S6)
1. Сервер с `THREADS_ENABLED=true` (`make dev-server` — по умолчанию). Бот с вебхуком (`PUT /api/bots/me/webhook`) и сессией шлюза в публичной комнате.
2. Человек отвечает в треде чужого корня без упоминания бота — бот не получает ничего (ни шлюз, ни вебхук).
3. Ответ с `<@id бота>` — бот получает `threadMessageCreate` с `subscribed: true`, без `notifyUserIds`; следующий ответ в этом треде приходит без упоминания.
4. Ответ `/ping@<бот> x` в другом треде — у бота `message.command`, у автора корня то же событие без `command`. Бот отвечает `POST …/messages {threadRootId}` — свой ответ ему не приходит, автор корня видит его в треде.
5. Приватная комната без бота: упоминание и команда в треде — боту ничего, `GET …/threads/{root}` боту 404.
6. MCP (`tools/list`): у `read` и `send_message` есть `thread`, `also_to_room`; `read {room, thread}` — корень и ответы; `send_message {room, thread, also_to_room: true}` — ответ и в ленте; `open_link …/m/<room>/<root>?thread=<reply>` — `kind: "thread"`.
7. ЛС: A пишет корень, B отвечает в тред; A делает «Удалить чат»; B отвечает в тот же тред — ответ приходит A в ленту ЛС с уведомлением (`threadBroadcast: true`).
8. `THREADS_ENABLED=false`: в `tools/list` нет `thread`/`also_to_room`, события ботов прежние.
9. Автотесты: `go test -tags integration ./internal/app -run 'TestThreadBot|TestThreadDMCleared|TestThreadMCPTools'`, `go test ./internal/bots ./internal/mcp -run 'Thread'`, `pnpm -F @calaba/bot-sdk test`.

## Треды сообщений: поиск и ссылки (ADR-0192 §3, §6, CBF-258 S5)
1. Сервер с `threads_enabled`. В комнате ответить в треде словом «бэкап» (без «Также отправить»).
2. ⌘K → «бэкап»: строка ответа с подписью «#комната · в треде · …»; «Все: 1» → «Результаты поиска» — та же строка.
3. Клик по ней: открыт тред на ответе (подсветка), результаты под ним; ✕ треда возвращает результаты, новый поиск закрывает тред.
4. Поиск в комнате (лупа в шапке) «бэкап» → открывается тред на ответе; ↑/↓ ходят по всем совпадениям.
5. Файл, приложенный к ответу, находится в «Файлах» и открывает тред.
6. Меню ответа в треде → «Копировать ссылку»: `…/m/<комната>/<корень>?thread=<ответ>`. Открыть её в вебе, в десктопе (вставить в чат и кликнуть) и на телефоне — тред на ответе.
7. Та же ссылка в старой версии (или без флага) открывает корень в ленте; без доступа к комнате — «Сообщение удалено или недоступно»; ответ удалён — тред без подсветки.
8. Приватная комната: админ/владелец, не приглашённый, не находит её ответы ни в одном поиске и во «Входящих».
9. ЛС после «Удалить чат»: ответы старых тредов не находятся.
10. Автотесты: `go test -tags integration -run TestThreadSearch ./internal/app`; `pnpm -F @calaba/desktop exec vitest run src/renderer/services/threadSearch.test.ts src/renderer/services/links.test.ts`.

## Треды: раздел, непрочитанное, уведомления (ADR-0192, CBF-258 S4)
1. Анна пишет корень, Борис отвечает в треде: у Анны жирная строка «Треды» со счётом 1 (вторая реплика счёт не меняет), бейдж комнаты не растёт, звук и уведомление «#общий · Борис · тред».
2. Гриша, не участвовавший в треде, ничего не получает; упомянутый `@Гриша` — уведомление и запись во «Входящих» (клик открывает тред).
3. Комната «Ничего» или «Не беспокоить» — без звука и уведомления; строка «Треды» всё равно жирная.
4. Ответ «также в комнату» — одно уведомление и один звук.
5. Панель треда открыта и окно в фокусе — счёт не растёт; окно свёрнуто — растёт; открытие треда — на первом непрочитанном.
6. «Треды» → список: свежие сверху, жирные непрочитанные, «@» при упоминании; клик — комната и панель. «…» → «Выключить уведомления об ответах»: тред уходит из списка, ответы не уведомляют.
7. Второй клиент прочитал тред — счёт гаснет здесь. Автор заблокирован — ничего не загорается.
8. Телефон: «Треды» первой строкой, экран списка, тред поверх; тап по пушу ответа открывает комнату и тред.
9. Автотесты: `pnpm -F @calaba/desktop exec vitest run src/renderer/services/dispatch.threads.test.ts src/renderer/features/shell/threadsRow.renders.test.tsx src/renderer/services/notify.test.ts`.
