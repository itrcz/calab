# Вход, аккаунт, приглашения, гости

Что здесь: Identity 2.0, пароль и email, письма сервиса, приглашения, двухфакторная аутентификация, гости. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [3.13 Смена пароля и email (`PATCH /api/me/password`, `PATCH /api/me/email`)](#313-смена-пароля-и-email-patch-apimepassword-patch-apimeemail) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [Identity 2.0: совместимость локальных событий и чтения](#identity-20-совместимость-локальных-событий-и-чтения)
- [Identity 2.0 final acceptance](#identity-20-final-acceptance)
- [Почта: подтверждение, сброс пароля, приглашения по email (ADR-0023, ветка `feat/email-server`)](#почта-подтверждение-сброс-пароля-приглашения-по-email-adr-0023-ветка-featemail-server)
- [Client: почта (ADR-0023, ветка `feat/email-client`)](#client-почта-adr-0023-ветка-featemail-client)
- [Приглашения: один код (docs/09 п. 36, ADR-0027, ветка `fix/invite-flow`)](#приглашения-один-код-docs09-п-36-adr-0027-ветка-fixinvite-flow)
- [Показать пароль и дни рождения (docs/09 #75, #76)](#показать-пароль-и-дни-рождения-docs09-75-76)
- [Подтверждение входа гостей (1.0.0)](#подтверждение-входа-гостей-100)
- [Двухфакторная аутентификация (ADR-0178, CBF-226)](#двухфакторная-аутентификация-adr-0178-cbf-226)

### 3.13 Смена пароля и email (`PATCH /api/me/password`, `PATCH /api/me/email`)

```sh
cd apps/server
go test -race -tags integration -count=1 -v -run TestChangeCredentials ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: `--- PASS: TestChangeCredentials` и `ok`.

Что проверяется:
- неверный текущий пароль → 403, короткий новый → 422;
- успешная смена → 204: вторая сессия сразу получает 401, текущая работает, вход со старым паролем → 401, с новым → 200;
- email: занятый (в любом регистре) → 409, невалидный → 422, успех → новый email в ответе и `USER_UPDATE {me}` на устройство, вход по новому email;
- шестая проверка пароля за 15 минут → 429 (невалидные запросы не считаются);
- гость → 403 на оба эндпоинта.

### Identity 2.0: совместимость локальных событий и чтения

- Go 1.26.8: gateway race units проверяют собственный receipt без membership, A/B isolation, версии/expiry, final socket/replay и bounded cold preparation с resync при overload.
- На отдельной PG18 БД/Redis выполнить App race с фильтром `TestIdentityCompatibility.*|TestIdentityFileReferences.*|TestForwardMessages|TestIdentityProfileImagesRequireCurrentScopedMembership`.
- READY сохраняет все 258 разрешённых memberships; удалённые memberships и истёкшие receipts удаляются из lease state.
- Operator-off local reauth принимает только local bearer/password и точный непустой trusted Origin, сохраняет limiter; bot/scoped/recovery запрещены, SSO остаётся 503.
- Архивная временная комната: разрешённая history читается, POST/voice дают ROOM_ARCHIVED; существующий message-edit handler сохраняет 404. Permanent archive, B и recovery не открываются.
- Invite preview учитывает неизвестные коды и не списывает успешный preview дважды; GET/HEAD file/thumbnail используют каждую разрешённую live reference через WithPolicy/CanRead.

- Suspended workspace: `TestWorkspaceSuspension|TestIdentitySuspensionLocalReadIsolation|TestGatewayFlow` (PG18 race) сохраняют local off/optional history/member/READY; проверяют scoped/recovery/enforced/ACL/directory-denials и запрет TYPING при receive lease (ADR-0056).

## Identity 2.0 final acceptance

1. Лид назначает **точный итоговый SHA** после merge docs/browser evidence; текущие исторические reports не signoff. Команды ниже — план, здесь не выполнены; записать SHA/env/exit/skips и два независимых security/protocol review на нём.
2. Только отдельная QA DB/Valkey/RTC; env брать из собственного `tools/identity-test-env.sh env 18 qa` либо из выделенного coordinator harness ([правила](../plans/identity-v2-validation.md)), не поднимать/сбрасывать чужой. Go 1.26.x как CI, golangci-lint 2.14.0, sqlc 1.31.1; записать реальные версии.
3. Из корня: `make gen` → `git diff --exit-code -- proto apps/server/gen apps/server/internal/db/sqlc packages/protocol/src/gen`; `make lint`; `pnpm -s typecheck`; `pnpm -r test`. Ожидается без drift/errors.
4. Unit/race: `(cd apps/server && go test -race -count=1 ./internal/auth ./internal/identitypolicy ./internal/identitycrypto ./internal/identitynet ./internal/oauthprovider/... ./internal/sso ./internal/directory ./internal/gateway ./internal/rtc)`.
5. Перед полным прогоном подготовить выделенный PG17, Valkey DB15/RTC14, LiveKit и Garage S3 (`GARAGE_NAME`/порт только QA), ffmpeg/ffprobe ≥7.1; TEST_S3_* хранить приватно. Не запускать отдельные targeted integration перед тем же полным набором.
6. Один назначенный QA runner на точном чистом SHA выполняет `(cd apps/server && go test -race -tags integration -count=1 -json ./...)` один раз на PG17; миграции/identity/legacy входят в этот набор. Записать counts/durations/failures/skips; недоступно/skipped ≠ passed.
7. Повторять полный набор только после релевантной правки/сбоя; не принимать прежние branch reports за evidence. Отдельно `python3 infra/identity-test/identity-proxy-test.py`; обязательный CI проверяет только PG17 (решение владельца, 2026-10-01).
8. Реальный generic RP: `GOTOOLCHAIN=go1.26.5 IDENTITY_TEST_HARNESS=<coordinator-assigned-harness> infra/identity-test/calaba-keycloak-test.sh 18`; затем `IDENTITY_BROWSER_EXPECTED_SHA=<exact-SHA> IDENTITY_TEST_HARNESS=<same-harness> infra/identity-test/browser-identity-e2e.sh 18`. Требуется отсутствие required skips, реальный App/Keycloak и независимая RS256 проверка; discovery/JWKS fetch из зарегистрированной RP страницы проверяет browser CORS и metadata flags.
9. Один ручной QA screenshot pass новых identity экранов; готовые screenshots не повторять без layout changes/failure. Browser: local/SSO step-up → consent bind/decision; native adapter/deeplink/unit, account/server switch/cancel/expiry/arbitrary return URL отдельно от реального OS roundtrip (unverified без него). Токены/refresh/verifier не попадают в URL/renderer; visual suites выключены. Entra/AD FS/Windows AD без живого стенда — unverified.
10. Сквозные отрицательные сценарии: A enforced/B independent, scopes, invite bootstrap без данных, legacy SUPERADMIN_EMAILS source/revocation, grant expiry, REST mutation race, READY/RESUME/lost pubsub/RTC eviction и DB failure; ожидается отказ без чужих данных/side effects, lease ≤30 секунд.
11. Production activation — отдельное поручение оператору после [preflight](../plans/identity-v2-operator-preflight.md): Vault/config/Caddy/pins, protected backup/identity-aware fallback, synthetic success/error/parser/Referer log sentinels и recovery; затем off → optional → enforced. Реальный Microsoft стенд и незакрытые operator gates записывать как unverified/blocked.

## Почта: подтверждение, сброс пароля, приглашения по email (ADR-0023, ветка `feat/email-server`)
Авто: `go test ./internal/mail ./internal/auth` (шаблоны × 4 локали, SMTP против фейкового сервера, коды) и `go test -tags integration -run "Email|PasswordReset|ChangeEmail|InviteLookup|MailOutbox|ChangeCredentials" ./internal/app/` (`TEST_PG_URL`/`TEST_REDIS_URL` — свои).
Руками (`pnpm infra:dev` поднимает Mailpit: письма на http://localhost:8025; `make dev-server` шлёт в него):
1. Регистрация → письмо «Код подтверждения: NNNNNN» (язык — по `Accept-Language`/`locale`); до кода `POST /api/workspaces` → 403 `EMAIL_NOT_VERIFIED`; `POST /api/auth/verify {code}` → `emailVerified: true`, создание работает.
2. 5 неверных кодов → `CODE_INVALID` ×4, затем `CODE_EXPIRED`; `verify/send` раньше 60 с → 429.
3. `password/forgot` (свой и чужой адрес) → 200 оба (`similar_account` только для того же логина на другом домене, docs/09 #137), письмо только своему; `password/reset` → 204, все устройства разлогинены, вход с новым паролем.
4. `invites/lookup` своего участника → `member: true`; неизвестного → `{}`; `invites/email` → письмо со ссылкой `/join/<code>`, шагами и кодом текстом; регистрация по ней → код подтверждения → в пространстве (ADR-0027); повтор приглашения < 24 ч → 429.
5. Письма: светлая/тёмная тема клиента, подвал «Powered by GPTunneL · calab.io».

## Client: почта (ADR-0023, ветка `feat/email-client`)
Авто: `pnpm -F @calaba/desktop test` (emailCode, reset, emailLookup), `pnpm -F @calaba/desktop exec vitest run --config e2e-support/vitest.config.ts` (describe «email»), снимки `e2e:visual -g "verify-banner|invite-email|auth-forgot|web join card"`. Код в моке — всегда `123456`.
Руками (`pnpm infra:dev` + `make dev-server`, письма в Mailpit http://localhost:8025):
1. Регистрация → онбординг начинается с «Подтвердите почту»; «Позже» → плашка над чатом. Неверный код → «Осталось N попытки»; «Отправить снова» сразу → таймер из `Retry-After`.
2. До кода «Создать пространство» → диалог закрывается, плашка в фокусе с подсказкой. Верный код → плашка исчезает, тост.
3. Вход → «Забыли пароль?» → email → код из письма + новый пароль → вход; старые устройства вышли.
4. Профиль → «Изменить email» → код на новый адрес; строка «ожидает подтверждения», «Отменить» (паролем).
5. Приглашения → «Пригласить по email»: свой участник → «Уже участник»; зарегистрированный → «Добавить»; новый адрес → письмо, запись в «Отправленные», «Отозвать».
6. Ссылка из письма в вебе без входа: карточка с именем и числом участников; регистрация — email заблокирован, после неё сразу в пространстве.

## Приглашения: один код (docs/09 п. 36, ADR-0027, ветка `fix/invite-flow`)
- Сервер: `go test ./internal/mail` (3 шага + «Код приглашения: …» × 4 локали); `go test -tags integration -run 'TestInviteFlow|TestEmailInviteAutoJoin' ./internal/app/` — email-код: чужой адрес 403 `INVITE_EMAIL_MISMATCH`, регистрация без вступления → verify → `joinedWorkspaceIds` + `WORKSPACE_CREATE`, повтор (превью 200, участник 200, чужой 403, новая регистрация 404); код ссылки — вступление при регистрации.
- Клиент: `pnpm -F @calaba/desktop exec vitest run src/renderer/features/onboarding` (порядок шагов, пропуски, восстановление шага, микрофон без перезапуска); мок — describe «email».
- E2E (мок): `npx tsx e2e-support/mock-server.ts --port 41975 --scenario data --static dist-web --quiet &` → `CALABA_WEB_URL=http://127.0.0.1:41975 pnpm -F @calaba/desktop e2e:web --project=chromium link` — ожидается 3 passed (на стенде 2 новых — skipped).
- Снимки: `e2e:visual -g "onboarding|web join card"` (`onboarding-join`, `web-join-signup`).
- Руками (Mailpit): пригласить новый адрес → письмо с шагами и кодом → ссылка → «Продолжить в браузере» → карточка «Приглашение в «…»», email заблокирован, поля кода нет → регистрация → «Подтвердите почту» → код → тост «Почта подтверждена — вы в «…»», онбординг без «Присоединиться», после — пространство открыто, диалога вступления нет.
- Онбординг: порядок «Почта → Микрофон → Экран (macOS) → Уведомления → PTT → Присоединиться (нет пространств) → Готово», языкового шага нет; закрыть приложение на шаге «Экран» → при запуске тот же шаг.

## Показать пароль и дни рождения (docs/09 #75, #76)
1. `pnpm -F @calaba/desktop test -- PasswordInput birthday` — ok (глаз: type/aria-pressed; «сегодня» по поясу, 29 февраля, возраст).
2. `cd apps/server && go test ./internal/birthdays && TEST_DATABASE_URL=… TEST_REDIS_URL=redis://localhost:56379/4 go test -race -tags integration -run 'Birthday' ./internal/app` — ok (PATCH/валидация/скрытие, воркер: 09:00 по поясу, дедуп, UTC без пояса; `GET …/birthdays`).
3. `pnpm -F @calaba/desktop e2e:visual -g "auth-login|profile-birthday|chat-birthday-card"` — зелёные.
4. Вручную: вход — глаз в поле пароля показывает/прячет, Enter входит; «Профиль → День рождения» 15 / март / 1996 — у коллеги в профиле «🎂 15 марта · 30 лет»; «Скрыть от других» — строка у коллеги пропала.
5. Сегодняшняя дата + локальное время ≥ 09:00 → в течение часа (или после рестарта сервера) в первой текстовой комнате карточка «🎂 Сегодня день рождения у …!», у имени в списке участников и в голосе 🎂; «Настройки пространства → Участники» — «Ближайшие дни рождения».

## Подтверждение входа гостей (1.0.0)

Сервер (ADR-0040; клиент — отдельная задача, до него — curl + `wscat`/devtools). Owner `owner@calaba.test`, member `bob@calaba.test`; голосовая комната `voice` пространства «Team».

| # | Сценарий | Ожидается |
|---|---|---|
| G.1 | Owner: `PATCH /api/rooms/{voice} {guestApproval:true}`, ссылка без `requireApproval`; превью `GET /api/room-invites/{code}` | `Room.guestApproval = true` (`ROOM_UPDATE`), `requiresApproval: true` в превью |
| G.2 | Аноним по ссылке с ником «Гость» | `201` + `admission.status = PENDING`; у owner `ROOM_ADMISSION_REQUEST`, у bob — нет; READY гостя: `pendingAdmissions[0]` с `roomName`, комнаты `voice` нет; `GET /api/rooms/{voice}/messages` и `POST …/join` — `404` |
| G.3 | Owner: `POST /api/rooms/{voice}/admissions/{guest} {status: ADMITTED, displayName: "Анна (Ромашка)", badgeId}` | `200`; гость получает `ROOM_ADMISSION_DECIDED ADMITTED` и `ROOM_CREATE`, права = биты ссылки; имя и бейдж в списке участников |
| G.4 | Второй гость стучит → owner `DECLINED`; гость стучит снова | Гостю `DECIDED DECLINED` и `WORKSPACE_DELETE` (членство снято); повторный стук ≤ 10 мин — `429 ADMISSION_DECLINED` |
| G.5 | Третий гость стучит и ждёт 30 мин (или `DELETE /api/rooms/{voice}/admissions/me`) | Через ≤ 30,5 мин `DECIDED DECLINED` с `noAnswer: true`, стучать можно сразу; отмена — `204`, решающим `DECIDED CANCELLED` |
| G.6 | Ссылка с `requireApproval:false` в той же комнате; bob → `POST …/admissions/{guest}`; бот-токен → `GET` / `POST` admissions | Гость входит сразу; bob — `403`; бот: `GET` по правам, `POST` — `403 BOT_NOT_ALLOWED` |

Автотесты: `go test -tags integration ./internal/app -run GuestAdmission`, unit `internal/guests/admissions_test.go`, мок `e2e-support/mock-admissions.test.ts`.

## Двухфакторная аутентификация (ADR-0178, CBF-226)
1. Настройки → Безопасность → «Включить…»: пароль (если вход был > 5 мин назад) → QR в Google Authenticator / Яндекс Ключ → код (вставка «123 456» принимается, шестая цифра отправляет) → 10 резервных кодов, «Готово» — только после «Я сохранил коды»; второе устройство сразу выходит из аккаунта.
2. Выйти, войти: после пароля — шаг «Вход с кодом» («Войти резервным кодом», «Назад»); неверный пароль — прежняя ошибка, о 2FA ни слова. Так же в вебе и в оболочке телефона.
3. Тот же код второй раз (новый вход в те же 30 с) — «неверный код»; резервный код входит один раз; 5 неверных кодов — снова пароль.
4. Сброс пароля по почте → вход всё равно спрашивает код. Веб: refresh-cookie появляется только после шага с кодом.
5. Админ пространства без своей 2FA: «Требовать 2FA» → «сначала включите 2FA себе»; с ней (и паролем) — включается, предупреждение называет участников без 2FA.
6. Участник без 2FA в открытом клиенте: пространство сразу закрыто окном настройки; после кода окно остаётся на резервных кодах, «Готово» открывает пространство без перезагрузки. Звонок в этом пространстве его отключает; другие пространства и «Выйти» доступны.
7. Отключить 2FA, пока пространство требует, — отказ; бот самого пространства работает, бот «от имени» человека без 2FA — 403.
8. Оператор: `DELETE /api/admin/users/{id}/two-factor` → 204, все сессии человека завершены, письмо «2FA сброшена».
9. Интеграционно: `go test -tags integration -run 'TestTwoFactor' ./internal/app/`; юнит — `go test ./internal/twofactor ./internal/identitypolicy`.
