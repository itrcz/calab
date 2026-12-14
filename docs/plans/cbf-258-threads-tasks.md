# CBF-258 — треды сообщений: этапы

ADR: [0192 Треды сообщений](../adr/0192-message-threads.md) — источник решений; спецификация —
описание CBF-258. Здесь только нарезка: что входит в этап, какие пути он трогает, чем доказывается.

Каждый этап — свежий агент в своём worktree и ветке от `main` (после S1 — с уже смерженным
контрактом), одно ревью, мерж в `main`. Каждый этап заканчивается состоянием «CI зелёный, можно
выпускать»: фича при этом выключена.

## Как фича остаётся невидимой

Релизы режутся с `main` в любой момент другой сессией, поэтому до S6 пользователь не должен
увидеть ничего. **Решение владельца 14.12.2026: флаг включён по умолчанию** (выключатель — `THREADS_ENABLED=false`, ADR-0192, дополнение); текст ниже описывает режим «выключено», в котором сервер по-прежнему ведёт себя именно так.

- **Сервер**: `THREADS_ENABLED` (env, по умолчанию `true` с 14.12.2026, раньше `false`; конфиг — как `BILLING_SELF_SERVE`,
  `config/billing.go:24`). Выключено: запись с `thread_root_id` — 422 `THREADS_DISABLED`, маршруты
  `…/threads/…` и `GET /api/me/threads` — 404, READY без `thread_states`, `threads_enabled = false`.
  Миграции применяются всегда: схема «тёмная», новые колонки пусты, запросы ленты на новом индексе
  ведут себя как прежде (ответов вне ленты не существует).
- **Клиент**: весь интерфейс тредов (кнопка, пункт меню, полоса, панель, строка «Треды», экраны
  телефона) рисуется только при `Ready.threads_enabled` (как `billing_self_serve`,
  `gateway/handler.go:425`). Прод до S6 отдаёт `false` → в релизах ничего не видно.
- **Тесты и визуальная проверка**: мок-сервер (`apps/desktop/e2e-support`) и dev-compose включают
  флаг; интеграционные тесты сервера включают его в конфиге теста.
- **Включение** — последний шаг S6, после релиза клиента с тредами: env стенда, затем прода.

## Этапы

| # | Этап | Модель · ревью | Зависит | Пути |
|---|------|----------------|---------|------|
| S1 | Контракт и ядро сервера | Opus · Fable | — | `proto/`, `packages/protocol/src/gen`, `apps/server/{gen,internal/db,internal/messages,internal/gateway,internal/pbconv,internal/config,internal/dms,internal/rooms}`, docs/04, docs/05 |
| S2 | Подписки, прочтение, уведомления, пуш (сервер) | Opus · Fable | S1 | `apps/server/internal/{messages,gateway,push,db/queries}`, docs/05 |
| S3 | Клиент: полоса, действие, панель, композер; телефон | Opus · Opus | S1 | `apps/desktop/src/renderer/{features/chat,stores,services,lib,components,i18n}`, `apps/desktop/{e2e-support,e2e-visual}`, docs/08 |
| S4 | Клиент: раздел «Треды», непрочитанное, уведомления, пуш-маршрут | Opus · Opus | S2, S3 | `apps/desktop/src/renderer/{features/shell,features/dm,features/chat/thread,stores,services}`, `apps/mobile` (только если оболочка режет query у ссылки), `apps/desktop/e2e-visual` |
| S5 | Поиск и ссылки | Opus · Opus | S1, S3 | `apps/server/internal/{search,searchq,messages,boards,bots}`, `apps/desktop/src/renderer/{features/search,services,platform}`, `apps/desktop/src/shared` |
| S6 | Боты, MCP, документация, включение | Opus · Fable (маршрут ботов) | S2 | `apps/server/internal/{bots,mcp,webhook}`, docs/19 (ru, en), `TESTING.md`, env стенда и прода |

