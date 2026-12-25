# Сервер

Что здесь: контракт, Go, интеграционные тесты, curl-сценарии, gateway, образ, Postgres и Valkey, лимиты и security-заголовки. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [3. Сервер](#3-сервер)
  - [3.1 Базовый прогон: контракт, Go, интеграционные тесты, curl, образ](#31-базовый-прогон-контракт-go-интеграционные-тесты-curl-образ) — proto, линт, unit/integration, curl: регистрация, права, refresh, rate limit; нужно: Docker, Go, buf, sqlc, jq; ~20 мин
  - [3.2 Gateway, сообщения, файлы, rtc](#32-gateway-сообщения-файлы-rtc) — READY/RESUME, история, файлы, join/webhook, cookie/CSRF; нужно: как 3.1 + Node ≥ 22, LiveKit dev; ~20 мин
  - [3.3 Сценарии API против стенда (HTTPS)](#33-сценарии-api-против-стенда-https) — 3.1 шаг 4 и 3.2 шаг 2 по HTTPS; нужно: jq, Node; инвайт из 0.2; ~20 мин
  - [3.6 Исправления security-ревью (лимиты, brute force, заголовки)](#36-исправления-security-ревью-лимиты-brute-force-заголовки) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
  - [3.14 Версия и лицензии (`GET /api/version`, образ)](#314-версия-и-лицензии-get-apiversion-образ) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
  - [3.15 Valkey вместо Redis (ADR-0017)](#315-valkey-вместо-redis-adr-0017) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
  - [3.16 Ревью 4 (M1, M2, L1–L10)](#316-ревью-4-m1-m2-l1l10) — нужно: Go, Docker; часть тестов — dev-LiveKit; ~5 мин
- [Server: оборванные клиентом запросы (499 вместо 500)](#server-оборванные-клиентом-запросы-499-вместо-500)
- [Параллельные интеграционные прогоны (несколько worktree / агентов)](#параллельные-интеграционные-прогоны-несколько-worktree--агентов)
- [Server: PostgreSQL 17 (ADR-0037)](#server-postgresql-17-adr-0037)

## 3. Сервер

Локальные прогоны — на машине с Docker и Go (dev-compose), без стенда; 3.3 — те же curl-сценарии против стенда.

### 3.1 Базовый прогон: контракт, Go, интеграционные тесты, curl, образ
#### 0. Предусловия

```sh
go version            # ожидается go1.26+ (локально go1.27.x)
buf --version         # 1.x
sqlc version          # v1.31.x
docker info --format '{{.ServerVersion}}'   # Docker запущен
pnpm install
```

Postgres 18, Valkey 9 (совместим с Redis) и LiveKit (dev) — порты смещены, чтобы не пересекаться с чужими сервисами на машине:

```sh
docker compose -f infra/docker/compose.dev.yml up -d
docker compose -f infra/docker/compose.dev.yml ps      # postgres (55432), valkey (56379), livekit (7880-7882) — running
docker exec calaba-dev-postgres-1 psql -U calaba -c 'select uuidv7()'   # одна строка с uuid
docker exec calaba-dev-valkey-1 valkey-cli info server | grep valkey_version  # 9.x или новее
```

Чужие контейнеры/сервисы на 5432/6379 **не трогать**.

#### 1. Контракт и генерация

```sh
buf lint                     # Ожидается: пустой вывод, exit 0
make gen                     # Ожидается: exit 0
git status --porcelain apps/server/gen packages/protocol/src/gen apps/server/internal/db/sqlc
                             # Ожидается: ничего нового относительно состояния до make gen (генерация идемпотентна)
pnpm -F @calaba/protocol typecheck   # Ожидается: exit 0, без ошибок tsc
pnpm -F @calaba/protocol test        # Ожидается: 2 файла, все тесты passed
```

#### 2. Go: сборка, линт, unit-тесты

```sh
cd apps/server
gofmt -l .                   # Ожидается: пустой вывод
go vet ./... && go vet -tags integration ./...   # Ожидается: пустой вывод, exit 0
golangci-lint run --config ../../.golangci.yml --build-tags integration ./...   # Ожидается: "0 issues."
go test -race ./...          # Ожидается: ok для auth, blob, files, gateway, httpx, messages, perm, redisx, rtc, voice, workspaces; остальные [no test files]
cd ../..
```

#### 3. Интеграционные тесты

```sh
make test-integration
```

Ожидается: `ok  github.com/calaba/calaba/server/internal/app` (остальные пакеты — ok / no test files), exit 0. После прогона временных БД не остаётся:

```sh
docker exec calaba-dev-postgres-1 psql -U calaba -tAc "select count(*) from pg_database where datname like 'calaba_it_%'"   # Ожидается: 0
```

#### 4. Ручной прогон сервера через curl

Нужен `jq`. Запуск (в отдельном терминале или в фоне; порт 3900, чтобы не пересечься с другими процессами):

```sh
cd apps/server
DATABASE_URL=postgres://calaba:calaba@localhost:55432/calaba \
REDIS_URL=redis://localhost:56379/0 \
JWT_SECRET=manual-test-secret-manual-test-secret \
REGISTRATION_MODE=invite HTTP_ADDR=127.0.0.1:3900 \
go run ./cmd/server
```

Ожидается в логе (JSON): `"msg":"migration applied"` (только при первом запуске на чистой БД) и `"msg":"listening","addr":"127.0.0.1:3900"`.

**Важно:** bootstrap-регистрация без инвайта работает только на пустой БД. Если в БД уже есть пользователи (повторный прогон), шаг 4.2 вернёт 403 — тогда очисти БД и Redis: `docker exec calaba-dev-postgres-1 psql -U calaba -c 'drop schema public cascade; create schema public;'`, `docker exec calaba-dev-valkey-1 valkey-cli flushall` — и перезапусти сервер.

```sh
A=http://127.0.0.1:3900
```

Примечание: protojson намеренно вставляет случайные пробелы после `,`/`:` в JSON-ответах — сравнивай по смыслу (или через `jq`), а не побайтно. Поля с пустым значением присутствуют (`"field":""`).

4.1 Health:
```sh
curl -s $A/healthz            # {"status":"ok"}
curl -s $A/readyz             # {"postgres":"ok","redis":"ok"}
curl -s $A/metrics | grep -c calaba_http_request_duration_seconds   # число > 0 (после пары запросов)
```

4.2 Регистрация владельца (первый пользователь, без инвайта):
```sh
OWNER=$(curl -s -XPOST $A/api/auth/register -d '{"email":"owner@example.com","password":"password123","displayName":"Owner","deviceName":"curl"}')
echo $OWNER | jq '.me.email, .tokens.sessionId'      # "owner@example.com", uuid
OT=$(echo $OWNER | jq -r .tokens.accessToken); ORT=$(echo $OWNER | jq -r .tokens.refreshToken)
```
Второй пользователь без инвайта:
```sh
curl -s -w ' %{http_code}\n' -XPOST $A/api/auth/register -d '{"email":"x@example.com","password":"password123","displayName":"X"}'
# {"code":"ERROR_CODE_REGISTRATION_CLOSED",...} 403
```

4.3 Профиль:
```sh
curl -s $A/api/me -H "Authorization: Bearer $OT" | jq .me.user.displayName        # "Owner"
curl -s -XPATCH $A/api/me -H "Authorization: Bearer $OT" -d '{"statusText":"on air","settings":{"pushToTalk":true}}' | jq '.me.user.statusText, .me.settings.pushToTalk'   # "on air", true
curl -s -w ' %{http_code}\n' $A/api/me        # ERROR_CODE_UNAUTHENTICATED 401
```

4.4 Workspace + инвайт + второй пользователь:
```sh
WS=$(curl -s -XPOST $A/api/workspaces -H "Authorization: Bearer $OT" -d '{"slug":"team","name":"Team"}' | jq -r .workspace.id)
curl -s -XPOST $A/api/workspaces -H "Authorization: Bearer $OT" -d '{"slug":"team","name":"Dup"}' -w ' %{http_code}\n'   # ERROR_CODE_CONFLICT, field "slug", 409
curl -s -XPOST $A/api/workspaces -H "Authorization: Bearer $OT" -d '{"slug":"Bad Slug","name":"x"}' -w ' %{http_code}\n'  # ERROR_CODE_VALIDATION 422
CODE=$(curl -s -XPOST $A/api/workspaces/$WS/invites -H "Authorization: Bearer $OT" -d '{"maxUses":5,"expiresInSeconds":3600}' | jq -r .invite.code)
curl -s $A/api/invites/$CODE -H "Authorization: Bearer $OT" | jq .workspace.slug      # "team"
BOB=$(curl -s -XPOST $A/api/auth/register -d "{\"email\":\"bob@example.com\",\"password\":\"password123\",\"displayName\":\"Bob\",\"inviteCode\":\"$CODE\"}")
BT=$(echo $BOB | jq -r .tokens.accessToken); BID=$(echo $BOB | jq -r .me.user.id)
curl -s $A/api/workspaces -H "Authorization: Bearer $BT" | jq '.workspaces | length'  # 1
curl -s $A/api/workspaces/$WS/members -H "Authorization: Bearer $OT" | jq '[.members[].role]'   # ["WORKSPACE_ROLE_OWNER","WORKSPACE_ROLE_MEMBER"]
```

4.5 Комнаты и права:
```sh
GEN=$(curl -s -XPOST $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $OT" -d '{"type":"ROOM_TYPE_TEXT","name":"general"}' | jq -r .room.id)
SEC=$(curl -s -XPOST $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $OT" -d '{"type":"ROOM_TYPE_VOICE","name":"secret","isPrivate":true}' | jq -r .room.id)
VOI=$(curl -s -XPOST $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $OT" -d '{"type":"ROOM_TYPE_VOICE","name":"voice","mediaOverride":{"audioBitrateKbps":64}}' | jq -r .room.id)
curl -s $A/api/rooms/$VOI -H "Authorization: Bearer $OT" | jq -c .room.media
# {"audioBitrateKbps":64,"maxStreamPreset":"SCREEN_SHARE_PRESET_H1080","maxStreams":3}
curl -s -XPOST $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $BT" -d '{"type":"ROOM_TYPE_TEXT","name":"x"}' -w ' %{http_code}\n'   # ERROR_CODE_FORBIDDEN 403
curl -s $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $BT" | jq '[.rooms[].name]'   # ["general","voice"] — secret скрыта
curl -s -w ' %{http_code}\n' $A/api/rooms/$SEC -H "Authorization: Bearer $BT"               # ERROR_CODE_NOT_FOUND 404
# Пускаем Боба в secret, запрещаем members стримить в voice:
curl -s -XPUT $A/api/rooms/$SEC/permissions -H "Authorization: Bearer $OT" -d "{\"overrides\":[{\"targetType\":\"PERMISSION_TARGET_TYPE_ROLE\",\"targetId\":\"member\",\"deny\":\"1\"},{\"targetType\":\"PERMISSION_TARGET_TYPE_USER\",\"targetId\":\"$BID\",\"allow\":\"1\"}]}" | jq '.room.permissionOverrides | length'   # 2
curl -s -XPUT $A/api/rooms/$VOI/permissions -H "Authorization: Bearer $OT" -d '{"overrides":[{"targetType":"PERMISSION_TARGET_TYPE_ROLE","targetId":"member","deny":"64"}]}' >/dev/null
curl -s $A/api/rooms/$SEC -H "Authorization: Bearer $BT" | jq -r .permissions   # "119"
curl -s $A/api/rooms/$VOI -H "Authorization: Bearer $BT" | jq -r .permissions   # "55"  (119 без STREAM=64)
curl -s $A/api/rooms/$VOI -H "Authorization: Bearer $OT" | jq -r .permissions   # "8191" (owner = ADMINISTRATOR: все 13 битов)
curl -s $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $BT" | jq '[.rooms[].name]'   # ["general","secret","voice"]
# Недопустимый override:
curl -s -XPUT $A/api/rooms/$GEN/permissions -H "Authorization: Bearer $OT" -d '{"overrides":[{"targetType":"PERMISSION_TARGET_TYPE_ROLE","targetId":"member","allow":"1024"}]}' -w ' %{http_code}\n'   # ERROR_CODE_VALIDATION 422
# Медиа-дефолты workspace доходят до комнаты без override:
curl -s -XPATCH $A/api/workspaces/$WS -H "Authorization: Bearer $OT" -d '{"defaultMaxStreams":5}' | jq .workspace.mediaDefaults.maxStreams   # 5
curl -s $A/api/rooms/$VOI -H "Authorization: Bearer $OT" | jq .room.media.maxStreams   # 5
```

4.6 Refresh: ротация и reuse detection:
```sh
R1=$(curl -s -XPOST $A/api/auth/refresh -d "{\"refreshToken\":\"$ORT\"}" | jq -r .tokens.refreshToken)   # новый токен (≠ $ORT)
R2=$(curl -s -XPOST $A/api/auth/refresh -d "{\"refreshToken\":\"$R1\"}" | jq -r .tokens.refreshToken)
curl -s -w ' %{http_code}\n' -XPOST $A/api/auth/refresh -d "{\"refreshToken\":\"$ORT\"}"   # ERROR_CODE_INVALID_REFRESH_TOKEN 401 — повтор старого: сессия отозвана
curl -s -w ' %{http_code}\n' -XPOST $A/api/auth/refresh -d "{\"refreshToken\":\"$R2\"}"    # 401 — сессия уже отозвана
curl -s -w ' %{http_code}\n' $A/api/me -H "Authorization: Bearer $OT"                        # "session revoked" 401 — access-токен этой сессии тоже мёртв
```

4.7 Login rate limit (по умолчанию 10 попыток подряд с одного IP):
```sh
for i in $(seq 1 12); do curl -s -o /dev/null -w '%{http_code} ' -XPOST $A/api/auth/login -d '{"email":"owner@example.com","password":"wrong-password"}'; done; echo
# Ожидается: десять 401, затем 429 429
```

4.8 Logout:
```sh
OT2=$(curl -s -XPOST $A/api/auth/login -H 'X-Forwarded-For: 198.51.100.1' -d '{"email":"bob@example.com","password":"password123"}' | jq -r .tokens.accessToken)
curl -s -w '%{http_code}\n' -XPOST $A/api/auth/logout -H "Authorization: Bearer $OT2"     # 204
curl -s -w ' %{http_code}\n' $A/api/me -H "Authorization: Bearer $OT2"                     # 401
```

Остановить сервер: Ctrl+C (ожидается `"msg":"shutting down"` и выход с кодом 0).

#### 5. Docker-образ

```sh
docker build -f apps/server/Dockerfile -t calaba-api:test .
docker images calaba-api:test --format '{{.Size}}'    # ~17MB
```

### 3.2 Gateway, сообщения, файлы, rtc
Предусловия — как в разделе 3.1, шаг 0 (compose.dev поднят целиком, включая `livekit`). Нужны `jq` и Node ≥ 22 (встроенный `WebSocket`).

#### 1. Автотесты

```sh
cd apps/server
go test -race ./...                                   # все ok
make -C ../.. test-integration                        # ok  .../internal/app
go test -tags integration -count=1 -v -run 'TestGateway|TestMessages|TestRTC' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
cd ../..
```

Ожидается:
```
--- PASS: TestGatewayFlow
--- PASS: TestGatewayDeviceLimit
--- PASS: TestMessagesAndFiles
--- PASS: TestRTC
ok
```
Если вместо `PASS: TestRTC` стоит `SKIP` — не поднят LiveKit (`docker compose -f infra/docker/compose.dev.yml up -d livekit`); это ошибка окружения, повтори.

#### 2. Ручной прогон

Сервер (отдельный терминал, чистая БД — см. 3.1, шаг 4.2):

```sh
cd apps/server
DATABASE_URL=postgres://calaba:calaba@localhost:55432/calaba REDIS_URL=redis://localhost:56379/0 \
JWT_SECRET=manual-test-secret-manual-test-secret REGISTRATION_MODE=invite HTTP_ADDR=127.0.0.1:3900 \
STORAGE_PATH=/tmp/calaba-files \
LIVEKIT_URL=ws://localhost:7880 LIVEKIT_INTERNAL_URL=http://localhost:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret \
go run ./cmd/server
```
Ожидается в логе: `"msg":"listening",...,"storage":"fs","livekit":true`.

Клиент gateway — сохрани как `/tmp/gw.mjs`:

```js
// node /tmp/gw.mjs <access_token> [seconds] [resume_session_id resume_seq]
const [token, secs = '10', resumeId, resumeSeq] = process.argv.slice(2);
const url = (process.env.A || 'http://127.0.0.1:3900').replace(/^http/, 'ws') + '/gateway?v=1&encoding=json';
const ws = new WebSocket(url);
ws.onmessage = (m) => {
  const f = JSON.parse(m.data);
  console.log(JSON.stringify(f));
  if (f.op === 'GATEWAY_OPCODE_HELLO') {
    ws.send(JSON.stringify(resumeId
      ? { op: 'GATEWAY_OPCODE_RESUME', resume: { token, sessionId: resumeId, seq: resumeSeq } }
      : { op: 'GATEWAY_OPCODE_IDENTIFY', identify: { token } }));
    setInterval(() => ws.send(JSON.stringify({ op: 'GATEWAY_OPCODE_HEARTBEAT', heartbeat: {} })), 5000);
  }
};
ws.onclose = (e) => { console.log(JSON.stringify({ closed: e.code, reason: e.reason })); process.exit(0); };
setTimeout(() => process.exit(0), Number(secs) * 1000); // выход без close-кадра: сессию можно RESUME
```

Данные (второй терминал):

```sh
A=http://127.0.0.1:3900
OT=$(curl -s -XPOST $A/api/auth/register -d '{"email":"owner@example.com","password":"password123","displayName":"Owner"}' | jq -r .tokens.accessToken)
WS=$(curl -s -XPOST $A/api/workspaces -H "Authorization: Bearer $OT" -d '{"slug":"team","name":"Team"}' | jq -r .workspace.id)
CODE=$(curl -s -XPOST $A/api/workspaces/$WS/invites -H "Authorization: Bearer $OT" -d '{}' | jq -r .invite.code)
BT=$(curl -s -XPOST $A/api/auth/register -d "{\"email\":\"bob@example.com\",\"password\":\"password123\",\"displayName\":\"Bob\",\"inviteCode\":\"$CODE\"}" | jq -r .tokens.accessToken)
VOI=$(curl -s -XPOST $A/api/workspaces/$WS/rooms -H "Authorization: Bearer $OT" -d '{"type":"ROOM_TYPE_VOICE","name":"voice"}' | jq -r .room.id)
```

2.1 Gateway: READY и событие от REST.
```sh
node /tmp/gw.mjs $BT 3 > /tmp/bob.log & sleep 1
curl -s -XPOST $A/api/rooms/$VOI/messages -H "Authorization: Bearer $OT" -d '{"content":"hi","nonce":"n1"}' | jq -c '.message|{id,content}'
curl -s -o /dev/null -w '%{http_code}\n' -XPOST $A/api/rooms/$VOI/messages -H "Authorization: Bearer $OT" -d '{"content":"hi","nonce":"n1"}'
sleep 3; cut -c1-120 /tmp/bob.log
```
Ожидается: первый POST → `{"id":"…","content":"hi"}`; повтор с тем же nonce → `200` (а не 201). В `/tmp/bob.log` по порядку: `GATEWAY_OPCODE_HELLO` (`heartbeatIntervalMs: 41000`), `DISPATCH` `seq "1"` с `ready`, затем `DISPATCH` с `messageCreate` (ровно один, повтор не рассылается); `presenceUpdate` может встретиться между ними. `seq` строго растут.

2.2 RESUME после обрыва (скрипт вышел без close-кадра):
```sh
SID=$(grep '"ready"' /tmp/bob.log | jq -r .dispatch.ready.sessionId)
SEQ=$(grep -o '"seq":"[0-9]*"' /tmp/bob.log | tail -1 | grep -o '[0-9]*')
curl -s -XPOST $A/api/rooms/$VOI/messages -H "Authorization: Bearer $OT" -d '{"content":"while away"}' >/dev/null
node /tmp/gw.mjs $BT 2 $SID $SEQ | cut -c1-120
```
Ожидается: `HELLO`, затем `messageCreate` с текстом `while away` и `seq` = `SEQ+1`, затем `{"resumed":{"replayed":1}}`.

2.3 RESUME с неизвестной сессией:
```sh
node /tmp/gw.mjs $BT 2 01890000-0000-7000-8000-000000000000 5 | cut -c1-120
```
Ожидается: `HELLO`, затем `GATEWAY_OPCODE_INVALID_SESSION` с `"resumable":false`.

2.4 Сообщения: история и курсор.
```sh
for i in 1 2 3; do curl -s -XPOST $A/api/rooms/$VOI/messages -H "Authorization: Bearer $OT" -d "{\"content\":\"m$i\"}" >/dev/null; done
curl -s "$A/api/rooms/$VOI/messages?limit=2" -H "Authorization: Bearer $BT" | jq -c '{n:(.messages|length), first:.messages[0].content, hasMore}'
```
Ожидается: `{"n":2,"first":"m3","hasMore":true}`.

2.5 Файлы.
```sh
printf 'hello file' > /tmp/a.txt
F=$(curl -s -XPOST $A/api/workspaces/$WS/files -H "Authorization: Bearer $BT" -F file=@/tmp/a.txt)
echo $F | jq -c '.file|{name,mime,size,sha256}'
FID=$(echo $F | jq -r .file.id)
curl -s -XPOST $A/api/rooms/$VOI/messages -H "Authorization: Bearer $BT" -d "{\"content\":\"see file\",\"attachmentIds\":[\"$FID\"]}" | jq -c '.message.attachments[0].name'
curl -s -H "Authorization: Bearer $OT" -H 'Range: bytes=0-4' $A/api/files/$FID -w ' %{http_code}\n'
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $OT" -H "If-None-Match: \"$(echo $F | jq -r .file.sha256)\"" $A/api/files/$FID
head -c 60000000 /dev/zero > /tmp/big.bin; curl -s -XPOST $A/api/workspaces/$WS/files -H "Authorization: Bearer $BT" -F file=@/tmp/big.bin -w ' %{http_code}\n'
```
Ожидается: `{"name":"a.txt","mime":"text/plain","size":"10","sha256":"<64 hex>"}`; `"a.txt"`; `hello 206`; `304`; для 60 MB — `ERROR_CODE_FILE_TOO_LARGE … 413`.

2.6 Voice: join и webhook.
```sh
curl -s -XPOST $A/api/rooms/$VOI/join -H "Authorization: Bearer $BT" | jq -c '{url,identity,canSpeak,canStream,media}'
curl -s -XPOST $A/api/rtc/webhook -d '{}' -w ' %{http_code}\n'
curl -s -XPATCH $A/api/voice/self -H "Authorization: Bearer $BT" -d '{"muted":true}' -w ' %{http_code}\n'
```
Ожидается: `{"url":"ws://localhost:7880","identity":"<user>:<session>","canSpeak":true,"canStream":true,"media":{"audioBitrateKbps":32,"maxStreamPreset":"SCREEN_SHARE_PRESET_H1080","maxStreams":3}}`; webhook без подписи → `ERROR_CODE_UNAUTHENTICATED … 401`; `voice/self` без подключения к LiveKit → `ERROR_CODE_CONFLICT … 409` (голосовое состояние появляется только из webhook LiveKit; полный цикл webhook покрыт `TestRTC`).

2.7 Graceful shutdown: при открытом `node /tmp/gw.mjs $BT 30` нажми Ctrl+C в терминале сервера. Ожидается: клиент получает `GATEWAY_OPCODE_RECONNECT` и `{"closed":4000,…}` в течение ~5 с; сервер пишет `"msg":"shutting down"` и завершается с кодом 0.

2.7a Webhook'и dev-LiveKit: запусти сервер через `make dev-server` (порт 3000) и сделай `join` в voice-комнату. В логе сервера появится `"path":"/api/rtc/webhook"` со `"status":200` (событие `room_started`), в `docker logs calaba-dev-livekit-1` — строка `sent webhook`.

2.7b Веб-клиент: refresh в cookie и CSRF (сервер запусти с `PUBLIC_APP_URL=http://localhost:3900` и обращайся по `localhost`, не `127.0.0.1`: `Secure`-cookie curl хранит и отправляет только для https и localhost).
```sh
A=http://localhost:3900; J=/tmp/jar.txt; rm -f $J
curl -s -c $J -XPOST $A/api/auth/login -H 'X-Client: web' -H "Origin: $A" -d '{"email":"owner@example.com","password":"password123"}' | jq -c '{refresh:.tokens.refreshToken, hasAccess:(.tokens.accessToken|length>0)}'
grep calaba_refresh $J | awk '{print $1, $3, $4}'
curl -s -b $J -c $J -XPOST $A/api/auth/refresh -H "Origin: $A" -o /dev/null -w '%{http_code}\n'
curl -s -b $J -XPOST $A/api/auth/refresh -H 'Origin: https://evil.example.com' -w ' %{http_code}\n'
curl -s -b $J -c $J -XPOST $A/api/auth/logout -H "Origin: $A" -w '%{http_code}\n'
curl -s -b $J -XPOST $A/api/auth/refresh -H "Origin: $A" -w ' %{http_code}\n'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example.com' -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' $A/gateway
```
Ожидается:
- `{"refresh":"","hasAccess":true}` (refresh-токена в теле нет);
- `#HttpOnly_localhost /api/auth TRUE` (HttpOnly, путь, Secure);
- `200`;
- `ERROR_CODE_FORBIDDEN … 403`;
- `204`;
- `ERROR_CODE_INVALID_REFRESH_TOKEN … 401` (cookie очищена logout'ом);
- `403` (WS-апгрейд с чужого origin).

Полный сценарий (плюс домен ALT, `Sec-Fetch-Site`, десктопный режим без изменений) — тесты `TestWebCookieAuth` и `TestGatewayOrigin`.

2.8 Остановка чужого стрима модератором и публичный профиль покрыты тестами `TestRTC` (stop-stream → `VOICE_STREAM_STOP{MODERATOR}`, повтор → 404, без MUTE_MEMBERS → 403) и `TestProfileBroadcast` (смена имени приходит участникам workspace как `userUpdate.user` без email/настроек; смена только настроек не рассылается).

#### 3. Docker-образ и healthcheck
```sh
docker build -f apps/server/Dockerfile -t calaba-api:test .   # собирается; образ ~21 MB
docker run -d --rm --name calaba-hc -e HTTP_ADDR=0.0.0.0:3000 \
  -e DATABASE_URL=postgres://calaba:calaba@host.docker.internal:55432/calaba \
  -e REDIS_URL=redis://host.docker.internal:56379/4 -e JWT_SECRET=docker-test-secret-docker-test-secret calaba-api:test
sleep 3; docker exec calaba-hc /server healthcheck; echo "exit=$?"          # exit=0
docker exec -e HTTP_ADDR=127.0.0.1:3999 calaba-hc /server healthcheck; echo "exit=$?"   # ERROR ... connection refused, exit=1
docker rm -f calaba-hc
```

### 3.3 Сценарии API против стенда (HTTPS)

Разделы 3.1 (шаг 4) и 3.2 (шаг 2) выполняются против стенда как есть, с заменами:
- `A=https://app.calab.io`; сервер запускать не нужно; `/readyz` (4.1) — только на хосте: `ssh $H 'curl -s 127.0.0.1:3000/readyz'`; `/metrics` — только на хосте: `ssh $H 'curl -s 127.0.0.1:3000/metrics | grep -c ^calaba_'`.
- БД стенда не пустая, регистрация по инвайтам: регистрировать новых пользователей с `inviteCode` (инвайт владельца — в `.env.accounts`, или создать свой в своём пространстве); шаг «второй пользователь без инвайта → 403» совпадает. Email-ы брать новые (`…@calaba.test` заняты), slug workspace — новый (`team` занят → ожидаемый `409` на первом же создании).
- gateway: `A=$A node /tmp/gw.mjs $BT 4` (скрипт сам меняет `https` → `wss`).
- 2.6: `url` в ответе join — `wss://rtc.calab.ru` (`LIVEKIT_URL`, docs/06 «Домены»), `media` — по настройкам комнаты.
- 4.7 (rate limit) — последним: после него логин с этого IP ~1 мин отвечает 429. Подмена `X-Forwarded-For` не помогает (Caddy перезаписывает заголовок, api видит реальный IP).

Факт 2026-09-25 (все шаги PASS): 4.1–4.8 — ответы и коды как в 3.1; 2.1 HELLO(41000) → READY seq 1 → presenceUpdate → один messageCreate, повтор nonce → 200; 2.2 RESUME → `while away` seq 4, `{"resumed":{"replayed":1}}`; 2.3 INVALID_SESSION `resumable:false`; 2.4 `{"n":2,"first":"m3","hasMore":true}`; 2.5 upload 201, Range `hello 206`, `304`, 60 MB → 413, 20 MB upload через VPN ~1.5 с; 2.6 join → токен, webhook без подписи 401, voice/self до подключения 409.

### 3.6 Исправления security-ревью (лимиты, brute force, заголовки)

```sh
cd apps/server
go test ./internal/redisx/ ./internal/rtc/ ./internal/gateway/ ./internal/httpx/   # ok
go test -tags integration -count=1 -v -run 'TestAbuseLimits|TestLimiterFailsClosed|TestAPIHeadersAndNullOrigin' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: три строки `--- PASS` и `ok`.

Что покрыто:
- **Workspace**: коды создания `201, 201, 409 WORKSPACE_LIMIT, 429` (+ `Retry-After`), квота нового workspace — из env.
- **Хранилище**: загрузка сверх глобального потолка → `507 STORAGE_FULL`.
- **Login**: 3 неверные попытки с разных IP → 4-я (даже с верным паролем, другим IP и email в другом регистре) → `429` + `Retry-After`.
- **Redis недоступен**: лимитер отвечает `503` (fail closed).
- **`/api/*`**: заголовки `Cache-Control: no-store` и `nosniff`.
- **Gateway**: `Origin: null` без cookie → `101`, с cookie → `403`.
- **Unit**:
  - webhook без `exp` или просроченный больше чем на 5 мин отклоняется;
  - `REDIS_URL` с паролем (`redis://:s3cr%40t@host:6379/0`, `redis://user:pw@…`) разбирается rueidis;
  - `OriginAllowed` с cookie и без.

### 3.14 Версия и лицензии (`GET /api/version`, образ)

```sh
cd apps/server && go test ./internal/buildinfo/ -v 2>&1 | grep -E '^(--- |ok|FAIL)'
cd ../.. && make third-party-notices && git diff --exit-code apps/server/THIRD-PARTY-NOTICES.txt
docker build -f apps/server/Dockerfile --build-arg VERSION=0.9.0-test --build-arg COMMIT=$(git rev-parse --short HEAD) -t calaba-api:check .
id=$(docker create calaba-api:check); docker export $id | tar -t | grep -E '^(LICENSE|NOTICE|COMMERCIAL-LICENSE.md|THIRD-PARTY-NOTICES.txt)$'; docker rm $id
```
Ожидается:
- unit-тест проходит;
- `make third-party-notices` завершается с кодом 0 (нет GPL/LGPL/AGPL/UNKNOWN), без дрейфа файла;
- в образе четыре файла;
- на запущенном сервере `curl -s localhost:3000/api/version` → `{"version":"…","commit":"…","license":"BUSL-1.1","commercialLicense":"https://gptunnel.ai","attribution":"Powered by GPTunneL","url":"https://gptunnel.ai"}`, в логе `listening` есть `version` и `commit`.

### 3.15 Valkey вместо Redis (ADR-0017)

```sh
docker compose -f infra/docker/compose.dev.yml up -d --remove-orphans     # заменит redis на valkey (новый volume)
docker exec calaba-dev-valkey-1 valkey-cli info server | grep -E 'valkey_version|redis_version'
cd apps/server && go test ./internal/redisx/ -v -run TestVersion 2>&1 | grep -E '^(--- |ok|FAIL)'
cd ../.. && make test-integration 2>&1 | grep internal/app
```
Ожидается:
- `valkey_version:9.x` (и `redis_version:7.2.4` — так Valkey сообщает о совместимости);
- `TestVersion` проходит: Valkey 9 и Redis 7.4 принимаются, Valkey 8 и Redis 7.2 — нет; пароль в ошибке скрыт;
- `ok … internal/app` — весь интеграционный набор против Valkey (presence на `HEXPIRE`, Lua-лимитеры, pub/sub, client-side caching).
- Сервер со старым Redis 7.2 или Valkey 8 не стартует: `need Valkey >= 9.0 or Redis >= 7.4`.

### 3.16 Ревью 4 (M1, M2, L1–L10)

```sh
cd apps/server
go test ./internal/perm/ ./internal/redisx/ ./internal/messages/ && (cd ../.. && pnpm --filter ./packages/protocol test)
go test -race -tags integration -count=1 -v -run 'TestReadStateCounts|TestMentions|TestRoomNotificationSettings|TestServerMute|TestVoiceTimes|TestChangeCredentials' ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: всё `ok` / `--- PASS`.

Что проверяется:
- **M1** — `TestReadStateCounts`: комната, которую bob ни разу не открывал, есть в READY с пустым `last_read_message_id`, `unread_count = 2`, `mention_count = 1`.
- **M2** — индексы миграции 00007. Замер на seeded-БД (1M сообщений / 100 комнат / 2 % удалённых / 350k упоминаний / 2k `@everyone`; маркеры 5 и 5000 сообщений назад, у 10 комнат маркера нет): READY-запрос **82 мс → 6 мс** (медиана из 7), буферы **65 269 → 6 603**, в плане только `Index Only Scan` с `Heap Fetches: 0`.
- **L3** — `TestServerMute`: участник с `MUTE_MEMBERS` в комнате (override) получает 403 на mute: нужен уровень workspace.
- **L6** — `TestRoomNotificationSettings`: после скрытия комнаты её настройки пропадают из READY.
- **L8** — вектор `permissions.json` (`MENTION_EVERYONE` = 1<<13 у owner/admin, у member нет); `TestMentions`: `@everyone` от участника без права не попадает в упоминания.
- **L10** — `TestConnectErrorsHidePassword`: ни одна ошибка `redisx.Connect` не содержит пароль.
- **L1/L2/L4/L7/L9** — гонки. Детерминированно они не воспроизводятся, закрыты конструктивно:
  - L1: `pushGrant` после отправки перечитывает флаг и повторяет отправку;
  - L2: проверка self-unmute внутри `voice.Update` под блокировкой;
  - L4: `SELECT password_hash … FOR SHARE` в транзакции создания сессии;
  - L7: `voice.Store.OnCalls` публикует начало и конец звонка под блокировкой;
  - L9: fail closed.

  Регрессия — весь `make test-integration`.

## Server: оборванные клиентом запросы (499 вместо 500)

```sh
cd apps/server
go test ./internal/httpx/ -run TestClientCanceledIsNotAServerError -v 2>&1 | grep -E '^(--- |ok|FAIL)'
go test -race -tags integration -count=1 -v -run TestEventSurvivesCanceledRequest ./internal/app/ 2>&1 | grep -E '^(--- |ok|FAIL)'
```
Ожидается: оба `--- PASS` и `ok`.

Что проверяется:
- запрос с отменённым клиентом контекстом (handler вернул `context.Canceled`) → статус `499`; в логах нет `ERROR`, есть debug «request canceled by the client»; метрика `calaba_http_request_duration_seconds` со `status="499"`, не 500;
- `context.Canceled` от внутренней работы сервера при живом клиенте остаётся `500`;
- событие, опубликованное с уже отменённым контекстом запроса, всё равно доходит до gateway (публикация не зависит от запроса).

Проверка на стенде: в логах api после reload сразу после отправки сообщения — строка `"status":499` уровня INFO вместо `ERROR … 500 "context canceled"`.

## Параллельные интеграционные прогоны (несколько worktree / агентов)

Dev-инфраструктура (`compose.dev`) общая. Что делят параллельные прогоны `go test -tags integration`:
- **Valkey.** `internal/app` использует DB из `TEST_REDIS_URL` (по умолчанию 15), `internal/rtc` — DB `TEST_RTC_REDIS_DB` (по умолчанию 14). Каждый прогон делает FLUSHDB своей базы, а ключи лимитов (синтетические IP тестов) одинаковые. Если два прогона пишут в одну DB, один очищает данные другого, а лимиты общие — отсюда 429 в TestGuests / TestChangeCredentials / TestWebCookieAuth и пропавшее voice-state.
- **Postgres** не мешает: каждый прогон создаёт свою временную базу `calaba_it_<random>`. Отдельная admin-база нужна только для порядка.
- **LiveKit** не мешает: комнаты тестов называются по UUID workspace/room.

Правило: у каждого дерева свои номера DB. Основное дерево — 15/14 (по умолчанию). Worktree — свои: `make test-integration TEST_REDIS_DB=12 TEST_RTC_REDIS_DB=11`, или полностью, например:
```sh
docker exec calaba-dev-postgres-1 createdb -U calaba calaba_test_webcam   # один раз
make test-integration TEST_REDIS_URL=redis://localhost:56379/12 TEST_RTC_REDIS_DB=11 \
     TEST_DATABASE_URL=postgres://calaba:calaba@localhost:55432/calaba_test_webcam
```
Занятые номера: main — 15/14; `calab-webcam-server` — 12/11.

## Server: PostgreSQL 17 (ADR-0037)

```sh
docker run -d --name calab-pg17 -e POSTGRES_USER=calaba -e POSTGRES_PASSWORD=calaba -e POSTGRES_DB=calaba -p 55433:5432 postgres:17-alpine
cd apps/server
TEST_DATABASE_URL=postgres://calaba:calaba@localhost:55433/calaba go test -race -tags integration -count=1 -v \
  -run 'TestUUIDv7Polyfill|TestEnsureUUIDv7' ./internal/db/ 2>&1 | grep -E '^(--- |ok|FAIL)|created public'
cd ../.. && make test-integration TEST_DATABASE_URL=postgres://calaba:calaba@localhost:55433/calaba   # весь набор на 17
docker rm -f calab-pg17
```
Ожидается: оба `--- PASS`, одна строка `created public.uuidv7() … server_version=17.x`, весь набор `ok`. Те же два теста на dev-Postgres 18 проходят без этой строки (встроенная `uuidv7()`). Проверяется: версия 7 и вариант `10`, рост id внутри сессии (10 000 вызовов, откат транзакции), порядок по времени между сессиями (на 18 — вперемешку со встроенной), ровно одно создание функции при четырёх одновременно стартующих репликах, `users.id` по умолчанию — v7.
