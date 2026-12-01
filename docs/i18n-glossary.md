# Глоссарий локализации (ADR-0022)

Единые термины для всех словарей (`apps/desktop/src/renderer/i18n/<locale>/*.ts`). Источник правды — `ru`; `en` — базовый для переводов на `es` и `zh-CN`. Колонки `es`/`zh-CN`/`de` — рекомендация для будущих переводчиков (проверка носителями — позже).

## Стиль

- **en**: продуктовый английский в духе Slack/Discord. *Sentence case* везде (кнопки, заголовки, пункты меню): «Create room», не «Create Room». Коротко, активный залог, без «please» в кнопках. Второе лицо («you»). Без точки в конце кнопок, пунктов меню, тостов из одной фразы; с точкой — в подсказках из полных предложений (как в `ru`).
- Кавычки-«ёлочки» `«…»` в `ru` → в `en` обычные двойные “…” (типографские), в `es` «…», в `zh-CN` “…”.
- Многоточие `…` в пункте меню/кнопке сохраняется (открывает диалог).
- Плейсхолдеры `{x}` — те же имена, что в `ru`, переставлять можно, удалять/переименовывать нельзя (проверяет `i18n.keys.test.ts`).
- Множественное число — только через ключи-объекты форм (`{ one, few, many, other }` для `ru`; `{ one, other }` для `en`/`es`; `{ other }` для `zh-CN`) и `plural(key, n)`. Склеивать число и слово в коде нельзя.
- Горячие клавиши, названия ОС-разделов (System Settings, Privacy & Security) — как в самой ОС на этом языке.
- **de**: «Sie» (вежливая форма, выбор автора перевода, PR #335), *Satzanfang groß* как в немецком (существительные с заглавной); «Arbeitsbereich» (workspace), «Raum»/«Sprachraum» (не «Zimmer»), «Weiterleiten» (forward сообщения), «Vorwärts» — только навигация назад/вперёд. Кавычки „…“. Множественное число — `{ one, other }`. Немецкий длинный: короткие слова в кнопках, составные слова не дробить.
- Имя продукта — **Calab** (не переводится и не склоняется в `en`).

## Термины

| ru | en | es | zh-CN | de | Примечание |
|---|---|---|---|---|---|
| пространство | workspace | espacio | 工作区 | Arbeitsbereich | Верхний уровень (как Slack workspace / Discord server) |
| комната | room | sala | 房间 | Raum | Текстовая/голосовая; не «channel» |
| голосовая комната | voice room | sala de voz | 语音房间 | Sprachraum | |
| категория | category | categoría | 分类 | Kategorie | |
| в голосе | in voice | en voz | 语音中 | im Sprachraum | «Вы в голосе» = “You're in voice” |
| подключиться к голосу | join voice | unirse a la voz | 加入语音 | dem Sprachraum beitreten | |
| отключиться (от голоса) | disconnect / leave voice | desconectar | 断开 | Sprachraum verlassen / trennen | |
| стрим, показ экрана | screen share (сущ.), share screen (глагол) | pantalla compartida / compartir pantalla | 屏幕共享 | Bildschirmfreigabe / Bildschirm teilen | «Стримить» = “Share”; «стример» = “presenter” |
| смотреть стрим | watch | ver | 观看 | ansehen | «3 смотрят» = “3 watching” |
| камера | camera | cámara | 摄像头 | Kamera | |
| микрофон выключен | muted | silenciado | 已静音 | stummgeschaltet | Кнопка: “Mute” / “Unmute” |
| выключить звук (всех) | deafen | ensordecer | 关闭声音 | Ton aus (Deafen) | Кнопка: “Deafen” / “Undeafen” |
| заглушить для меня | mute for me | silenciar para mí | 对我静音 | für mich stummschalten | Локально |
| не слышать | stop hearing / “Don't hear” | no escuchar | 不收听 | nicht hören | Локально, голос + звук стрима |
| push-to-talk (PTT) | push-to-talk | pulsar para hablar | 按键说话 | Push-to-Talk | |
| порог активации | input sensitivity / activation threshold | umbral de activación | 激活阈值 | Aktivierungsschwelle | |
| шумодав | noise suppression | supresión de ruido | 降噪 | Rauschunterdrückung | |
| эхоподавление | echo cancellation | cancelación de eco | 回声消除 | Echounterdrückung | |
| устройство ввода / вывода | input / output device | dispositivo de entrada / salida | 输入 / 输出设备 | Eingabe- / Ausgabegerät | |
| участник | member | miembro | 成员 | Mitglied | В составе пространства; в комнате — “people in room” |
| владелец | owner | propietario | 所有者 | Eigentümer | |
| администратор | admin | administrador | 管理员 | Administrator | |
| модератор | moderator | moderador | 版主 | Moderator | |
| гость | guest | invitado | 访客 | Gast | |
| приглашение | invite | invitación | 邀请 | Einladung | Сущ. и глагол “Invite” |
| ссылка на комнату | room link | enlace de la sala | 房间链接 | Raumlink | |
| закрепить / закреплённые | pin / pinned | fijar / fijados | 置顶 / 已置顶 | anheften / angeheftet | |
| упоминание, упомянуть | mention | mención | 提及 | Erwähnung / erwähnen | |
| личные сообщения (ЛС) | direct messages (DMs) | mensajes directos | 私信 | Direktnachrichten | Одиночный — “direct message”, коротко “DM” |
| ответить | reply | responder | 回复 | antworten | |
| реакция | reaction | reacción | 表情回应 | Reaktion | |
| непрочитанные | unread | no leídos | 未读 | ungelesen | |
| в сети | online | en línea | 在线 | online | |
| отошёл | idle / away | ausente | 离开 | abwesend | Статус: “Idle” |
| не беспокоить | do not disturb | no molestar | 请勿打扰 | Bitte nicht stören | |
| невидимка | invisible | invisible | 隐身 | unsichtbar | |
| статус (текст) | status | estado | 状态 | Status | |
| профиль | profile | perfil | 个人资料 | Profil | |
| никнейм (в пространстве) | nickname | apodo | 昵称 | Spitzname | |
| роль | role | rol | 角色 | Rolle | |
| разрешения (права) | permissions | permisos | 权限 | Berechtigungen | |
| настройки | settings | ajustes | 设置 | Einstellungen | |
| уведомления | notifications | notificaciones | 通知 | Benachrichtigungen | |
| звуки | sounds | sonidos | 提示音 | Töne | |
| онбординг | setup / onboarding (внутр.) | configuración inicial | 初始设置 | Einrichtung | В UI — “Get started” |
| сервер | server | servidor | 服务器 | Server | Адрес сервера команды |
| сессия, устройство | session, device | sesión, dispositivo | 会话、设备 | Sitzung, Gerät | |
| битрейт | bitrate | tasa de bits | 码率 | Bitrate | |
| качество | quality | calidad | 质量 | Qualität | |
| экономить трафик | data saver | ahorro de datos | 省流量 | Datensparmodus | |
| соединение | connection | conexión | 连接 | Verbindung | «Проверить соединение» = “Test connection” |
| переподключение | reconnecting | reconectando | 正在重新连接 | Verbindung wird wiederhergestellt | |
| обновление | update | actualización | 更新 | Update | |
| загрузить (файл) | upload | subir | 上传 | hochladen | Скачать — download / descargar / 下载 |
| вложение | attachment | adjunto | 附件 | Anhang | |
| удалить | delete | eliminar | 删除 | löschen | Для участника из пространства — “remove” |
| выгнать / отключить от голоса | disconnect (from voice) | desconectar | 断开连接 | vom Sprachraum trennen | |
| переместить | move | mover | 移动 | verschieben | |
| как в системе | system default / “Use system language” | según el sistema | 跟随系统 | wie im System | |
| вики | Wiki | Wiki | 维基 | Wiki | Раздел страниц рабочей области (ADR-0096) |