**Параллельно** (≤ 3 агентов, пути не пересекаются): после S1 — **S2 ‖ S3** (сервер ‖ клиент);
затем **S4 ‖ S5 ‖ S6** при разведении файлов: S4 не трогает `features/search`, `services/messageLink.ts`,
`services/linkLanding.ts`, `platform/web.ts`, `shared/hostActivity.ts`; S5 не трогает
`features/shell`, `features/dm`, `stores/threads.ts`, `services/notify.ts`, `services/dispatch.ts`
(точку входа `openThread(roomId, rootId, replyId?)` даёт S3); на сервере S5 правит
`messages/search.go`, `messages/mentions.go` (только список) и `search/`, S6 — `bots/`, `mcp/`,
`webhook/`. Визуальные прогоны — по одному агенту за раз (`CALABA_VISUAL_WORKERS=1`).

### S1. Контракт и ядро сервера

**Объём.** Весь контракт ADR §3 одним изменением `.proto` (поля `Message` 23–26,
`ThreadSummary`, `ThreadState`, запросы и ответы тредов, `CreateMessageRequest` 7–8, события
136–140, `Subscribe.threads`, `Typing`/`TypingStart.thread_root_id`, `MessageDelete.thread_kept`,
`MessageReaction*.thread_root_id`, READY 22–24, `SearchMessageRef.thread_root_id`,
`SearchRequest.threads`, `ResolvePush*`) — следующие этапы `.proto` не правят. `make gen`, коммит
сгенерированного. Миграции `00195_message_threads.sql` (таблицы и колонки) и
`00196_message_threads_indexes.sql` (`CONCURRENTLY`); **номера перепроверить по `main` в день
реализации**. Ядро: ответ через `POST /api/rooms/{id}/messages`, замок корня, агрегат,
`GET …/threads/{rootId}`, удаление ответа и корня, заглушка с `threads=1`, запрет закрепа,
перевод запросов ленты, непрочитанного и превью на `messages_feed_idx`, события `THREAD_UPDATE` и
`THREAD_MESSAGE_*` с маршрутом «открытая ветка» (список адресатов пока пуст — его наполняет S2),
«печатает» в ветке, флаг `THREADS_ENABLED`.

**Файлы.** `proto/calaba/v1/{message,gateway,search,push}.proto`; `db/migrations/00195*`, `00196*`;
`db/queries/{messages,dms,mentions}.sql` + новый `threads.sql`; `messages/{messages.go,reactions.go}`
+ новый `messages/threads.go`; `pbconv/pbconv.go`; `gateway/{hub.go,handler.go,session.go}`;
`config/`; docs/04 (сущности), docs/05 (события, REST).

**Опирается на**: ADR §1, §3, §4.

**Тесты и инварианты** (`go test -tags integration ./internal/messages ./internal/gateway
./internal/db`):

- ответ вне ленты не виден ни одному прежнему маршруту: лента (`before`/`after`), `unread_count` и
  `mention_count` READY, счётчик и превью ЛС, `LastMessages`, закрепы, `GET /api/me/mentions`, поиск
  без `threads=1`; маркер прочтения комнаты автора не сдвинулся; ЛС не вышло из архива;
- broadcast — одна строка: видна и в ленте, и в ветке; правка, удаление и реакция из одного места
  видны в другом; считается непрочитанным комнаты;
- один уровень (ответ на ответ — 422), род корня, комнаты задач и заметки — 422, лимит 10 000;
- удаление корня с ответами: заглушка в ленте только с `threads=1`, корень 404 для правки,
  реакции, пересылки, закрепа и поиска, ветка читается и принимает ответы;
- удаление последнего ответа: строка `message_threads` и подписки удалены, `THREAD_UPDATE` без
  `thread`, заглушки нет; гонка «ответ ‖ удаление последнего ответа ‖ удаление корня» (параллельные
  транзакции) не оставляет ветку без агрегата и агрегат без ответов;
