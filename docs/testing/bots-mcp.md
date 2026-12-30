# Боты и MCP

Что здесь: Bot API, inline-кнопки, бот от имени владельца, MCP; треды для ботов и MCP — в [chat.md](chat.md). Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [Боты и Bot API, сервер (ADR-0031, docs/09 #59, фаза 1)](#боты-и-bot-api-сервер-adr-0031-docs09-59-фаза-1)
- [Bot inline buttons (ADR-0047)](#bot-inline-buttons-adr-0047)
- [Кнопка бота «вставить текст» (ADR-0201)](#кнопка-бота-вставить-текст-adr-0201)
- [Расширенный Bot API (ADR-0051, docs/09 #153)](#расширенный-bot-api-adr-0051-docs09-153)
- [Бот от имени владельца (ADR-0106)](#бот-от-имени-владельца-adr-0106)
- [MCP endpoint for bots (ADR-0114)](#mcp-endpoint-for-bots-adr-0114)
- [MCP on behalf of a person and «via MCP» (ADR-0156)](#mcp-on-behalf-of-a-person-and-via-mcp-adr-0156)
- [MCP short address, Settings → MCP, task files (CBF-183, CBF-182)](#mcp-short-address-settings--mcp-task-files-cbf-183-cbf-182)
- [MCP: страницы Вики как Markdown (CBF-276)](#mcp-страницы-вики-как-markdown-cbf-276)

## Боты и Bot API, сервер (ADR-0031, docs/09 #59, фаза 1)
1. `cd apps/server && TEST_DATABASE_URL=… TEST_REDIS_URL=redis://localhost:56379/14 go test -race -tags integration -run 'Bot|Matrix|Auth' ./internal/app` — ok (`TestBotRouteTable` обходит все маршруты: без решения/`deny` → 403 `BOT_NOT_ALLOWED`; жизненный цикл токена, 4010 на сокете, лимит тарифа, права через роли и ограниченные комнаты, команды, webhook с подписью и отключением, блокировка, лимиты, `/join` + удаление из LiveKit при отзыве).
2. Unit: `go test ./internal/auth ./internal/messages ./internal/bots` (формат токена, парсер `/cmd@bot`, SSRF-политика webhook, подпись).
3. Руками (владелец, `make dev-server`): `POST /api/workspaces/{id}/bots {"displayName":"Echo","username":"echo_bot"}` → 201 с `token`; `curl -H "Authorization: Bearer <token>" …/api/me` → `isBot: true`; `…/api/me/sessions` → 403 `BOT_NOT_ALLOWED`.
4. Бот: `PUT /api/bots/me/commands {"commands":[{"name":"roll"}]}`; человек пишет `/roll 2d6` → в gateway бота `MESSAGE_CREATE.message.command {name:"roll", args:"2d6"}`, у людей поля нет.
5. Webhook: `PUT /api/bots/me/webhook {"url":"https://<публичный хост>/hook","secret":"<16+ символов>"}` → на хост приходит POST с `X-Calab-Signature: sha256=…` (проверить HMAC тела); `http://` и приватные адреса → 422.
6. `POST …/bots/{botId}/token` → старый токен 401 сразу, сокет бота закрыт 4010; `DELETE …/bots/{botId}` → бот пропал из участников и звонка.

## Bot inline buttons (ADR-0047)
1. Bot sends text with an author-bound keyboard; only that author can press it.
2. Press: local pending then accepted, whole keyboard disabled; no automatic chat message.
3. Bot receives one private callback with authenticated user and saved data; another bot/human receives none.
4. Retry a timed-out press with the same nonce: same id, no new outbox entry; bot dedupes effects by callback id.
5. Text edit invalidates the old revision; keyboard-only edit preserves text; empty keyboard removes buttons.
6. Stale click refreshes the visible draft without executing its new button; new revision enables deliberate press.
7. Disabled/foreign buttons, lost access, blocked/revoked bot, removed last shared DM workspace, cleared/deleted message reject.
8. Forward keeps text but no active keyboard; ordinary human create/edit still works and cannot forge buttons.
9. `go test -race -tags integration ./internal/app -run 'TestInline|TestBotRouteTable'`; `pnpm -F @calaba/bot-sdk test`.
10. Visual: `e2e:visual -g chat-inline-buttons`, `e2e:visual:mobile -g m-chat-inline-buttons --project webkit-iphone-14`; behaviour: visual project `inline-buttons`.

## Кнопка бота «вставить текст» (ADR-0201)
1. Авто: `go test -tags integration ./internal/app -run TestInlineInsertText`; `pnpm -F @calaba/desktop test insertRequest`; `pnpm -F @calaba/bot-sdk test`.
2. Бот шлёт сообщение с кнопкой `INLINE_BUTTON_KIND_INSERT_TEXT` и `text` из трёх абзацев в комнату, в DM и в комментарии задачи.
3. Нажать при пустом поле → текст в поле с абзацами, фокус, курсор в конце; в чате нового сообщения нет; бот получил `BOT_CALLBACK`.
4. Набрать «привет», нажать (после правки сообщения ботом) → «привет», пустая строка, текст бота.
5. Человек не из `allowedUserIds` → кнопка неактивна, прямой запрос 403. Нажать без сети → «Не удалось отправить», поле прежнее.
6. Текст больше 6 строк → открывается расширенный редактор; «Свернуть» оставляет текст в поле.
7. Начать правку своего сообщения и нажать → правка не тронута, тост; после отмены правки текст в поле.
8. Старая сборка: нажатие → «Кнопки изменились», боту ничего не пришло.
9. Телефон: то же, цель кнопки ≥ 44 px. Visual: `chat-inline-buttons`, `boards-task-comments-rich` и их `m-` пары.

## Расширенный Bot API (ADR-0051, docs/09 #153)
1. Авто: `cd apps/server && TEST_REDIS_URL=redis://localhost:56379/11 go test -tags integration -count=1 ./internal/app -run 'TestBotAPIv2|TestBotRouteTable|TestEventBots'` — ok; `pnpm -F @calaba/bot-sdk test`.
2. Руками (`make dev-server`, владелец создаёт бота Echo, `TOKEN=calab_bot_…`, `WS`, голосовая `VOICE`, участник `BOB`): роль «Бот-админ» с `MANAGE_NICKNAMES`, `MANAGE_EVENTS`, `INVITE_MEMBERS` → назначить боту. В карточке роли — жёлтое предупреждение «Роль есть у 1 бота…».
3. Встреча: `curl -X POST $CALAB/api/workspaces/$WS/events -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"title":"Бот-встреча","roomId":"'$VOICE'","startsAt":"2026-10-05T09:00:00Z","endsAt":"2026-10-05T09:30:00Z","attendees":[{"userId":"'$BOB'","required":true},{"email":"x@example.com"}]}'` → 201, `organizerId` = бот, бота нет в `attendees`. В Mailpit (:8025) письмо на x@example.com: «<пространство> (от имени бота Echo) приглашает…», без гостевой ссылки; у Боба встреча в календаре.
4. `PATCH /api/events/<id> {"title":"Перенесли"}` → 200; `PUT /api/events/<id>/rsvp` → 403 `BOT_NOT_ALLOWED`; `DELETE /api/events/<id>` → 204.
5. Переименовать: `curl -X PATCH $CALAB/api/workspaces/$WS/members/$BOB -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"nickname":"Боря"}'` → 200, ник сменился у всех.
6. Профиль: `curl $CALAB/api/workspaces/$WS/members/$BOB -H "Authorization: Bearer $TOKEN"` → `member` + `openTasks` (задачи Боба только с досок, видимых боту; задача закрытой доски не видна).
7. Инвайт: `curl -X POST $CALAB/api/workspaces/$WS/invites -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"maxUses":1}'` → 201 с `code`; ссылка `/join/<code>` пускает нового человека. Снять у роли `INVITE_MEMBERS` → тот же запрос 403 (не `BOT_NOT_ALLOWED`).
8. `GET …/freebusy?users=$BOB&from=…&to=…` → 200, в `busy` нет `title`; `POST …/invites/lookup` → 403 `BOT_NOT_ALLOWED`.
9. В логе сервера на шаги 3–5 и 7 — строки `bot action` с `bot_id` и `bot_owner`.

## Бот от имени владельца (ADR-0106)
1. Авто: `cd apps/server && go test ./internal/app -run TestOnBehalfRouteTable` и `go test -tags integration -count=1 ./internal/app -run 'TestOnBehalf|TestBotLifecycle'`; `pnpm -F @calaba/bot-sdk test`.
2. Боб (админ) создаёт бота Ассистент (`TOKEN`). Владелец пространства в «Настройках → Боты» видит у бота только строку при включении, тумблера нет.
3. Без тумблера: `curl $CALAB/api/workspaces/$WS -H "Authorization: Bearer $TOKEN" -H 'Calab-On-Behalf: owner'` → 403 `ON_BEHALF_DISABLED`.
4. Боб: «Действовать от моего имени» → подтверждение с предупреждением → включено; владелец пространства видит «Действует от имени владельца».
5. Задача с согласующим Бобом: `curl -X POST $CALAB/api/tasks/$T/approval -H "Authorization: Bearer $TOKEN" -H 'Calab-On-Behalf: owner' -H 'Content-Type: application/json' -d '{"decision":"TASK_APPROVAL_DECISION_APPROVE"}'` → 200; в «Истории» — «Боб (через бота Ассистент) согласовал»; без заголовка → 403 `BOT_NOT_ALLOWED`.
6. Сообщение с заголовком: у других — «Боб (через бота Ассистент)», у Боба — строка «через бота Ассистент» в пузыре; телефон — так же.
7. `PATCH /api/me`, `POST …/rooms/$R/join`, `PATCH …/bots/$BOT` с заголовком → 403 `ON_BEHALF_ROUTE`; в логе — `bot action … on_behalf=true owner_id=…`.
8. Выключить тумблер → шаг 5 сразу 403 `ON_BEHALF_DISABLED`; отозвать токен → 401.

## MCP endpoint for bots (ADR-0114)

1. Take a bot token (workspace settings → Bots) into `CALAB_BOT_TOKEN`; the bot needs a role with a board or a room. Not run here: there is no real server in this environment, so only `bash -n tools/mcp-smoke.sh` was checked.
2. `CALAB_BOT_TOKEN=… tools/mcp-smoke.sh https://<host>` — three calls: `initialize` (`serverInfo.name` = `calab`), `tools/list` (eleven tools: find, read, create_task, comment_task, set_task_status, send_message, list_tasks, update_task, assign, get_task_attachment, edit_message), `tools/call` find (`boards`). The token is not printed.
3. `read` a task by key from `find`, then `comment_task` and `set_task_status` with a status name of its board; both appear in the task (as the bot). A wrong status name returns `isError` with the board's statuses.
4. `send_message` to a room the bot is not in or a private board task: `isError` with `404`/`403`, nothing is created.
5. No header: `401`. A person's token or session: `403`. `GET /api/mcp`: `405`. A JSON array body: `400`.
6. Client check: MCP Inspector or another MCP client over Streamable HTTP, URL `https://<host>/api/mcp`, header `Authorization: Bearer <token>` — it lists eleven tools. Guide: `/ru/docs/bots/mcp`.

## MCP on behalf of a person and «via MCP» (ADR-0156)

1. Automated: `go test ./internal/mcp/` (tools, names → ids, the header and the channel of inner calls, paging, ambiguous keys) and `make test-integration` → `TestMCPOnBehalfVia`, `TestMCPOnBehalfOfMemberStaysInTheConsent` (the task, comment, assignees, priority and labels are the owner's with `viaBotId` and `via = "mcp"`; the bot's own MCP comment has `via = "mcp"`, REST and the app none; no merge with an app edit; switch off → 403).
2. Manual: your own bot (creating one needs `MANAGE_BOTS`), «Действовать от моего имени» on; an MCP client with `Authorization: Bearer <token>` and `Calab-On-Behalf: owner`.
3. `list_tasks {"mine": true}` — my open tasks; `list_tasks {"board": "DEV", "assignee": "me", "status": "In Progress"}`.
4. `create_task {"board": "DEV", "title": …}`, `assign {"task": key, "users": ["me"]}`, `update_task {"task": key, "priority": "high", "add_labels": [...]}`, `comment_task`. In the app: the task's creator, assignee and comment author are you, «(через бота X · MCP)» after the name in the comment and in «История»; `read` shows `git` (MR, branches) and `releases`.
5. Without the header the same calls are the bot's, marked «(через MCP)»; a comment written in the app has no mark.
6. Turn «Действовать от моего имени» off: the next call with the header is `403 ON_BEHALF_DISABLED`; a member's id without their consent: `403 ON_BEHALF_NO_CONSENT`.

## MCP short address, Settings → MCP, task files (CBF-183, CBF-182)

1. Automated: `go test ./internal/mcp/ ./internal/mcpauth/` and `make test-integration` → `TestMCPShortAddressAndFiles`.
2. `curl -si -XPOST https://<host>/mcp` → `401`, `WWW-Authenticate` names `/.well-known/oauth-protected-resource/mcp`; that URL answers `resource` = `https://<host>/mcp`. `https://<host>/mcp/connect` stays the SPA.
3. `https://<host>/mcp` in a browser → «Настройки → MCP» (after sign-in). Desktop and phone: the address and the commands copy; «Подключения» lists «Claude Code» after step 4, the bin disconnects it.
4. `claude mcp add --transport http calab https://<host>/mcp` → `/mcp` → Authenticate → «Разрешить»; 11 tools.
5. On a task with a `.log` and a screenshot (and a comment with a file): `read {"task": key, "comments": 5}` lists file ids; `get_task_attachment` returns the log as text, the screenshot as an image, a `.zip` as an error with its size; a file of another task — «not attached». `edit_message` on your own comment edits it, on someone else's — `403`.

## MCP: страницы Вики как Markdown (CBF-276)
1. Автотесты: `make test-integration` → `TestWikiContent*` (internal/wiki: replace/append, права, версия и журнал, поглощение снапшотом, поиск) и `TestMCPWiki*` (internal/app: create с контентом, append, replace, корзина, on-behalf, OAuth).
2. Клиент: `pnpm -F @calaba/desktop exec vitest run src/renderer/lib/wiki/apiImport.test.ts` — импорт API-Markdown в документ (посев пустой, замена без удвоения, идентичность блоков).
3. Вручную: `wiki_page {action:create, workspace, title, markdown}` → открыть страницу в приложении — текст на месте, автор в «изменено» — написавший; `mode:append` при открытой странице — раздел появляется без перезагрузки.
4. Правка человеком открытой страницы, затем MCP-`replace` — документ становится MCP-версией (последний победил), старый текст — в истории версий.
