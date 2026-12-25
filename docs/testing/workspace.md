# Пространство: роли, комнаты, участники, тарифы

Что здесь: роли и права, доступ и порядок комнат, лимиты комнат, меню участника и профиль, отделы, статус, тарифы, ачивки. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [3.5 P0.5 (лимит комнаты, перемещение, ники, гости, AFK)](#35-p05-лимит-комнаты-перемещение-ники-гости-afk) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [3.18 Тарифы и лимиты, суперадмин (ADR-0024)](#318-тарифы-и-лимиты-суперадмин-adr-0024) — нужно: Go, Docker; часть тестов — dev-LiveKit, `lk`; ~3 мин
- [3.20 Ачивки (ADR-0061)](#320-ачивки-adr-0061) — Каталог пространства, миграция с хоста, вручение, открытка; нужно: Go, Docker; ~1 мин
- [Server: часовой пояс профиля (`User.timezone`)](#server-часовой-пояс-профиля-usertimezone)
- [Порядок комнат и категории (docs/09 P1 #19, ветка `feat/rooms-dnd`)](#порядок-комнат-и-категории-docs09-p1-19-ветка-featrooms-dnd)
- [Меню участника и профиль (docs/09 #20, ветка `feat/member-profile`)](#меню-участника-и-профиль-docs09-20-ветка-featmember-profile)
- [Срок статуса на сервере (ветка `feat/presence-until`)](#срок-статуса-на-сервере-ветка-featpresence-until)
- [Server: свои роли пространства (ADR-0026, ветка `feat/roles-server`)](#server-свои-роли-пространства-adr-0026-ветка-featroles-server)
- [Client: свои роли (ADR-0026, ветка `feat/roles-client`)](#client-свои-роли-adr-0026-ветка-featroles-client)
- [Комнаты «Только по списку» (ADR-0029, docs/09 #46)](#комнаты-только-по-списку-adr-0029-docs09-46)
- [Отделы и колонка участников по отделам (ADR-0174, CBF-222)](#отделы-и-колонка-участников-по-отделам-adr-0174-cbf-222)
- [«Доступ» комнаты для всех, кто её видит (CBF-309)](#доступ-комнаты-для-всех-кто-её-видит-cbf-309)

### 3.5 P0.5 (лимит комнаты, перемещение, ники, гости, AFK)

```sh
cd apps/server
go test ./internal/perm/ ./internal/rtc/ ./internal/gateway/ && pnpm -F @calaba/protocol test   # ok; protocol — 16 тестов
go test -tags integration -count=1 -v -run 'TestUserLimit|TestMoveMember|TestNicknames|TestGuests|TestAFKPresence' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: пять строк `--- PASS` и `ok`. `TestUserLimit` и `TestMoveMember` требуют dev-LiveKit (иначе `SKIP`); `TestMoveMember` идёт ~3 с — реальный LiveKit отвечает на перемещение отсутствующего участника по таймауту.

Что покрыто:
- **Биты прав**: тест-векторы `proto/testdata/permissions.json` (owner = 8191, у member нет MOVE_MEMBERS и MANAGE_NICKNAMES).
- **Лимит**: `409 ERROR_CODE_ROOM_FULL`; админ и второе устройство проходят; лимит для текстовой комнаты и больше 99 → 422.
- **Перемещение**:
  - без MOVE_MEMBERS → 403, цель текстовая → 422, у перемещаемого нет CONNECT в цели → 403;
  - `VOICE_MOVED` + `VOICE_STATE_UPDATE`;
  - в полную комнату: модератор без admin → 409, admin → 204;
  - JSON-тела `MoveParticipant` / `UpdateParticipant` совпадают с proto LiveKit (unit), реальный LiveKit принимает наш запрос (не auth-ошибка).
- **Ники**: свой / чужой, `allowSelfNickname=false`, событие `WORKSPACE_MEMBER_UPDATE`.
- **Гости**:
  - дефолты ссылки, превью без auth;
  - гость (c): TTL сессии 24 ч, видит одну комнату, права 51, пишет в комнату, не может создать workspace, статус и ссылку;
  - веб-cookie и Origin;
  - (b) — роль `guest`, (a) — использование не тратится;
  - `allowGuests=false` → 401, `maxUses` → 404, отзыв;
  - rate limit 5 гостей в час с IP;
  - promote → member;
  - чистка: токен → 401, сообщение сохранено, имя «Гость (удалён)», членства нет.
- **AFK**: `idle` на втором устройстве не перебивает `dnd` и `invisible`; после закрытия первого устройства — `idle`, heartbeat его не сбрасывает.

Ручной сценарий гостя (сервер как в 3.2, `$OT` — токен владельца, `$VOI` — voice-комната):
```sh
CODE=$(curl -s -XPOST $A/api/rooms/$VOI/invites -H "Authorization: Bearer $OT" -d '{}' | jq -r .invite.code)
curl -s $A/api/room-invites/$CODE | jq -c '{roomName,workspaceName,allowGuests}'
curl -s -XPOST $A/api/room-invites/$CODE/join -H 'X-Forwarded-For: 10.9.0.1' -d '{"nickname":"Гость"}' | jq -c '{roomId, isGuest:.me.user.isGuest, hasToken:(.tokens.accessToken|length>0)}'
```
Ожидается:
- `{"roomName":"voice","workspaceName":"Team","allowGuests":true}`;
- `{"roomId":"<$VOI>","isGuest":true,"hasToken":true}`.

### 3.18 Тарифы и лимиты, суперадмин (ADR-0024)

```sh
cd apps/server
go test -race -count=1 ./internal/plans/
TEST_REDIS_URL=redis://localhost:56379/1 TEST_RTC_REDIS_DB=13 go test -race -tags integration -count=1 -v -run 'TestPlan|TestAdminPlans' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: 4 `--- PASS` и `ok` (`TestPlanRoomMembersLimit`, `TestPlanMediaCaps` — `SKIP` без dev-LiveKit / `lk`). Проверяется: 6-й в комнате (и владелец) → `409 ROOM_FULL` `reason PLAN_LIMIT`; 1080p → `H720`/15 в `/stream/request`, `/camera/request`, `/join` (`media`, `planLimits`) и `Workspace.plan` в READY; `storage_mb` → `413` c `used`/`limit`; admin: не-суперадмин → 404, поиск (slug/имя/email), 422 на неверный план, `WORKSPACE_UPDATE` с лимитами, журнал; `me.isSuperadmin`, `planContact`.
Вручную: `curl -s localhost:3000/api/version | jq .planContact` → `"mailto:support@calab.io"`.

Клиент (`feat/plans-client`):
```sh
cd apps/desktop
pnpm exec vitest run src/renderer/lib/plan.test.ts src/renderer/services/plan.test.ts   # замки, тосты, форма CUSTOM
pnpm exec vitest run --config e2e-support/vitest.config.ts -t 'superadmin'             # мок: admin API, лимиты
CALABA_VISUAL_MOCK_PORT=40570 pnpm e2e:visual -g "settings-plan|admin-" --project dark-960
```
Ожидается: всё зелёное, 3 снимка совпадают. Вручную (мок/стенд, free): 1080p в пикере стрима и камере ▾ — с замком, клик → тост «Связаться»; 6-й в комнате → тост «В бесплатном тарифе до 5 человек»; суперадмин: профиль → «Администрирование», смена плана → у участников сразу меняется вкладка «Тариф».

Приостановка и баны (docs/09 #32, ветка `feat/suspend-ban`):
```sh
cd apps/server && TEST_REDIS_URL=redis://localhost:56379/10 go test -tags integration -count=1 -v -run 'TestWorkspaceSuspension|TestWorkspaceBans' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
cd ../desktop && pnpm exec vitest run src/renderer/lib/moderation.test.ts src/renderer/features/people/members.test.ts
pnpm exec vitest run --config e2e-support/vitest.config.ts -t 'suspension|bans'
CALABA_VISUAL_MOCK_PORT=41370 pnpm e2e:visual -g "admin-suspend|settings-bans|workspace-suspended" --project dark-960
```
Ожидается: 2 `--- PASS`, всё зелёное, 3 снимка совпадают. Вручную: суперадмин приостанавливает пространство → у всех плашка (у владельца — причина и «Связаться»), звонок завершается, отправка/голос/инвайты — отказ; «Забанить…» в меню участника → он пропадает, вход по инвайту — «Вход в это пространство для вас закрыт»; «Разбанить» во вкладке «Забаненные».

Индивидуальный тариф с ценой и названием (ADR-0086 «Дополнение 2026-10-10», ветка `feat/custom-plan-pricing`):
```sh
cd apps/server && export TEST_DATABASE_URL=postgres://calaba:calaba@localhost:55432/calaba
go test -race -tags integration -count=1 -run 'TestCustom|TestAdminCustomPlan|TestTransitionCustomPlan' ./internal/billing/core/ ./internal/billing/admin/ ./internal/billing/http/
go test -race -count=1 -run 'TestCleanText|TestCustomText|TestCustomPlanName' ./internal/plans/
cd ../desktop && pnpm exec vitest run src/renderer/lib/billing/customPlan.test.ts src/renderer/lib/plan.test.ts
pnpm e2e:visual:billing -g "billing-custom"
```
Ожидается: всё `ok`/зелёное, снимки `billing-custom-*` (dark-960 и iPhone 14) совпадают. Проверяется: списания, продление и рост состава — по индивидуальной цене без скидки; новая цена — только для суток, начатых с `effective_from`; возврат на Team компенсирует остаток по индивидуальной цене; владелец не меняет и не останавливает тариф (`409 BILLING_PLAN_ADMIN_ASSIGNED`), пополнение работает; название — в шильдике, вкладке «Тариф», «Условиях тарифа»; пусто → «Индивидуальный».
Вручную (стенд, суперадмин): «Администрирование» → «Оплата» → аккаунт → «Назначить индивидуальный» (название, цена, лимиты, причина → «Предпросмотр» → «Сохранить тариф») → у участников шильдик с названием; «Изменить» с датой → строка «Следующая цена» и «запланирована» в истории; «Вернуть на стандартный» сверх лимитов Team → список и «Назначить всё равно».

### 3.20 Ачивки (ADR-0061)

```sh
cd apps/server
go test -race -count=1 ./internal/achievements/
go test -race -tags integration -count=1 -v -run 'TestAchievements' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: `TestPrepareAchievement`, `TestFitRect`, `TestAchievements*` (в т. ч. `TestAchievementsMigration`, `TestAchievementsLimit`) — PASS. Проверяется: каталог пространства — владелец и админ создают/меняют/архивируют/удаляют, участник без `MANAGE_WORKSPACE` → 403, бот → 403 `BOT_NOT_ALLOWED`, чужое пространство → 404; картинка — своя загрузка, без прозрачности → 422 `IMAGE_NEEDS_ALPHA`, сервер делает новый файл 512×512 WebP, его читают участники и гости, посторонние — 404, чистка сирот её не трогает; 101-я → 409 `ACHIEVEMENT_LIMIT`; `WORKSPACE_ACHIEVEMENTS_UPDATE` участнику; `ETag` → 304; удаление вручённой → 409 `ACHIEVEMENT_IN_USE`; вручение — как раньше (403 без `MANAGE_MEMBERS`, 422 себе / гостю / боту / архивной / чужой ачивке / пустое «за что»), открытка, упоминание, `achievementCount`, отзыв. Миграция: ачивки хоста по-старому → копии по пространствам с вручениями (вручения и открытки перепривязаны), невручённая удалена, картинки — файлы пространств, «падение» задачи посередине продолжается со следующего запуска, старые блобы удалены.
Руками (стенд, после выкатки): владелец → настройки пространства → «Библиотека» → «Ачивки» → добавить PNG с прозрачным фоном → меню участника «Вручить ачивку…» → открытка в общем чате, у получателя — упоминание. Ачивки, вручённые до обновления, остались в профилях и открытках со своими картинками.
Клиент: `pnpm --filter @calaba/desktop exec vitest run src/renderer/lib/achievements.test.ts src/renderer/lib/tilt.test.ts src/renderer/lib/achievementPrepare.test.ts src/renderer/lib/mentions.test.ts src/renderer/features/people/GrantAchievementDialog.test.ts` — PASS. Руками (настройки пространства → «Библиотека» → «Ачивки»): добавить PNG с прозрачным фоном (непрозрачный — предупреждение, сервер 422), перетащить в списке — порядок сохраняется; у вручённой «Удалить» неактивна. Меню участника → «Вручить ачивку…»: «Вручить» неактивна без «За что», ⌘↩ вручает → тост «Открыть в чате», в общем чате открытка; у получателя — упоминание и звук. Клик по картинке открытки — просмотр: блик один раз, наклон ≤ 6° за курсором, при уходе — плавно в 0; с «Уменьшить движение» — без эффектов. Профиль: ряд в карточке, секция «Достижения», «×2» при повторе, «⋯ → Отозвать».

## Server: часовой пояс профиля (`User.timezone`)

```sh
cd apps/server
go test ./internal/users/ -run TestValidateTimezone -v 2>&1 | grep -E '^(--- |ok|FAIL)'
go test -race -tags integration -count=1 -v -run TestProfileTimezone ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: оба `--- PASS`. Проверяется:
- **Валидация.** IANA-имена принимаются, в том числе `America/Argentina/Buenos_Aires` и `UTC`. `Local`, несуществующие зоны, пути и имена не в том регистре → 422, одинаково на macOS и Linux.
- **Round-trip.** `PATCH /api/me {timezone}` → ответ и `GET /api/me`; другим участникам приходит `USER_UPDATE`, поле видно в READY-списке участников. `""` сбрасывает.
- **Образ.** База зон встроена в бинарник (`time/tzdata`): в distroless zoneinfo нет.

## Порядок комнат и категории (docs/09 P1 #19, ветка `feat/rooms-dnd`)
Авто: `go test -tags integration -run TestMigrationFlatRoomOrder ./internal/rooms/`, `-run "TestRoomOrderFlat|TestCategories" ./internal/app/`; клиент — `lib/roomOrder.test.ts`, `services/roomOrder.test.ts`, mock — «room order». Снимок `sidebar-drag` (`-g "sidebar-drag"`).
Руками (админ A, участник B в одном пространстве):
1. Новое пространство: ни одной категории; созданные комнаты — плоским списком.
2. A тащит комнату вверх/вниз, в категорию и обратно, тащит категорию: линия акцента, у B порядок меняется сразу; Esc во время перетаскивания — ничего не меняется.
3. Сервер остановлен → перетаскивание откатывается, тост. У B (без MANAGE_ROOM) строки не тащатся, в меню нет «Переместить».
4. Меню комнаты «Переместить вверх/вниз», «В категорию ›»; двойной клик по категории — переименование; удаление категории — комнаты внизу верхнего уровня.
5. ПКМ по пустому месту: «Скрыть заглушённые» прячет заглушённые комнаты (кроме открытой), состояние переживает перезапуск.

## Меню участника и профиль (docs/09 #20, ветка `feat/member-profile`)
Авто: `go test -tags integration -run "TestUserNotes|TestMemberSinceAndRolesFromProfile" ./internal/app/`; клиент — `pnpm -s test` (`noteSaver.test.ts`, `voice.test.ts` «per-user volume», `voiceLogic.test.ts`), mock — «member profile»; снимки `-g "members-menu|profile-dialog"` (dark 960).
Руками (A и B в одной голосовой комнате):
1. ПКМ по B (список комнаты, колонка участников, аватар/имя в чате) → одно и то же меню; «Профиль» открывает диалог: баннер, «Участник с» (две даты), роль-чип.
2. «Добавить заметку» → профиль с курсором в заметке; ввод → через ~1 с «Сохранено»; закрыть/открыть — текст на месте; у B и у третьего участника заметки A не видно.
3. Громкость B 50 % → тише; 200 % при общей громкости наушников 50 % — как 100 %; при 100 % — подпись «Выше 100 %…». Переподключение A — громкость B сохранена.
4. «Заглушить для меня» → B не слышно, у B в строке иконка «Вы заглушили»; звук стрима B остаётся.
5. Владелец: «+» → «Админ» у B; × на чипе снимает; у всех роль меняется сразу (MEMBER_UPDATE).

## Срок статуса на сервере (ветка `feat/presence-until`)
- Сервер: `TEST_PG_URL=… TEST_REDIS_URL=redis://localhost:56379/4 go test -tags integration -run TestManualPresenceUntil ./internal/app/` (~16 с: ждёт sweeper) — DND/невидимый с `until` виден другим (`until`, невидимый = offline без `until`/`last_seen`), приходит в `READY.presence` и `USER_UPDATE` второму устройству; через 2 с sweeper возвращает online и чистит `users.presence_*`.
- Клиент: `pnpm -F @calaba/desktop exec vitest run src/renderer/services/presenceTimer.test.ts` — синхронизация из READY/USER_UPDATE, офлайн-выбор уходит после READY.
- Руками: два устройства одного пользователя → на первом «Не беспокоить › 15 минут» → на втором статус и «до ЧЧ:ММ» появляются сразу; закрыть оба клиента до конца срока → после входа статус «В сети».

## Server: свои роли пространства (ADR-0026, ветка `feat/roles-server`)
- Авто (свои БД/Valkey): `TEST_PG_URL=…/calaba_test_roles TEST_REDIS_URL=redis://localhost:56379/12 TEST_RTC_REDIS_DB=11 go test -tags integration -run 'TestRoles|TestRoleRoomMatrix' ./internal/app/` — CRUD и ограничения (≤ 50, встроенные, иерархия, без эскалации), назначение, матрица прав комнаты с двумя ролями, READY/события, гранты LiveKit при смене ролей; `go test -tags integration -run TestMigration21Roles ./internal/db/` — 00021 up/down на фикстуре с переопределениями.
- Векторы: `go test ./internal/perm` и `pnpm -F @calaba/protocol test` (общий `proto/testdata/permissions.json`).
- Руками (curl, владелец): `POST /api/workspaces/{id}/roles {"name":"DJ","permissions":"64"}` → 201, `position` 2; `PUT …/members/{uid}/roles {"roleIds":["<DJ>"]}` → у участника в ответе `roleIds` = DJ + member; приватная комната с `allow VIEW_ROOM` для DJ → участник видит её (`ROOM_CREATE` в gateway), `DELETE …/roles/<DJ>` → `ROLE_DELETE`, `ROOM_DELETE`.
- Стенд после деплоя: старые приватные комнаты остались приватными (цель `member` переведена в id роли), гость по-прежнему видит только разрешённые комнаты.

## Client: свои роли (ADR-0026, ветка `feat/roles-client`)
- Авто: `pnpm -F @calaba/desktop exec vitest run src/renderer/lib/roles.test.ts src/renderer/lib/permissions.test.ts src/renderer/features/people` (права с несколькими ролями, старшая роль для цвета, форма роли, «Роли ›»); мок: `pnpm -F @calaba/desktop exec vitest run --config e2e-support/vitest.config.ts e2e-support/mock-roles.test.ts`.
- Визуальные: `CALABA_VISUAL_MOCK_PORT=41870 MOCK_LIVEKIT_ROOM_PREFIX=role_ pnpm -F @calaba/desktop e2e:visual -g "settings-roles|settings-role-edit|members-menu"`.
- Руками (владелец): Настройки пространства → «Роли» → «Создать роль» → имя «DJ», цвет, право «Показывать экран» → вкладка «Участники с ролью» → «Добавить участника» → у участника имя стало цвета DJ, рядом точка (tooltip «DJ»).
- Перетащить DJ выше «Модератор» → порядок сохранился после перезапуска. Удалить DJ → у участника цвет пропал.
- Правый клик по участнику → «Роли ›» → чекбоксы; админ не видит «Администратор» включаемым (только владелец). Профиль → чипы, × снимает роль, «+» выдаёт.
- Права комнаты: цели — роли по имени (своя роль с точкой); allow «Видеть» для DJ в приватной комнате → держатель DJ видит комнату сразу.
- Участник со своей ролью с `MANAGE_ROLES`: видит вкладку «Роли», редактирует только роли ниже своей; попытка выдать право, которого нет у него, — строка ошибки сервера.

## Комнаты «Только по списку» (ADR-0029, docs/09 #46)
1. `cd apps/server && TEST_DATABASE_URL=… TEST_REDIS_URL=… go test -race -tags integration -run Restricted ./internal/app` — ok (матрица: владелец / админ / админ по списку лично и ролью / участник / гость; флаг только владельцу, 403 `OWNER_ONLY`; gateway `ROOM_DELETE`/`ROOM_CREATE`, READY без комнаты и звонка).
2. Векторы: `go test ./internal/perm` и `pnpm -F @calaba/protocol test`.
3. `pnpm -F @calaba/desktop e2e:visual -g room-settings-restricted` — зелёный.
4. Вручную: владелец → приватная комната → Настройки → «Доступ» → «Только по списку»; у админа (второй аккаунт) комната пропадает сразу из списка, ⌘K, упоминаний; если он был в звонке — выкидывает.
5. «Кто видит» → «Добавить» админа → комната появляется у него, права как у участника (нет «Настроек комнаты»). Убрать × → снова пропала.
6. Админ: `PATCH /api/rooms/{id} {"restricted":false}` → 403 `OWNER_ONLY`. Снять флаг владельцем → админы снова видят комнату.

## Отделы и колонка участников по отделам (ADR-0174, CBF-222)
1. Пространство без отделов: колонка участников — один список «Участники — N» по алфавиту (без «В сети / Не в сети»), затем «Боты», «Гости»; присутствие — точка на аватаре.
2. Админ: Настройки → Участники → «Отделы» → добавить «Продажи», «Разработка»; «продажи» ещё раз — «Отдел с таким названием уже есть».
3. В строках участников — выбор отдела (у гостей и ботов нет); у второго клиента колонка сразу делится на секции по алфавиту, «Без отдела» — последней, пустые отделы не видны.
4. Свернуть «Продажи» шевроном, перезапустить приложение — секция свёрнута; другой пользователь видит её раскрытой.
5. Карточка участника: строка «Отдел»; у админа — выбор, у участника — только название.
6. Удалить «Разработка» → подтверждение «N участников останутся без отдела»; её люди переходят в «Без отдела» у всех.
7. Участник без `MANAGE_MEMBERS`: кнопки «Отделы» и выбора нет; API — 403.
8. Интеграционно: `go test -tags integration -run 'TestDepartment' ./internal/app/`.

## «Доступ» комнаты для всех, кто её видит (CBF-309)
1. Войти обычным участником (без права «Управлять комнатой»), открыть текстовую комнату пространства: в шапке нет «Настроек комнаты», есть щит «Доступ к комнате». ПКМ по комнате в колонке — пункт «Доступ» (на телефоне — то же в «⋯» комнаты).
2. Диалог с одной вкладкой «Доступ», только чтение: уровень текстом («Для всех в пространстве» / «Только приглашённые» с замком), автор, при «Владелец видит приватное» — владелец, строка «Кто может менять доступ: …» (без вас самих).
3. Ниже роли и люди с правилами: слева список, справа права текстом «разрешено» / «запрещено». Ни радио, ни «×», ни «Добавить», ни «Сделать меня владельцем». Без правил — «Особых правил нет…».
4. Голосовая комната — в списке прав есть голосовые (говорить, стрим); у текстовой их нет.
5. Временная комната чужого автора: автор назван в «Кто может менять доступ».
6. Войти гостем (по ссылке): «Доступ» показывает уровень, автора и общую строку «Менять доступ могут…» — без списка ролей и людей.
7. Менеджер комнаты (или автор временной) видит прежние «Настройки комнаты» с редактором «Права» — без изменений. Доска: «Доступ» только для чтения выглядит как раньше.
8. Автотесты: `pnpm -F @calaba/desktop exec vitest run src/renderer/lib/roomAccess.test.ts src/renderer/lib/roomMenu.test.ts`.