- `participants` и `last_reply_*` после удаления пересчитаны; правка агрегат не меняет;
- **приватность**: участник без `VIEW_ROOM`, админ и владелец в приватной комнате (ADR-0029, -0078)
  получают 404 на все маршруты ветки, не получают ни одного события `THREAD_*` и `TYPING_START`
  (тест шлюза), id ветки ничего не раскрывает;
- архив временной комнаты: чтение ветки — 200, ответ — 410; блокировка в ЛС — ответ 403; «Удалить
  чат» — ветка старше отметки 404;
- шлюз: `THREAD_MESSAGE_CREATE` получают только сессии с открытой веткой, `notify_user_ids` на
  проводе нет; `TYPING_START` с корнем не уходит сессии без открытой ветки; порядок событий
  broadcast (`THREAD_MESSAGE_CREATE` раньше `MESSAGE_CREATE`);
- план запросов: `EXPLAIN` ленты, `ListReadStates`, `ListDMs` на `messages_feed_idx`; замер до и
  после на данных docs/14 «Лента на 20 тыс. сообщений» — не хуже;
- флаг выключен: 422 / 404, READY без полей; миграция вверх и вниз (`migrate_integration_test`).

**Визуально**: нет (интерфейса нет). **Спрятано**: всё — флагом.

### S2. Подписки, прочтение, уведомления, пуш (сервер)

**Объём.** `thread_subscriptions`: автоподписка в транзакции ответа (автор, автор корня, прямо
упомянутые через `Viewers`, оба участника ЛС), `PUT …/subscription`, `PUT …/read`,
`THREAD_STATE_UPDATE`; флаг `unread`/`mentioned` и его снятие; `notify_user_ids` и `subscribed` в
`THREAD_MESSAGE_*`; READY `thread_states`; `GET /api/me/threads`; `ThreadSummary.subscribed` в
REST; `@everyone`/`@here`/`@роль` не раскрываются в ответе вне ленты; `message_mentions.thread_root_id`;
пуш: адресные намерения, факты `thread_only`/`thread_subscribed`, `push-resolve` с `threads`,
бейдж.

**Файлы.** `messages/{threads.go,mentions.go}` + новый `messages/thread_subs.go`;
`db/queries/{threads,mentions,push,messages}.sql`; `gateway/{handler.go,hub.go}`;
`push/{delivery.go,intent.go,policy.go,badge.go,presentation.go,service.go}`; docs/05.

**Опирается на**: контракт и ядро S1; ADR §2, §5.

**Тесты и инварианты** (`./internal/messages ./internal/gateway ./internal/push`):

- **подписанный и неподписанный**: после ответа у подписчика `unread`, ветка в READY и в
  `GET /api/me/threads`, пуш поставлен; у неподписанного участника комнаты — ничего из этого, и
  комната у обоих прочитана;
- автоподписка по каждому правилу; ручное выключение не перебивается чужим ответом и упоминанием,
  снимается своим ответом; упоминание выключившего всё равно уведомляет;
- упомянутый без `VIEW_ROOM` не подписывается и не уведомляется; `@everyone` в ответе вне ленты не
  создаёт строк и пушей, с broadcast — создаёт;
- `PUT …/read`: указатель только вперёд, `unread` снимается, событие на свои сессии; удаление
  единственного непрочитанного ответа снимает `unread`;
- **приватность**: подписчик, потерявший `VIEW_ROOM` (смена прав, приватная комната, выход из
  пространства), не получает событий и пушей, ветки нет в READY и списке; после возврата доступа —
  на месте. Админ приватной комнаты не видит её веток в `GET /api/me/threads`;
- блокировка (ADR-0154): ответ заблокированного автора не ставит `unread`, не идёт в
  `notify_user_ids` и в пуш;
- broadcast: одно уведомление на устройство (один `event_key`), решение одинаково при любом порядке
  намерений; уровни: «Ничего» и заглушение гасят ответ ветки, «Упоминания» пропускает подписчику;
  векторы `proto/testdata/notifications.json` не изменились;
