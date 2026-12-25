# Почтовый клиент

Что здесь: движок IMAP/SMTP в десктопе ML.1–ML.7; письма самого сервиса (подтверждение, сброс, приглашения) — в [auth.md](auth.md). Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [2.19 Почтовый движок ML.1–ML.3 (ADR-0088, T1)](#219-почтовый-движок-ml1ml3-adr-0088-t1)

### 2.19 Почтовый движок ML.1–ML.3 (ADR-0088, T1)

Авто: `pnpm -F @calaba/desktop test -- src/main/mail` (discovery, sqlite/FTS, сверка папок, очередь отправки, guard'ы).
Интеграционный (opt-in, нужен Docker):
```
infra/docker/greenmail/gen-cert.sh        # TLS для localhost: движок проверяет сертификат строго
docker compose -f infra/docker/compose.dev.yml --profile mail up -d greenmail
CALABA_MAIL_IT=1 pnpm -F @calaba/desktop test -- engine.it   # ожидается: 6 passed (4 — доверие сертификату, ML.6)
docker compose -f infra/docker/compose.dev.yml --profile mail down
```
- ML.1 Неверный пароль → `AUTH_FAILED` с настройками; верный → аккаунт проверен (IMAP + SMTP).
- ML.2 Отправка себе → письмо во «Входящих» через IDLE за ≤ 2 с, тело и вложение читаются, флаги доходят до сервера, поиск находит, «Архив» создаётся и письмо переезжает.
- ML.3 Письмо от bob → событие `new_mail`. Другой сервер: `CALABA_MAIL_IT_HOST`, `_IMAP_PORT`, `_SMTP_PORT`, `_CA`.
Без Docker — локальный фейк (hoodiecrow + smtp-server, те же порты и пользователи; годится и для `engine.it`): `node apps/desktop/scripts/mail-fake-server.mjs`.
- ML.4 Приложение против фейка: `pnpm -F @calaba/desktop build:app`, запуск с `NODE_EXTRA_CA_CERTS=infra/docker/greenmail/certs/ca.pem`; «Почта» → `alice@example.test` / `secret` → «Не нашли настройки» → серверы `localhost` 3993 / 3465 → «Добавить». Ожидается: 3 письма (HTML с картинкой `cid:` и «Договор.pdf», text/plain в цвете темы, рассылка на белом), PDF сохраняется в «Загрузки» с именем, ссылка → браузер, `mailto:` → новое письмо в Calab, ответ уходит в Sent и на SMTP (лог фейка), флаг/архив/корзина доходят до сервера.
- ML.5 `node apps/desktop/scripts/mail-fake-server.mjs send` → строка за ≤ 3 с без действий, системное уведомление «Bob · New message …», бейдж на рейле; `calab://mail/<base64url("bob@example.test:secret")>` → форма заполнена, фокус на «Добавить».
- ML.6 Самоподписанный сертификат (доверие с первого раза, ADR-0088 §4): как ML.4, но **без** `NODE_EXTRA_CA_CERTS` → после «Добавить» вместо «Не удалось установить защищённое соединение» две плашки (`localhost:3993` и `localhost:3465`): «Сертификат самоподписанный», «Выдан: CN=localhost», отпечаток, «Доверять этому серверу и подключиться». Нажать на первой → остаётся вторая; на второй → ящик добавлен, письма приходят. «Настройки → Почта»: две строки «Сертификат: закреплён ⋯xxxx · Сбросить». Пересоздать сертификат фейка (`gen-cert.sh`, перезапуск) → у ящика «Сертификат сервера изменился» · «Показать и доверять новому» → после подтверждения синхронизация снова идёт. До доверия на сервер не уходит ни одной команды (LOGIN/AUTH).
- ML.7 (3.1.1) `CALABA_MAIL_IT=1 … engine.it` шагом 7: письмо в «Корзину» → `folders.empty` чистит её на сервере, «Входящие» — `INVALID`. В приложении (ML.4): «Корзина» → метла → «Удалить N писем навсегда?» → пусто; после `pnpm -F @calaba/desktop build:app` в выводе «mail engine OK: loads without node_modules», в `~/Library/Logs/Calab/main.log` при открытии «Почты» — `mail: engine spawned`.
