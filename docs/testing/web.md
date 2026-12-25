# Веб-клиент

Что здесь: сборка и локальный запуск веба, ручной сценарий W1–W17, проверка на стенде (заголовки, CSP, e2e), Web Push. Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [1. Веб-клиент](#1-веб-клиент)
  - [1.1 Сборка и проверка бандла](#11-сборка-и-проверка-бандла) — 1.1–1.2 Веб: сборка и локально: бандл без Electron-кода, e2e:web локально; нужно: Mac/Linux, pnpm, Docker (dev API + LiveKit); ~15 мин
  - [1.2 Локально (API + LiveKit dev)](#12-локально-api--livekit-dev)
  - [1.3 Ручной сценарий W1–W12 (Chrome, плюс Firefox по возможности)](#13-ручной-сценарий-w1w12-chrome-плюс-firefox-по-возможности) — вход, cookie, чат, голос, стрим, приглашения в браузере, карточка ссылки «Открыть в Calab» (W13–W17); нужно: Chrome + Firefox, микрофон, 2 аккаунта; ~30 мин
  - [1.4 Стенд: `https://app.calab.io` и `https://meet.gptunnel.ru`](#14-стенд-httpsappcalabio-и-httpsmeetgptunnelru) — статика, заголовки, CSP, e2e на app и meet; нужно: pnpm, Playwright; аккаунт из 0.2; ~20 мин
- [Web Push при закрытой вкладке (ADR-0173, CBF-202)](#web-push-при-закрытой-вкладке-adr-0173-cbf-202)

## 1. Веб-клиент

ADR-0015: `apps/desktop`, сборка `dist-web`.

Тот же renderer, что у десктопа, со слоем `platform = web`. Отличия от десктопа:
- refresh-токен лежит в HttpOnly-cookie `calaba_refresh` (Path=/api/auth, Secure, SameSite=Strict), access-токен — только в памяти;
- API и gateway работают на том же origin, что и страница;
- PTT работает только при активной вкладке;
- экран выбирается в стандартном окне браузера;
- файлы скачиваются через `a[download]`;
- ссылка-приглашение: `https://<домен>/join/<код>`.

### 1.1 Сборка и проверка бандла
```bash
pnpm -F @calaba/desktop build:web      # → apps/desktop/dist-web; в конце "web bundle OK: no Electron-only code"
```

### 1.2 Локально (API + LiveKit dev)
```bash
# API должен знать origin веб-клиента (CSRF / cookie / gateway):
cd apps/server && PUBLIC_APP_URL=http://localhost:4173 … go run ./cmd/server        # остальные env — как в 2.2
CALABA_WEB_PROXY=http://127.0.0.1:3000 pnpm -F @calaba/desktop preview:web          # dist-web на :4173, /api и /gateway проксируются
CALABA_WEB_URL=http://localhost:4173 pnpm -F @calaba/desktop e2e:web                # ожидается: 2 passed (chromium + firefox)
```
Для dev-режима с HMR: `pnpm -F @calaba/desktop dev:web` (порт 5174; `PUBLIC_APP_URL=http://localhost:5174`).

### 1.3 Ручной сценарий W1–W12 (Chrome, плюс Firefox по возможности)
| # | Действие | Ожидается |
|---|---|---|
| W1 | Открыть `http://localhost:4173` (или стенд) | экран входа **без** поля «Сервер» |
| W2 | Войти | главное окно. DevTools → Application → Cookies: `calaba_refresh`, HttpOnly ✓, Secure ✓, SameSite Strict. `document.cookie` в консоли её не показывает |
| W3 | Перезагрузить страницу | вход сохраняется (`POST /api/auth/refresh` → 200, новая cookie) |
| W4 | Вторая вкладка с тем же адресом | обе вкладки работают. Одновременные refresh не выбрасывают из сессии (Web Locks сериализуют ротацию) |
| W5 | Чат, картинка, файл, скачивание | как в 2.6, пункты 2.6–2.11. Превью картинок — `blob:` URL. «Скачать» сохраняет файл средствами браузера |
| W6 | Голос: клик по голосовой комнате | браузер спросит микрофон, затем «Голос подключён». Звук другого участника слышен |
| W7 | Настройки → Голос → Push-to-talk → «Назначить» → клавиша | подсказка «только когда вкладка активна». Пока вкладка в фокусе — работает. Переключились в другую вкладку — передача прекращается |
| W8 | «Показать экран» → «Начать стрим» | открывается окно выбора браузера (экран / окно / вкладка). После выбора — «В эфире». Зритель (десктоп или веб) видит плитку в углу чата |
| W9 | Зритель: развернуть и открыть во всплывающем окне | работает как в десктопе (popup-окно браузера) |
| W10 | Открыть `https://<домен>/join/<код>` без входа → «Продолжить в браузере», затем войти | сначала карточка ссылки (W13); после «Продолжить в браузере» адрес становится `/`, открывается регистрация с кодом; после входа — диалог «Присоединиться к пространству» с этим кодом |
| W11 | «Выйти» | cookie удалена, повторная загрузка страницы показывает экран входа |
| W12 | Firefox | W1–W6 и W8 (Firefox умеет AV1; если нет — стрим уходит в VP9 или VP8) |
| W13 | Карточка ссылки (docs/09 #53), **приложение Calab не установлено**: открыть `https://<домен>/join/<код>` (и `/r/<код>`) в Chrome, Firefox, Safari | карточка на фоне экрана входа: «Вас пригласили в пространство» (для `/r/` — комната, тип, «в «пространство»»), кнопки «Открыть в Calab», «Продолжить в браузере», ссылка «Скачать приложение» (→ `/download/`), галочка «Всегда открывать в приложении». «Открыть в Calab» → «Открываем Calab…», через ~2 с «Приложение не найдено»; основной становится «Продолжить в браузере», «Скачать приложение» — кнопкой. Страница никуда не уходит (Firefox — без страницы ошибки; Safari может показать своё окно «адрес недействителен» — закрыть) |
| W14 | То же, **приложение установлено** (десктоп Calab, вход выполнен) | «Открыть в Calab» → браузер спрашивает «Открыть Calab?» → приложение выходит на передний план и показывает диалог вступления (`/join/`) или «Войти в комнату …?» (`/r/`); в карточке «Ссылка передана в приложение Calab.» (и если подтверждение заняло больше 2 с — сначала «Приложение не найдено», затем после ухода фокуса то же сообщение) |
| W15 | Отметить «Всегда открывать в приложении», перезагрузить страницу ссылки | приложение пробуется сразу; в карточке «Открываем Calab… Открыть в браузере» — ссылка ведёт в веб-поток. Без приложения — «Приложение не найдено». Снять галочку — при следующем заходе автозапуска нет. Приватное окно / заблокированное хранилище — галочка просто не запоминается, ошибок нет |
| W16 | Уже вошли на вебе, открыть ссылку в той же вкладке/браузере | карточка показывается (без автоперехода); для `/join/` — с именем пространства. «Продолжить в браузере» → диалог вступления / «Войти в комнату …?» |
| W17 | Скопировать ссылку: настройки пространства → «Приглашения», настройки комнаты → «Ссылка для гостей», строка «Пригласить в комнату ›» под своей voice-комнатой (веб и десктоп) | в буфере всегда `https://<домен>/join/<код>` / `https://<домен>/r/<код>`, никогда `calab://` |

Известно: Firefox не проходит ICE до LiveKit в Docker на `127.0.0.1` (локальный dev-стенд). На стенде с публичным IP это ограничение не действует.

### 1.4 Стенд: `https://app.calab.io` и `https://meet.gptunnel.ru`
После публикации `dist-web` (infra, `sync.sh`): сценарий W1–W12 и e2e ниже. Стенд в режиме приглашений: e2e входит существующим аккаунтом (`CALABA_WEB_LOGIN`/`CALABA_WEB_PASSWORD`) или регистрируется по коду (`CALABA_WEB_INVITE`) — подробно ниже.

#### Статика, заголовки, e2e

Публикация: `pnpm -F @calaba/desktop build:web` (→ `apps/desktop/dist-web`), затем (infra) `infra/docker/sync.sh caddy` (статика уезжает в `/opt/calaba/web` без `*.map`; `caddy` в аргументах — чтобы заодно применить правки Caddyfile, для одной статики перезапуск не нужен).

```sh
for d in app.calab.io meet.gptunnel.ru; do A=https://$d
  for p in / /rooms/x /assets/missing.js /metrics /readyz /healthz /api/me; do echo "$d$p $(curl -s -o /dev/null -w '%{http_code}' $A$p)"; done
  W=$(curl -s $A/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js'); echo "$W: $(curl -sI $A/$W | grep -iE 'content-type|cache-control' | tr -d '\r' | tr '\n' ' ')"
done
curl -sI https://$D/ | grep -iE 'content-security|permissions-policy|x-content|referrer|x-frame|cache-control'
```
Ожидается: `/` и `/rooms/x` → 200 (`<title>Calab`), `/assets/missing.js` → 404 (без `immutable`), `/metrics` и `/readyz` → 404, `/healthz` → 200, `/api/me` → 401; ассеты (`index-*.js`, `mic-processor.worklet-*.js`) → `text/javascript`, `public, max-age=31536000, immutable`, `content-encoding: zstd|gzip`; на `/`: `cache-control: no-cache`, CSP с `script-src 'self' 'wasm-unsafe-eval'` и `connect-src 'self' wss://rtc.calab.io https://rtc.calab.io wss://rtc.calab.io https://rtc.calab.io`, `permissions-policy: microphone=(self), display-capture=(self), speaker-selection=(self), autoplay=(self)`, `nosniff`, `same-origin`, `DENY`.

E2E против стенда. С 2026-09-26 стенд в `invite`-режиме, поэтому спека умеет два пути:
- **вход существующим аккаунтом** (предпочтительно, не тратит использования кода): `CALABA_WEB_LOGIN` + `CALABA_WEB_PASSWORD` (например `owner@calaba.test`; пароль в `/opt/calaba/infra/docker/.env.accounts` на стенде). Каждый прогон создаёт у аккаунта новое пространство `Web <browser>-<id>`;
- **регистрация по коду**: `CALABA_WEB_INVITE=<код>` (код пространства `team` — в том же `.env.accounts`; 10 использований, каждый прогон тратит одно на браузер). Создаёт пользователя `web-<browser>-<id>@example.com`.
```sh
P=$(ssh root@141.105.69.177 "awk '\$1==\"owner@calaba.test\"{print \$2}' /opt/calaba/infra/docker/.env.accounts")   # строки файла: «email пароль»
CALABA_WEB_LOGIN=owner@calaba.test CALABA_WEB_PASSWORD="$P" CALABA_WEB_URL=https://app.calab.io pnpm -F @calaba/desktop e2e:web   # 4 passed
CALABA_WEB_FF_VOICE=1 CALABA_WEB_LOGIN=owner@calaba.test CALABA_WEB_PASSWORD="$P" CALABA_WEB_URL=https://app.calab.io pnpm -F @calaba/desktop e2e:web   # 4 passed (голос и в Firefox)
CALABA_WEB_LOGIN=owner@calaba.test CALABA_WEB_PASSWORD="$P" CALABA_WEB_URL=https://meet.gptunnel.ru pnpm -F @calaba/desktop e2e:web   # 4 passed
```
Electron-E2E так же: `CALABA_LOGIN` + `CALABA_PASSWORD` или `CALABA_INVITE`, плюс `CALABA_E2E_SERVER_URL`.
Сервер ограничивает частоту создания пространств: три прогона подряд одним аккаунтом за минуту дают «too many requests» на шаге «Создать». Поэтому между прогонами делайте паузу ≥ 1 мин или используйте для `.ru` другой аккаунт (`bob@calaba.test`). После прогонов удалите тестовые пространства `Web …` (Настройки пространства → «Удаление» или `DELETE /api/workspaces/<id>`), чтобы не засорять стенд.
Если падает на `cookie?.httpOnly` (`undefined`) — на стенде старый api без cookie-режима: `infra/docker/sync.sh api`.
Если падает на `page.goto: net::ERR_TUNNEL_CONNECTION_FAILED` / `NS_ERROR_CONNECTION_REFUSED`, а `curl --resolve app.calab.io:443:141.105.69.177 https://app.calab.io/healthz` даёт 200 — это локальный VPN/прокси (fake-IP DNS), а не стенд. Обход — конфиг `infra/docker/tools/playwright.stand.config.ts` (все имена резолвятся в IP стенда, прокси выключен; пример запуска — в его шапке): `cd apps/desktop && CALABA_FORCE_IP=141.105.69.177 CALABA_WEB_URL=https://app.calab.io CALABA_WEB_LOGIN=… CALABA_WEB_PASSWORD=… pnpm exec playwright test --config ../../infra/docker/tools/playwright.stand.config.ts`.

CSP/RNNoise вручную: открыть `https://app.calab.io`, войти, зайти в голосовую комнату, DevTools → Console. Не должно быть `Refused to …`/`Content Security Policy` и `RNNoise unavailable, falling back…` (это предупреждение пишется, если worklet с WASM не стартовал за 2 с). Допустимо: `Unrecognized feature: 'speaker-selection'` (Chrome), `401` на первый `/api/auth/refresh` до входа. В «Настройки → Голос и устройства» строка «Вероятность речи (RNNoise)» показывает проценты, а не «нет — RNNoise выключен».

## Web Push при закрытой вкладке (ADR-0173, CBF-202)
Нужен API с `VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY/VAPID_SUBJECT` (`npx web-push generate-vapid-keys`) и прод-сборка веба по https.
1. Chrome, веб, вход паролем → Настройки → Уведомления → «Уведомления при закрытой вкладке» → разрешить. Без VAPID на сервере строки нет.
2. Закрыть вкладку. С другого аккаунта написать в личку → системное уведомление с именем и текстом; клик открывает веб в этой личке.
3. «Предпросмотр сообщений» выключен → в уведомлении нет текста.
4. Вкладка открыта и в фокусе → push не показывается (уведомлением владеет страница); вкладка в фоне → одно уведомление, без дубля.
5. Звонок с закрытой вкладкой → «Входящий звонок»; звонящий отменил → уведомление исчезает.
6. Выключить переключатель / выйти из аккаунта → новые сообщения при закрытой вкладке не приходят.