- `push-resolve`: без `threads` — id корня, с ним — id ответа и корень;
- цена: число SQL-операторов на ответ не зависит от числа участников комнаты (тест со 100 и 1000
  участников); второй подряд ответ не делает записей в `thread_subscriptions`; READY — один запрос
  по частичному индексу; `GET /api/me/threads` при 5000 подписок ≤ 30 мс (иначе — денормализация
  из ADR §2).

**Визуально**: нет. **Спрятано**: флагом.

### S3. Клиент: полоса, действие, панель, композер; телефон

**Объём.** `stores/threads.ts`, обработка `THREAD_UPDATE` и `THREAD_MESSAGE_*` в
`services/dispatch.ts`, `useMessages.patchThread` и сохранение `msg.thread` при upsert; `ThreadStrip`
под родителем; «Ответить в треде» в панели наведения и меню; `ThreadPanel` в правом слоте (колонка
от 1280 px, плавающая ниже), в «Личных» и в архиве временной комнаты (без поля); `Composer` с
`thread` и чекбоксом «Также отправить» (общий `Checkbox` в `components/ui.tsx`); «печатает» в
ветке и `Subscribe.threads`; заглушка «Сообщение удалено»; меню ответа внутри ветки (реакции,
правка, удаление, пересылка, копировать ссылку — без закрепа и без «ответить в треде»); экран
телефона `thread`; точка входа `openThread(roomId, rootId, replyId?)`; запросы ленты с `threads=1`.
Прочтение ветки при открытии — вызов `PUT …/read`; на этом этапе он проверяется на моке, живая
логика указателя приходит с S2.

**Файлы.** `features/chat/{MessageBubble,MessageActions,MessageMenu,Composer,ChatPane,ArchivedChat}.tsx`,
новый `features/chat/thread/`; `features/shell/{AppShell,MobileShell}.tsx` (только слот панели и
экран); `stores/{threads,messages,ui}.ts`; `services/{chat,dispatch,gateway}.ts`; `lib/phoneNav.ts`,
`services/phoneNav.ts`; `lib/api/endpoints.ts`; `components/ui.tsx`; `i18n`; `e2e-support/`
(мок: ветки, события, флаг); docs/08 («Треды»).

**Опирается на**: контракт S1 (сгенерированные типы); работает против мок-сервера, живой S2 не нужен.

**Тесты и инварианты** (`pnpm -s typecheck && pnpm -s lint && pnpm -s test`):

- редьюсеры: `THREAD_UPDATE` меняет ровно один элемент окна комнаты и не трогает остальные ссылки;
  `MESSAGE_UPDATE` без `thread` не стирает агрегат; `MESSAGE_DELETE` с `thread_kept` даёт заглушку,
  `THREAD_UPDATE` без `thread` её убирает; `THREAD_MESSAGE_CREATE` не меняет `useMessages`;
- broadcast: сообщение одно — в ленте и в окне ветки один и тот же объект по id;
- черновик и ответ-цитата ветки не пересекаются с комнатными; чекбокс выключен при цитате ответа
  вне ленты;
- ререндеры: `CALABA_REACT_PROFILING=1` + `tools/perf-call.ts`, сценарий «ответ в ветке при
  открытой ленте» — коммитится одна строка-родитель и панель; цифры до и после — в отчёт;
- без `threads_enabled` в DOM нет ни одного элемента тредов (юнит-тест рендера строки и шапки).

**Визуально** (обязательно, шагами `checkpoint` в существующие тесты экранов; dark-960 + iPhone 14,
панель — ещё и светлая): лента с полосой (1 ответ, 4 ответа с 5 аватарами, непрочитанная),
панель наведения с новой кнопкой, панель треда колонкой и плавающей, панель в ЛС, заглушка корня в
ленте и в панели, пустая ветка до первого ответа, загрузка и ошибка панели, чекбокс и broadcast в
ленте, архив временной комнаты без поля; телефон: меню сообщения, экран треда с клавиатурой.

**Спрятано**: `threads_enabled`.

