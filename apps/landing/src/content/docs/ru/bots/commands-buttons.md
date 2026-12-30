---
title: Команды и кнопки
description: Slash-команды бота — регистрация, адресация, разбор; кнопки под сообщениями — клавиатура, нажатия, идемпотентность.
order: 18
---

## Slash-команды

Команда — это обычное сообщение, которое начинается с `/имя`. Люди видят его как текст, а бот, которому оно адресовано, получает разобранную команду в поле `message.command`.

### Регистрация

Бот публикует список своих команд — композер подсказывает их после `/`, люди видят их в профиле бота.

```sh tab="curl"
curl -s -X PUT $CALAB/api/bots/me/commands \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"commands": [{"name": "deploy", "description": "Выкатить ветку на стенд"},
                    {"name": "status", "description": "Состояние сервисов"}]}'
```

```js tab="JavaScript"
await bot.commands([
  { name: 'deploy', description: 'Выкатить ветку на стенд' },
  { name: 'status', description: 'Состояние сервисов' },
]);
```

```python tab="Python"
requests.put(f"{CALAB}/api/bots/me/commands", headers=H, json={"commands": [
    {"name": "deploy", "description": "Выкатить ветку на стенд"},
    {"name": "status", "description": "Состояние сервисов"},
]})
```

- Запрос **полностью заменяет** список. Пустой список — убрать все команды.
- До 100 команд; имя — `[a-z0-9_]{1,32}` (ведущий `/` отбрасывается), описание — до 256 символов, имена уникальны.
- Команды всех ботов комнаты: `GET /api/rooms/{id}/bot-commands` — так композер строит подсказки.

### Адресация

| Сообщение | Кому команда |
|---|---|
| `/name@username аргументы` | боту с этим `username`, если он видит комнату (регистрировать команду не обязательно) |
| `/name аргументы` в комнате | единственному боту комнаты, который зарегистрировал `name`; если таких несколько — это не команда, пишите `@username` |
| `/name аргументы` в DM с ботом | этому боту |
| любая из форм выше ответом в треде | тому же боту: команда приходит в `threadMessageCreate` (`message.threadRootId` — корень), бот становится адресатом этого ответа, даже если не следит за тредом. Ответ «также в комнату» — обычный `messageCreate` с командой. Отвечайте в тред: `threadRootId` в `POST …/messages` (SDK: `bot.reply`) |

После имени должен идти пробел или конец текста. Сообщения, написанные ботами, **никогда** не бывают командами — так боты не зацикливаются друг на друге.

### Что получает бот

В событии `messageCreate` (gateway и вебхук) у адресованного бота заполнено `message.command`:

```json
{
  "messageCreate": {
    "workspaceId": "0191f0c2-0000-7000-8000-00000000a001",
    "message": {
      "id": "0192a1d0-…",
      "roomId": "0191f0d4-0000-7000-8000-00000000b001",
      "authorId": "0191f0c2-7a10-7d3e-9b11-5c2f8e4a6d01",
      "content": "/deploy@opsbot feature/login",
      "command": { "botUserId": "0192a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b", "name": "deploy", "args": "feature/login" }
    }
  }
}
```

`name` — в нижнем регистре, `args` — остаток текста без пробелов по краям. Поле `command` есть только в событиях: в ответах REST и в истории его нет.

```js tab="JavaScript"
bot.on('command', async (c) => {
  if (c.name === 'roll') await bot.reply(c, String(1 + Math.floor(Math.random() * Number(c.args || 6))));
});
```

### Упоминания

Упомянуть бота — обычное упоминание `@<id бота>` в тексте. `GET /api/me/mentions` возвращает сообщения, где упомянут бот.

## Кнопки под сообщениями

Бот может прикрепить к своему сообщению клавиатуру — до 5 рядов по 5 кнопок. Человек нажимает кнопку, бот получает событие `botCallback` и решает, что делать.

### Клавиатура

```sh tab="curl"
curl -s -X POST $CALAB/api/rooms/$ROOM/messages \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"content": "Проверьте черновик", "nonce": "draft-42-v3",
       "inlineKeyboard": {"allowedUserIds": ["0191f0c2-7a10-7d3e-9b11-5c2f8e4a6d01"],
         "rows": [{"buttons": [{"id": "confirm", "label": "Подтвердить", "data": "draft:42:v3"},
                               {"id": "reject", "label": "Отклонить", "data": "draft:42:v3"}]}]}}'
```

