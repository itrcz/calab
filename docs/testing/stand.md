# Стенд, аккаунты и инфраструктура

Что здесь: адреса стенда, тестовые аккаунты, правила работы на чужом хосте, контейнеры, сертификаты, LiveKit, relay, нагрузка, защита, бэкапы. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [0. Стенд, адреса, аккаунты](#0-стенд-адреса-аккаунты) — адреса стенда, где взять пароль и инвайт, правила; нужно: ssh-доступ к стенду (для пароля); ~5 мин
  - [0.1 Адреса](#01-адреса)
  - [0.2 Аккаунты и инвайт](#02-аккаунты-и-инвайт)
  - [0.3 Правила на стенде и обозначения](#03-правила-на-стенде-и-обозначения)
- [4. Инфра и стенд](#4-инфра-и-стенд) — контейнеры, сертификаты, `/download/`→releases, LiveKit, relay, нагрузка, защита, бэкапы; нужно: ssh к стенду (только чтение), `lk`, openssl; ~45 мин
  - [4.1 Деплой (infra)](#41-деплой-infra)
  - [4.2 Контейнеры и API](#42-контейнеры-и-api)
  - [4.3 Сертификаты и HTTPS](#43-сертификаты-и-https)
  - [4.4 `/download/` и `releases.calab.io`](#44-download-и-releasescalabio)
  - [4.4a Алиасы `calab.ru` (клиенты до 2.0.0, docs/06 «Домены»)](#44a-алиасы-calabru-клиенты-до-200-docs06-домены)
  - [4.5 LiveKit](#45-livekit)
  - [4.6 Voice end-to-end (токен от API → LiveKit → webhook → gateway)](#46-voice-end-to-end-токен-от-api--livekit--webhook--gateway)
  - [4.7 Нагрузочный тест медиа (`lk`)](#47-нагрузочный-тест-медиа-lk)
  - [4.8 Принудительный relay (TURN/UDP и TURN/TLS)](#48-принудительный-relay-turnudp-и-turntls)
  - [4.9 Чужие процессы и ресурсы](#49-чужие-процессы-и-ресурсы)
  - [4.10 Защита (security review 2026-09-26)](#410-защита-security-review-2026-09-26)
  - [4.11 Бэкапы](#411-бэкапы)
  - [4.12 Известные особенности](#412-известные-особенности)

## 0. Стенд, адреса, аккаунты

### 0.1 Адреса

| Адрес | Что |
|---|---|
| `https://app.calab.io` | приложение (веб-клиент) и API: REST `/api/*`, gateway `wss://app.calab.io/gateway?v=1&encoding=json`, файлы, `/healthz`, `/api/version`. `/metrics` и `/readyz` снаружи — 404. `/download/*` → 302 на `releases.calab.io` |
| `https://meet.gptunnel.ru` | алиас приложения: всё то же, что на `app.calab.io` (LiveKit и TURN у алиаса общие — `rtc.`/`turn.calab.io`) |
| `https://calab.io` | лендинг (статический сайт); кнопка «Скачать» → `https://app.calab.io/download/` → `https://releases.calab.io/` |
| `https://releases.calab.io` | установщики и фиды автообновления (`latest*.yml`), прокси в бакет S3; `/` — страница со списком файлов (до первого релиза — 404) |
| `wss://rtc.calab.io` | LiveKit signal (`https://rtc.calab.io/` → `OK`); клиентам API пока отдаёт `wss://rtc.calab.ru` (docs/06 «Домены») |
| `turn.calab.io:443` | TURN/TLS (TCP) — его раздают клиентам; TURN/UDP — `141.105.69.177:443/udp` |
| `calab.ru`, `app.`, `releases.`, `rtc.`, `turn.calab.ru` | алиасы для клиентов до 2.0.0 (4.4a): `calab.ru` → 301 на `calab.io`, остальные — то же, что `.io` |

Хост: `root@141.105.69.177`, код в `/opt/calaba`, секреты — `/opt/calaba/infra/docker/.env` (не печатать). Как поднят — `docs/06-deployment.md`, домены — `docs/10-branding.md`.

Лендинг:
```sh
for p in / /nope /download/; do curl -s -o /dev/null -w "$p %{http_code}\n" https://calab.io$p; done   # 200, 404, 302
curl -sI https://calab.io/ | grep -iE 'strict-transport|content-security|cache-control'                        # HSTS, CSP лендинга, no-cache
```

DNS — Cloudflare, записи DNS-only (proxied=false). Если локальный VPN с fake-IP DNS «не видит» имена (NXDOMAIN-кэш до 30 мин) — `curl --resolve <имя>:443:141.105.69.177 …` или проверять с машины без VPN.

> Проверки портов (`nc -zv`) делать с машины **без** VPN/TUN-прокси: TUN-режим VPN принимает любой TCP connect сам, и `nc` «успешен» даже для закрытого порта.

### 0.2 Аккаунты и инвайт

`REGISTRATION_MODE=invite` (с 2026-09-26): регистрация только с кодом приглашения. Бессрочный инвайт владельца в workspace `team` (10 использований) и пароль тестовых аккаунтов — на хосте в `/opt/calaba/infra/docker/.env.accounts` (`ssh $H 'cat /opt/calaba/infra/docker/.env.accounts'`). Тестовые аккаунты: `owner@calaba.test` (владелец `team`, комнаты `general`, `secret`, `voice`) и `bob@calaba.test` (member).

Свой аккаунт:
```sh
CODE=<invite из .env.accounts>
curl -s -XPOST $A/api/auth/register -d "{\"email\":\"me@example.com\",\"password\":\"<≥8 символов>\",\"displayName\":\"Me\",\"inviteCode\":\"$CODE\"}" | jq '.me.email'
# без inviteCode → ERROR_CODE_REGISTRATION_CLOSED 403
```
В workspace `team` — по инвайту владельца (`POST /api/workspaces/{id}/invites` с токеном owner) или создать свой (`POST /api/workspaces`). В десктоп-приложении адрес сервера — `https://app.calab.io` (или `https://meet.gptunnel.ru`).

Сбросить данные стенда (все пользователи/сообщения/файлы!) — только по согласованию: `ssh $H "$DC exec -T postgres psql -U calaba -c 'drop schema public cascade; create schema public;' && $DC exec -T valkey sh -c 'VALKEYCLI_AUTH="$REDIS_PASSWORD" valkey-cli flushall' && $DC restart api"` (+ очистить volume `calaba_files_data`).

Служебные аккаунты `e2e-app@calaba.test` и `e2e-alias@calaba.test` создаёт и использует `release.sh verify` (пароли в том же `.env.accounts`) — вручную ими не пользоваться. Пароли и инвайт в отчёты не копировать.

### 0.3 Правила на стенде и обозначения

**Нельзя трогать чужое на хосте:** `python` (pid 3695), `ffmpeg`, `chromium`, `Xvfb`, контейнеры `gromtv-broadcast`, `dcgm-exporter`. Не делать `docker system prune`, `docker compose down` вне `/opt/calaba/infra/docker`, `iptables -F`, рестарт Docker. Наш compose-проект называется `calaba`.

Обозначения в командах разделов 3–4: `D=app.calab.io` (для алиаса — `D=meet.gptunnel.ru`), `DOM=calab.io` (LiveKit и TURN: `rtc.$DOM`, `turn.$DOM`), `H=root@141.105.69.177`, `DC='cd /opt/calaba/infra/docker && docker compose'`, `A=https://$D`.

## 4. Инфра и стенд

Чтение состояния стенда и внешние проверки. Всё, что меняет стенд (деплой, сброс данных, ручной бэкап), — только infra/лид. Обозначения — 0.3.

### 4.1 Деплой (infra)

```sh
infra/docker/sync.sh            # весь стек (rsync в /opt/calaba + deploy.sh)
infra/docker/sync.sh api        # только api (пересборка образа)
```
Ожидается: `Image calaba-api Built`, `Container calaba-… Started/Running`, без ошибок.

Релиз целиком (сервер, веб, лендинг, десктоп через GitHub Actions) — `infra/docker/release.sh <commit>`; только пост-проверки задеплоенного — `infra/docker/release.sh verify <commit>` (docs/06 «Релиз: runbook»). Запускает infra/лид, не тестировщик.

### 4.2 Контейнеры и API

```sh
ssh $H "$DC ps --format '{{.Name}} {{.Status}}'"
ssh $H "$DC logs api | grep -E 'migration applied|listening'"
curl -s $A/healthz; ssh $H 'curl -s 127.0.0.1:3000/readyz'
curl -s $A/api/version   # {"version":"<версия>","commit":"<sha задеплоенного коммита>",…}; commit=unknown — деплой без sync.sh
for p in /readyz /metrics; do curl -s -o /dev/null -w "$p %{http_code}\n" $A$p; done   # оба 404 снаружи
ssh $H 'docker run --rm -v calaba_files_data:/d busybox:1.37 stat -c "%u:%g %a" /d'
```
Ожидается: `calaba-api-1 Up (healthy)`, `caddy-1 Up`, `livekit-1 Up`, `postgres-1 / valkey-1 Up (healthy)`; в логе api `migration applied` (только при первом старте на пустой БД) и `"msg":"listening","addr":"127.0.0.1:3000","registration":"invite","storage":"fs","livekit":true`; `{"status":"ok"}`, `{"postgres":"ok","redis":"ok"}`, `404`; `65532:65532 750`.

### 4.3 Сертификаты и HTTPS

```sh
curl -s  https://rtc.$DOM/                                 # OK
curl -sI http://$D | head -3                             # HTTP/1.1 308 → https://$D/
curl -sI https://rtc.$DOM | grep -i alt-svc               # пусто (HTTP/3 выключен, UDP 443 — TURN)
openssl s_client -connect turn.$DOM:443 -servername turn.$DOM </dev/null 2>/dev/null \
  | grep -E 'subject=|issuer=|Verify return'
# subject=CN=turn.calab.io / issuer=… Let's Encrypt … / Verify return code: 0 (ok)
# все имена: приложение и алиасы; LiveKit и TURN — на calab.io и calab.ru
for d in app.calab.io app.calab.ru meet.gptunnel.ru; do
  echo "$d healthz=$(curl -s -o /dev/null -w %{http_code} https://$d/healthz) metrics=$(curl -s -o /dev/null -w %{http_code} https://$d/metrics) readyz=$(curl -s -o /dev/null -w %{http_code} https://$d/readyz)"
done
echo "rtc=$(curl -s https://rtc.$DOM/) turn=$(openssl s_client -connect turn.$DOM:443 -servername turn.$DOM </dev/null 2>/dev/null | grep -c 'Verify return code: 0')"
# ожидается: для каждого healthz=200 metrics=404 readyz=404; rtc=OK turn=1
ssh $H "$DC logs caddy | grep 'certificate obtained' | grep -o 'identifier\":\"[^\"]*' | sort -u"   # calab.io, app., rtc., turn., releases., meet.gptunnel.ru (только при первом выпуске; позже — openssl s_client выше)
```
`curl https://turn.$DOM` **висит** — это нормально: SNI `turn.*` уходит в layer4 → TURN, HTTP там никто не отвечает.

### 4.4 `/download/` и `releases.calab.io`

```sh
for h in app.calab.io calab.io meet.gptunnel.ru; do curl -s -o /dev/null -w "$h %{http_code} %{redirect_url}\n" https://$h/download/latest.yml; done
                                                                                   # у всех: 302 https://releases.calab.io/latest.yml
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://releases.calab.io/  # 200 text/html (список файлов); до первой публикации — 404
curl -sI https://releases.calab.io/latest.yml | grep -iE '^HTTP|cache-control'      # 200, no-cache (после публикации релиза; до неё — 404)
curl -s https://releases.calab.io/latest-mac.yml | grep -E 'url:|path:' | head -3  # пути вида releases/<версия>/Calab-…
curl -sI https://releases.calab.io/releases/<версия>/<установщик> | grep -iE '^HTTP|cache-control'   # 200, immutable
curl -s -o /dev/null -w '%{http_code}\n' -H 'Range: bytes=0-99' https://releases.calab.io/releases/<версия>/<установщик>   # 206
curl -sI https://app.calab.io/manifest.webmanifest | grep -i content-type          # application/manifest+json
```
Публикация — только GitHub Actions `release.yml` (push тега `v*`) → S3; фиды и `index.html` загружаются последними. Стенд лишь перенаправляет `/download/` (docs/06 «Релизы: GitHub Actions → S3»).

### 4.4a Алиасы `calab.ru` (клиенты до 2.0.0, docs/06 «Домены»)

```sh
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://calab.ru/en/       # 301 https://calab.io/en/
for y in latest.yml latest-mac.yml latest-linux.yml; do
  cmp <(curl -s https://releases.calab.io/$y) <(curl -s https://releases.calab.ru/$y) && echo "$y same"; done   # same ×3
curl -s https://releases.calab.ru/latest-mac.yml | grep -cE '(url|path): *https?:'  # 0 (только относительные пути)
for h in app.calab.ru/healthz rtc.calab.ru/ rtc.calab.io/; do curl -s -o /dev/null -w "$h %{http_code}\n" https://$h; done   # 200 ×3 (rtc: OK от LiveKit)
```
Десктоп 1.x с сервером `https://app.calab.ru`: обновляется до 2.0.0 и **остаётся** на `app.calab.ru` (без выхода из аккаунта, «Настройки → Сервер» не изменился); голос подключается (DevTools: нет `Refused to connect`). Чистая установка 2.0.0: сервер по умолчанию `https://app.calab.io`, голос подключается.

### 4.5 LiveKit

```sh
ssh $H "$DC logs livekit | grep -E 'using external IPs|Starting TURN|starting LiveKit' | tail -3"
ssh $H "$DC logs --since 30m livekit | grep -c 'failed to send webhook'"      # 0 (api принимает webhook)
ssh $H "ss -lntup | grep -E 'livekit|caddy'"
```
Ожидается:
- `using external IPs … ["141.105.69.177/141.105.69.177"]` — только публичный IP (docker-мосты 172.16/12 исключены).
- `Starting TURN server … "turn.portTLS":5349,"turn.externalTLS":true,…,"turn.portUDP":443`
- `starting LiveKit server … "bindAddresses":["127.0.0.1"],"rtc.portTCP":7881,"rtc.portUDP":{"Start":7882,…},"portPrometheus":6789`
- порты: udp `141.105.69.177:7882`, udp `*:443`, tcp `127.0.0.1:7880`, `127.0.0.1:6789`, `*:7881`, `*:5349` (5349 снаружи закрыт файрволом); caddy — tcp `*:80`, `*:443`.

Файрвол (только чтение!): `ssh $H 'iptables -L INPUT -n --line-numbers'` — ACCEPT tcp 80/443/7881 и udp 443/7882 стоят **выше** `DROP all`.

**Запись встреч — smoke (ADR-0025):** `ssh $H "$DC ps egress recordings-init"` — egress `Up`, init `Exited (0)`; `ssh $H "$DC logs --since 10m egress | grep -iE 'error|redis' | tail"` — без ошибок подключения к Redis; `ssh $H "$DC logs livekit | grep -i redis | tail -2"` — LiveKit с Redis. В приложении: пространство → GPTunneL → код → «Подключено»; двое в комнате → «Запись встречи» → у обоих REC; через 1–2 мин «Остановить» → в чате карточка «Загружается» → «Обрабатывается» → «Открыть в GPTunneL»; `ssh $H "docker exec calaba-api-1 ls /data/recordings/*/"` — после DONE (и забора результата) файла на volume нет, аудио — вложение карточки.

### 4.6 Voice end-to-end (токен от API → LiveKit → webhook → gateway)

`lk room join` не умеет входить с готовым токеном, поэтому используем `infra/docker/tools/relay-check.html` с токеном из `POST /api/rooms/{id}/join`:
```sh
J=$(curl -s -XPOST $A/api/rooms/$VOI/join -H "Authorization: Bearer $BT")
mkdir -p /tmp/rc && cp infra/docker/tools/relay-check.html /tmp/rc/ && echo $J | jq -r .token > /tmp/rc/token.txt
(cd /tmp/rc && python3 -m http.server 8765 --bind 127.0.0.1) &
A=$A node /tmp/gw.mjs $OT 60 > /tmp/owner.log &                     # наблюдатель — владелец
open "http://127.0.0.1:8765/relay-check.html?run=1#url=wss://rtc.$DOM&tokenfile=token.txt&mode=any"
# ~15 с спустя:
jq -c 'select(.dispatch.voiceStateUpdate)|.dispatch.voiceStateUpdate.state|{roomId,muted}' /tmp/owner.log
curl -s -XPATCH $A/api/voice/self -H "Authorization: Bearer $BT" -d '{"muted":true}' -w '%{http_code}\n'
ssh $H "$DC logs --since 2m api | grep rtc/webhook | grep -o '\"status\":[0-9]*' | sort | uniq -c"
# закрыть вкладку, ~5 с:
jq -c 'select(.dispatch.voiceStateUpdate)|.dispatch.voiceStateUpdate.state|{roomId}' /tmp/owner.log | tail -1
```
Ожидается: `voiceStateUpdate` с `roomId` = `$VOI` (`muted:true` — страница ничего не публикует); `voice/self` → `204`; webhook-и от LiveKit → `"status":200` (с `127.0.0.1`); после закрытия вкладки — `voiceStateUpdate` с `roomId:""`; `voice/self` снова `409`.

Факт 2026-09-25: всё так (join → webhook 200 → voiceStateUpdate, leave → `roomId:""`).

### 4.7 Нагрузочный тест медиа (`lk`)

```sh
brew install livekit-cli
eval "$(ssh $H 'grep ^LIVEKIT_API_ /opt/calaba/infra/docker/.env' | sed 's/^/export /')"   # ключи не светить
export LIVEKIT_URL=wss://rtc.$DOM
lk room create --empty-timeout 600 loadtest      # auto_create выключен — комнату создаём сами (обычно это делает API при join)
lk load-test --room loadtest --audio-publishers 2 --video-publishers 1 --subscribers 3 --duration 30s
lk room delete loadtest
```
Ожидается: `Total 9/9`, `Pkt. Loss 0 (0%)` (допустимо < 1%), аудио ~20 kbps на трек, видео (simulcast) ~1.2–1.3 Mbps на подписчика.

### 4.8 Принудительный relay (TURN/UDP и TURN/TLS)

Как в 4.6, но токен — `lk token create --join --room loadtest --identity relay-check --valid-for 1h | grep -oE 'eyJ[A-Za-z0-9._-]+'` (или из API join), источник медиа — `lk load-test --room loadtest --audio-publishers 1 --video-publishers 1 --subscribers 0 --duration 5m &`, и `mode=tls` / `mode=udp`.

Ожидается через ~30 с:
- `mode=tls`: `setConfiguration iceServers: [["turns:turn.calab.io:443?transport=tcp"]]`, `PASS [{"local":"relay",…,"relayProtocol":"tls",…,"bytesIn":<растёт>}]`; на сервере `ss -tn '( dport = :5349 )'` — соединения `127.0.0.1:* → 127.0.0.1:5349` (Caddy layer4 → LiveKit TURN).
- `mode=udp`: `turn:141.105.69.177:443?transport=udp`, `PASS [{"local":"relay",…,"relayProtocol":"udp",…}]`.
- `mode=any`: `"local":"host"|"srflx"|"prflx","protocol":"udp"`, remote `141.105.69.177:7882/udp`.

Факт 2026-09-25: TLS — PASS (relay/tls, RTT ~40 мс, ~5.9 MB за 30 с); UDP — PASS (relay/udp, ~5.8 MB); без ограничений — prflx/udp → :7882.

ICE/TCP (7881) без блокировки UDP не проверить. Вручную (нужен админ на клиенте или сеть без UDP):
1. Заблокировать исходящий UDP к 141.105.69.177 (macOS: `pf` `block out proto udp to 141.105.69.177`; Windows: правило брандмауэра; либо сеть/VPN «только TCP»).
2. Войти в голосовую комнату в десктоп-приложении, открыть панель статистики соединения.
3. Ожидается: протокол кандидата `tcp` (ICE/TCP 7881); если открыт только 443 — `relay` + `tls`. Звук идёт, в UI — пометка «через relay/TCP».
4. Снять блокировку — после переподключения снова `udp`.

### 4.9 Чужие процессы и ресурсы

```sh
ssh $H 'ps -p 3695 -o pid,etime; docker ps --format "{{.Names}} {{.Status}}" | grep -v ^calaba; echo ffmpeg $(pgrep -c ffmpeg) chromium $(pgrep -c chromium) xvfb $(pgrep -c Xvfb)'
ssh $H 'docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}" | grep -E "NAME|calaba"'
```
Ожидается: pid 3695 жив (etime не сбросился), `gromtv-broadcast Up …`, `dcgm-exporter Up …`, ffmpeg/chromium/Xvfb ≥ 1.
Факт 2026-09-25 (простой после тестов): api ~79 MiB, livekit ~90 MiB, postgres ~39 MiB, caddy ~16 MiB, redis (сейчас valkey) ~10 MiB; CPU < 2 %.

### 4.10 Защита (security review 2026-09-26)

```sh
# контейнеры: read-only, без capabilities, no-new-privileges
ssh $H 'for c in api caddy valkey postgres; do docker inspect -f "$c ro={{.HostConfig.ReadonlyRootfs}} drop={{.HostConfig.CapDrop}} add={{.HostConfig.CapAdd}} user={{.Config.User}}" calaba-$c-1; done'
# valkey: пароль, noeviction, 512mb; пароль не виден в ps
ssh $H 'docker exec calaba-valkey-1 valkey-cli ping; docker exec calaba-valkey-1 sh -c "VALKEYCLI_AUTH=\$REDIS_PASSWORD valkey-cli config get maxmemory-policy"; ps -eo args | grep -c "[r]equirepass"'
# заголовки
curl -sI $A/ | grep -i strict-transport; curl -sI $A/api/me | grep -iE 'cache-control|nosniff|referrer'; curl -sI https://rtc.$DOM/ | grep -i strict
# регистрация закрыта
curl -s -w ' %{http_code}\n' -XPOST $A/api/auth/register -d '{"email":"x@example.com","password":"password123","displayName":"X"}'
# TURN relay ограничен (счётчики растут только при злоупотреблении); IPv6 INPUT DROP
ssh $H 'iptables -L OUTPUT -n -v | grep calaba-turn; ip6tables -S INPUT | head -1'
```
Ожидается: все четыре `ro=true drop=[ALL]`, caddy `add=[CAP_NET_BIND_SERVICE]`, valkey `user=999:1000`, postgres `user=70:70`, api `user=65532`; `NOAUTH Authentication required.`, `noeviction`, `0`; `strict-transport-security: max-age=31536000; includeSubDomains` на `$D` и `rtc.$DOM`; на `/api/me` — `cache-control: no-store`, `x-content-type-options: nosniff`, `referrer-policy: same-origin`; регистрация → `ERROR_CODE_REGISTRATION_CLOSED … 403`; два правила `calaba-turn-relay`; `-P INPUT DROP`.
Relay-check TLS/UDP (4.8) после ограничения — PASS (факт 2026-09-26: relay/tls и relay/udp, ~5 MB за 30 с, счётчики правил не выросли).

Проба relay (только для повторной проверки, делает infra): pion-клиент с кредами из JoinResponse → `CreatePermission` к `127.0.0.1`/`10.0.0.1` должен давать 403 (LiveKit), отправка на `141.105.69.177:<не 7882>` и на внешние адреса — дропаться правилами (слушатель на хосте ничего не получает). Никогда не целиться в порты соседа (9001/9002/54241/33621).

### 4.11 Бэкапы

```sh
ssh $H 'systemctl list-timers calaba-backup.timer --no-pager | sed -n 2p; journalctl -u calaba-backup.service -n 5 --no-pager -o cat; ls -lt /opt/calaba/backups/*/ | head -20'
ssh $H '/opt/calaba/infra/docker/backup/restore.sh test'       # восстановление в calaba_restore_test + сравнение + drop
ssh $H 'systemctl start calaba-backup.service'                  # внеочередной бэкап (например, перед миграцией)
```
Ожидается: таймер на ближайшие 03:30; в журнале `pg ok`, `files ok`, `WARNING: no OFFSITE_RCLONE_REMOTE` (пока нет offsite), `done …`; в каталогах `pg/ files/ caddy/ config/` свежие файлы; `restore test`: `tables restored: N`, `row counts: identical to live DB` (или diff, если данные менялись после дампа), `restore test OK (calaba_restore_test dropped)`.
Факт 2026-09-26: 12 таблиц, счётчики совпали; архив файлов распакован и сравнён `diff -r` с volume — идентично (7 файлов, владелец 65532).

### 4.12 Известные особенности

- В логах Caddy `caddy.listeners.layer4 … matching connection … EOF` — сканеры/обрывы до ClientHello, не ошибка.
- `room.auto_create: false`: комнату в LiveKit создаёт API при join (или `lk room create` в тестах); иначе `requested room does not exist`. После ухода всех участников комната удаляется (`departure_timeout` 20 с).
- Webhook-и от LiveKit идут на `http://127.0.0.1:3000/api/rtc/webhook`; тот же путь снаружи доступен через Caddy, но без подписи LiveKit → 401.