### S4. Клиент: раздел «Треды», непрочитанное, уведомления, пуш-маршрут

**Объём.** Строка «Треды» в колонке комнат, в «Личных» и в `PhoneRoomList` (жирная, бейдж); экран
списка (десктоп — в основной области, телефон — экран `threads`); состояние из READY и
`THREAD_STATE_UPDATE`; `unread` по `THREAD_MESSAGE_CREATE.subscribed`, снятие при открытии;
звук и уведомление для адресата по ADR §5, один раз для broadcast; «Входящие» для упоминания в
ветке; переключатель «Включить / выключить уведомления об ответах» в шапке панели и в меню
родителя; пуш: `push-resolve` с `threads`, переход в комнату и ветку (десктоп, веб-пуш, телефон);
бейдж приложения.

**Файлы.** `features/shell/{Sidebar,PhoneRoomList,MobileShell,AppShell}.tsx`,
`features/dm/DmSidebar.tsx`, новый `features/chat/thread/ThreadsList.tsx`, `features/chat/thread/*`
(шапка); `stores/{threads,inbox,inboxUnread}.ts`; `services/{dispatch,notify,badge,hostNotifications,
webPush,mentions}.ts`; `e2e-support/`; при необходимости `apps/mobile` (передача query ссылки).

**Опирается на**: S2 (живые состояния, список, пуш), S3 (панель, стор, `openThread`).

**Тесты и инварианты:**

- `shouldNotify` для ответа ветки: адресат на уровнях «Все» / «Упоминания» / «Ничего» / заглушено /
  «не беспокоить»; неадресат — никогда; `@everyone` в ответе вне ленты — не упоминание;
- broadcast у подписчика — одно уведомление и один звук при обоих порядках событий; бейдж комнаты
  считает его, «Треды» — тоже;
- ответ вне ленты не меняет бейдж, превью и порядок комнаты или ЛС; заблокированный автор не
  зажигает «Треды»;
- открытая видимая панель ветки — прочитано сразу; окно без фокуса — нет;
- селектор строки «Треды» возвращает число; ответ в чужой ветке не перерисовывает колонку комнат
  (профиль `tools/perf-call.ts`);
- два клиента на мок-сервере: ответ → бейдж «Треды» у подписчика, комната не жирная; открыл —
  `THREAD_STATE_UPDATE` снимает бейдж на втором клиенте.

**Визуально**: колонка комнат и «Личные» со строкой «Треды» (спокойная, с бейджем), список «Треды»
(пусто, загрузка, несколько веток, с упоминанием), шапка панели с меню `…`; телефон: список комнат
со строкой, экран «Треды», переход из пуша (экран треда поверх комнаты); светлая тема — список.

**Спрятано**: `threads_enabled`.

### S5. Поиск и ссылки

**Объём.** Сервер: `threads=1` в поиске по комнате, по пространству, в `GET /api/search` (секции
сообщений и файлов) и в `GET /api/me/mentions`; `thread_root_id` в результатах; одна функция
ссылки на сообщение для `boards/tasks.go:793`, `bots/delegation.go:414`, `mcp/tools_open.go:41`.
Клиент: результат поиска (панель, ⌘K, поиск в комнате) и «Входящие» открывают комнату и ветку с
подсветкой ответа; «Копировать ссылку» в ветке даёт `/m/<room>/<root>?thread=<reply>`; разбор
ссылки в вебе, десктопе и оболочке телефона; посадочная `/m/`.

**Файлы.** Сервер: `internal/search/{sections,search,request}.go`, `messages/{search,mentions}.go`,
`boards/tasks.go`, `bots/delegation.go`, `mcp/tools_open.go` (только построение ссылки),
`db/queries/mentions.sql`. Клиент: `features/search/*`, `features/chat/RoomPanels.tsx` (поиск в
комнате), `services/{messageLink,linkLanding,contentLink}.ts`, `platform/web.ts`,
`src/shared/hostActivity.ts`, `stores/searchPanel.ts`.