```js tab="JavaScript"
const message = await bot.send(roomId, {
  text: 'Проверьте черновик',
  inlineKeyboard: {
    allowedUserIds: [authorId],
    rows: [{ buttons: [
      { id: 'confirm', label: 'Подтвердить', data: 'draft:42:v3' },
      { id: 'reject', label: 'Отклонить', data: 'draft:42:v3' },
    ] }],
  },
});
```

| Поле | Правило |
|---|---|
| `rows[].buttons[]` | до 5 рядов по 5 кнопок |
| `id` | уникален в клавиатуре, 1–64 символа: латиница, цифры, `_`, `-` |
| `label` | 1–80 символов без управляющих |
| `data` | до 512 байт UTF-8 — непрозрачные данные для бота |
| `disabled` | кнопку нельзя нажать |
| `kind` | не задан — обычная кнопка; `INLINE_BUTTON_KIND_INSERT_TEXT` — [вставить текст](#вставка-текста-в-поле-ввода); `INLINE_BUTTON_KIND_REQUEST_CONTACT` — [запрос контакта](#запрос-контакта) |
| `text` | только у «вставить текст»: 1–4000 символов, переносы строк сохраняются; у всех кнопок вместе — до 16 000 |
| `allowedUserIds` | до 50 id; пусто — нажать может любой читатель с `SEND_MESSAGES` |

> [!WARNING]
> Все поля клавиатуры — публичные метаданные сообщения, их видит любой читатель. Не кладите в `data` секреты и токены.

Кнопки вызывают только бота-автора. У пересланных копий сообщения кнопки неактивны.

### Изменение клавиатуры

`PATCH /api/messages/{id}`:

- `inlineKeyboard` не передан — клавиатура остаётся; `{"inlineKeyboard": {}}` или пустые `rows` — убрать.
- Чтобы поменять только клавиатуру, передайте `"preserveContent": true` без `content`. Флаг требует клавиатуру в запросе и не принимает непустой текст.
- Без флага `content` работает как раньше: не передан или пуст — пустой текст (допустимо только с вложениями).
- Любая правка текста или клавиатуры меняет серверный `keyboardRevision` — и правка текста владельцем бота из приложения тоже: клавиатура остаётся, старые нажатия получают `409 KEYBOARD_STALE`.

```js tab="JavaScript"
await bot.edit(message.id, { inlineKeyboard: { rows: [] } });          // убрать, текст оставить
await bot.edit(message.id, { text: 'Черновик v4', inlineKeyboard: next }); // текст и клавиатура разом
```

SDK сам ставит `preserveContent`, когда в правке нет `text`.

### Нажатие

Человек нажимает кнопку — клиент вызывает `POST /api/messages/{id}/interactions` с `{buttonId, keyboardRevision, nonce, kind}` (`kind` — вид кнопки, у обычной не задан). Этот маршрут **только для людей**: бот нажимать кнопки не может. Сервер проверяет `VIEW_ROOM` + `SEND_MESSAGES`, актуальность сообщения и клавиатуры, список `allowedUserIds`, что бот-автор активен и доступен, блокировки и очищенную историю DM. Устаревшая клавиатура или недоступная кнопка — `409 CONFLICT` с `reason` `KEYBOARD_STALE` / `BUTTON_UNAVAILABLE`.

Ответ `200 {interactionId}` означает **«принято», а не «выполнено»**. Сообщение в чат не публикуется. Интерфейс блокирует всю клавиатуру после приёма, пока бот не пришлёт новую ревизию.

### Событие `botCallback`

Приходит **только боту-автору** — через его gateway и через вебхук, если он настроен:

```json
{
  "botCallback": {
    "id": "0192a1e0-…",
    "botUserId": "0192a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
    "userId": "0191f0c2-7a10-7d3e-9b11-5c2f8e4a6d01",
    "workspaceId": "0191f0c2-0000-7000-8000-00000000a001",
    "roomId": "0191f0d4-0000-7000-8000-00000000b001",
    "messageId": "0192a1d0-…",
    "buttonId": "confirm",
    "data": "draft:42:v3",
    "keyboardRevision": "2",
    "createdAt": "2026-10-14T10:05:00Z"
  }
}
```

`workspaceId` пуст в DM. `userId` и `data` берёт сервер — клиент их подделать не может.

```js tab="JavaScript"
bot.on('callback', async (c) => {
  if (await seen(c.id)) return;            // надёжная дедупликация по c.id
  await remember(c.id);
  const draft = await loadDraft(c.data);  // проверьте текущую версию черновика и автора
  if (c.userId !== draft.authorId || draft.version !== 'v3') return;
  await applyOnce(draft, c.buttonId);      // внешний эффект — идемпотентно
});
```

### Гарантии доставки

- **Вебхук** надёжен: доставка ставится в очередь атомарно с приёмом нажатия и повторяется по обычным правилам [вебхуков](./webhooks). Важные действия стройте на вебхуке.
- **Gateway** — «best effort» после фиксации: обычный `RESUME` перешлёт буферизованные события, но новая сессия пропущенные нажатия не вернёт.
- Повтор нажатия тем же человеком с тем же `nonce` (1–64 байта) возвращает исходный `interactionId` без повторной доставки — даже после правки или удаления клавиатуры. Тот же `nonce` для другого нажатия — конфликт. Квитанции живут, пока сообщение не удалено физически. Разные `nonce` могут быть приняты оба.
- Бот обязан надёжно дедуплицировать `callback.id` между транспортами и повторами и делать внешние эффекты идемпотентными. Нажатие, принятое до изменения черновика, не отменяется — сверяйте свою текущую версию. Кеш вебхуков в SDK ограничен и не даёт гарантии «ровно один раз».
- Бот, убранный из последнего общего пространства, не получает старые нажатия из DM.

## Вставка текста в поле ввода

Кнопка вида `INLINE_BUTTON_KIND_INSERT_TEXT` кладёт свой текст в поле ввода той комнаты, где стоит сообщение: в комнате, в личных сообщениях с ботом или в комментариях задачи. Человек правит текст и отправляет его сам, обычным сообщением от своего имени. Само нажатие в чат ничего не отправляет.

```sh tab="curl"
curl -s -X POST $CALAB/api/rooms/$ROOM/messages \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"content": "Черновик письма готов", "nonce": "letter-42",
       "inlineKeyboard": {"rows": [{"buttons": [
         {"id": "send", "label": "Отправить", "data": "letter:42"},
         {"id": "fix", "label": "Поправить", "data": "letter:42",
          "kind": "INLINE_BUTTON_KIND_INSERT_TEXT", "text": "Добрый день!\n\nДоговор во вложении."}]}]}}'
```

```js tab="JavaScript"
await bot.send(roomId, {
  text: 'Черновик письма готов',
  buttons: [[
    { id: 'send', text: 'Отправить', data: 'letter:42' },
    { kind: 'insertText', id: 'fix', text: 'Поправить', insert: 'Добрый день!\n\nДоговор во вложении.', data: 'letter:42' },
  ]],
});

bot.on('callback', async (c) => {
  if (c.buttonId === 'fix') await bot.edit(c.messageId, { buttons: [] }); // черновик уже у человека
});
```

- Бот получает обычный `botCallback` с `buttonId` этой кнопки — например, чтобы убрать кнопки черновика. Отправил ли человек текст, событие не говорит.
- `allowedUserIds` действует как для любой кнопки: остальным сервер откажет, и текст не вставится.
- Если в поле уже что-то набрано, текст добавится в конец после пустой строки.
- Невидимые символы (нулевая ширина, смена направления письма, Unicode-теги) при вставке отбрасываются.
- Ошибки отправки — `422 VALIDATION` с `reason`: `BUTTON_TEXT_REQUIRED` (текст пуст), `BUTTON_TEXT_TOO_LONG` (больше 4000 символов), `KEYBOARD_TEXT_TOO_LONG` (больше 16 000 на клавиатуру); в `used` и `limit` — размер и предел.
- Приложение старой версии такую кнопку не выполняет: сервер отвечает `409 BUTTON_UNAVAILABLE`, событие боту не приходит. Поэтому повторите черновик в тексте сообщения, чтобы его можно было скопировать.

## Запрос контакта

Бот может попросить у человека телефон или почту — как в Telegram. Это кнопка вида `INLINE_BUTTON_KIND_REQUEST_CONTACT` в обычной клавиатуре. Работает **только в личном чате бота с человеком**: в комнате пространства отправка или правка такого сообщения — `400 BAD_REQUEST`, `reason` `BOT_CONTACT_REQUEST_DM_ONLY`.

```sh tab="curl"
curl -s -X POST $CALAB/api/rooms/$DM/messages \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"content": "Оставьте контакт — перезвоним", "nonce": "signup-42",
       "inlineKeyboard": {"rows": [{"buttons": [{"id": "contact", "label": "Поделиться контактом",
         "kind": "INLINE_BUTTON_KIND_REQUEST_CONTACT",
         "fields": ["CONTACT_FIELD_PHONE", "CONTACT_FIELD_EMAIL"],
         "reason": "Чтобы менеджер мог перезвонить", "data": "signup:42"}]}]}}'
```

```js tab="JavaScript"
await bot.send(dmRoomId, {
  text: 'Оставьте контакт — перезвоним',
  buttons: [[{ kind: 'requestContact', text: 'Поделиться контактом', fields: ['phone', 'email'], reason: 'Чтобы менеджер мог перезвонить', data: 'signup:42' }]],
});
```

| Поле | Правило |
|---|---|
| `kind` | `INLINE_BUTTON_KIND_REQUEST_CONTACT`; без него кнопка обычная (`botCallback`) |
| `fields` | `CONTACT_FIELD_PHONE`, `CONTACT_FIELD_EMAIL` — одно или оба, без повторов |
| `reason` | необязательно, до 120 символов — человек видит, зачем боту контакт |

Человек нажимает кнопку и видит карточку: что получит бот (телефон и почта из профиля, подтверждены ли они, пустое поле — «не указан») и вашу причину. Без его подтверждения ничего не уходит. После подтверждения клиент вызывает `POST /api/messages/{id}/buttons/{buttonId}/contact` (без тела, только люди) — контакт **собирает сервер из профиля**, клиент значения не присылает.

Ограничения: одна отдача на кнопку на человека (`409 CONTACT_ALREADY_SHARED`, кнопка показывается как «Отправлено»), не больше 10 отдач в час на человека (`429 CONTACT_SHARE_LIMIT`), ни одного запрошенного поля в профиле — `422 CONTACT_EMPTY`.

### Событие `contactShared`

Приходит **только этому боту** — через gateway и вебхук. Заполнены только запрошенные кнопкой и непустые поля:

```json
{
  "contactShared": {
    "id": "0192a1f0-…",
    "botUserId": "0192a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b",
    "userId": "0191f0c2-7a10-7d3e-9b11-5c2f8e4a6d01",
    "displayName": "Ольга",
    "phone": "+7 999 123-45-67",
    "email": "olga@example.com",
    "emailVerified": true,
    "sharedAt": "2026-10-14T10:05:00Z",
    "roomId": "0192a1c0-…",
    "messageId": "0192a1d0-…",
    "buttonId": "contact",
    "data": "signup:42",
    "fields": ["CONTACT_FIELD_PHONE", "CONTACT_FIELD_EMAIL"]
  }
}
```

- `emailVerified` — адрес подтверждён кодом из письма. `phoneVerified` пока всегда `false`: подтверждения телефона в продукте нет. Поле с `false` в JSON не выводится.
- `id` одинаков в gateway и вебхуке и совпадает с id доставки — дедуплицируйте по нему.
- В чате появляется служебная строка «Вы поделились контактом с @bot: телефон, почта» — её видят оба, значений в ней нет. Бот получает её как обычный `messageCreate` (системное сообщение `contactShared`).
- Факт отдачи (кто, какому боту, какие поля, когда — без значений) записывается в журнал пространства бота: `GET /api/workspaces/{id}/bot-contact-shares` для тех, у кого `VIEW_JOURNALS`.

```js tab="JavaScript"
bot.on('contactShared', async (c) => {
  if (await seen(c.id)) return;
  await saveLead({ userId: c.userId, name: c.displayName, phone: c.phone, email: c.email, emailVerified: c.emailVerified });
});
```

> [!WARNING]
> Контакт — персональные данные. Храните его только для той цели, что указали в `reason`, и не публикуйте в общие комнаты.