**Опирается на**: S1 (поля и параметр), S3 (`openThread`).

**Тесты и инварианты:**

- **поиск и переход**: ответ вне ленты находится с `threads=1` и не находится без него; результат
  несёт корень; клик открывает комнату и панель на этом ответе (юнит + шаг e2e-visual);
- **права**: ответ в приватной комнате не находится админом и владельцем ни в одном из четырёх
  маршрутов; ответ в ЛС — только участникам; ответ старше «Удалить чат» не находится;
- удалённый ответ и ответ удалённой ветки не находятся; файл ответа находится в секции файлов;
- ссылка: старый разборщик (`pathname`) даёт корень, новый — корень и ответ; ссылка на ветку в
  комнате без доступа — «сообщение недоступно», как сейчас; ссылка на удалённый ответ открывает
  ветку без подсветки.

**Визуально**: панель результатов с ответом из ветки (подпись «в треде»), переход — лента и панель
с подсвеченным ответом; телефон — то же экраном.

**Спрятано**: клиент шлёт `threads=1` только при `threads_enabled`.

### S6. Боты, MCP, документация, включение

**Объём.** Боты: `THREAD_MESSAGE_*` в `deliverable` и `workspaceView` вебхука только адресатам,
команда в ветке добавляет бота в адресаты, шлюз для бот-сессий — то же правило; docs/19 (ru и en).
MCP: `read` (`thread`), `send_message` (`thread`, `also_to_room`), `find` и `inbox` с `threads=1`,
`open_link` с `?thread=`; описания инструментов. `TESTING.md` — сценарий ≤ 15 строк. Полный
интеграционный набор один раз. Включение (с 14.12.2026 — по умолчанию, решение владельца; `THREADS_ENABLED=false` выключает; ниже — исходный план): `THREADS_ENABLED=true` в dev-compose и на стенде → smoke
→ после релиза клиента с тредами — в env прода; запись в CHANGELOG делает релизный агент.

**Файлы.** `internal/bots/webhook.go`, `internal/webhook/`, `internal/mcp/{tools,tools_open,api}.go`,
`internal/messages/commands.go` (адресат команды), docs/19-bot-api.md, docs/19-bot-api.en.md,
`TESTING.md`, `infra/docker/compose.dev.yml`.

**Опирается на**: S2 (адресаты). Включение — на S4 и S5.

**Тесты и инварианты** (`./internal/bots ./internal/mcp ./internal/webhook`):

- бот получает ответ ветки, только когда он адресат (подписан, упомянут, команда ему); бот без
  `VIEW_ROOM` и бот в приватной комнате без доступа — ничего; свои ответы бот не получает;
- бот читает ветку и отвечает в неё по REST; ответ бота «через владельца» (ADR-0106) несёт
  `via_bot_id` и подписывает владельца;
- MCP: чтение ветки, ответ в ветку, поиск находит ответ и отдаёт корень, ссылка с `?thread=`
  открывается; права — вызывающего;
- после включения на проде — e2e-web (`app.calab.io`, chromium), два пользователя: ответ в ветке →
  бейдж «Треды» у подписчика, комната не жирная, открытие снимает бейдж; поиск находит ответ и
  открывает ветку;
- полный набор: `make gen` + `git diff --exit-code`, `make lint`, `go test -race ./...`,
  `go test -tags integration ./...`, `pnpm -s typecheck && pnpm -s lint && pnpm -s test`.

**Визуально**: нет нового интерфейса; перед включением — один прогон спек экранов S3–S5 и осмотр
PNG (ничего не съехало после мержей).

**В день включения на проде** (выполнено 14.12.2026 вместе со сменой умолчания): `git apply --3way docs/plans/cbf-258-bot-docs-threads.patch` (разделы о тредах в документации ботов на сайте, ru и en; сайт выкатывается релизным тегом), `pnpm -F @calaba/landing test`, удалить patch-файл.

**После включения**: строка в CHANGELOG версии («Коротко»), задача CBF-258 — в Ready to Deploy.
