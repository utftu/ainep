# Gemini: экспериментальная авторизация Antigravity

Реализован первый модуль: Google OAuth, защищённая сессия, refresh и CLI. Генерация, discovery проекта/моделей и HTTP-провайдер `/gemini` в этот модуль не входят. Наличие сохранённой OAuth-сессии не подтверждает доступ к подписке или backend Antigravity.

## Использование

Для входа и обновления токенов задайте `GEMINI_OAUTH_CLIENT_ID` и `GEMINI_OAUTH_CLIENT_SECRET` своей регистрации Google OAuth в окружении процесса. Для `status` и `logout` эти параметры не нужны.

Из исходников:

```sh
bun src/proxy/main.ts login gemini
bun src/proxy/main.ts status gemini
bun src/proxy/main.ts logout gemini
```

После `bun run build` можно запускать `bun dist/ainep.js login gemini`. В установленном пакете — `ainep login gemini`, `ainep status gemini`, `ainep logout gemini`. Для этих команд GATEWAY_TOKEN не нужен.

На macOS login открывает локальную страницу с Continue with Google. На других системах напечатанный локальный адрес открывают вручную. В терминал не выводится Google authorization URL, state, verifier, код или токены. Ctrl+C, SIGTERM и SIGHUP отменяют ожидание/сетевой обмен и освобождают lock. Нового таймера или фонового процесса refresh нет.

Внешний Google redirect для экспериментального входа фиксирован: `http://localhost:51121/oauth-callback`. Listener обслуживает только loopback IPv4 и, если доступен, IPv6. При занятом порте вход отклоняется; случайного fallback-порта в CLI нет. Google может отклонить этот кандидат redirect или текущий набор scopes: настоящее принятие сервером пока не проверено. При `redirect_uri_mismatch` запустите новую попытку после проверки совместимости; автоматически подменять redirect/client ID программа не будет.

Для входа по SSH браузер на клиентском компьютере должен попадать на этот callback того компьютера, где работает ainep. Можно заранее организовать SSH forwarding loopback-порта 51121, если он свободен на обеих сторонах. Публичный callback на домене шлюза не реализован; `.status` и `.logout` браузер/forwarding не требуют. Настоящие операции на ceph запускает владелец согласно правилам ramm.

## Хранилище

Корень задаёт абсолютный AINEP_AUTH_DIR, default `~/apps/ainep`. Gemini использует его отдельный подкаталог:

```text
~/apps/ainep/
  credentials.json          # Существующее хранилище ChatGPT
  host.json                 # Существующий host ID ChatGPT
  gemini/
    credentials.json        # Только Gemini OAuth
    session.lock            # Только во время auth-операции
```

Корень и Gemini-каталог должны принадлежать пользователю процесса и иметь 0700. Файл credentials — обычный, owner-only 0600, без symlink/hardlink, максимум 128 KiB. Проверка типа файла не блокируется на FIFO. Запись через приватный временный файл, fsync и rename. Повреждённый/неподдерживаемый файл отклоняется без записи поверх него и без вывода содержимого.

Схема credentials закрытая:

| Поле | Тип и смысл |
| --- | --- |
| `version` | `1` |
| `clientId` | ID настроенного Google OAuth клиента, которому выдана сессия |
| `subject` | Стабильный Google user ID, проверенный через HTTPS userinfo |
| `session.accessToken` | Непустая непробельная ASCII-строка, до 32768 символов |
| `session.refreshToken` | То же ограничение; offline grant текущего входа |
| `session.expiresAt` | Положительное безопасное целое, Unix milliseconds |
| `session.scopes` | От 1 до 32 строк, до 256 символов каждая |

Email/profile, ID token и ответы Google целиком не сохраняются. Host ID, аналогичный регистрации ChatGPT, для этого OAuth-flow не создаётся. Модуль не читает credentials официального Antigravity/Gemini CLI, Keychain или историю пользователя.

Один файл — один аккаунт. Повторный login другого аккаунта не заменяет существующую сессию: сначала нужен явный локальный logout. Провал повторного входа оставляет прежний файл. Новый login должен вернуть собственный refresh token; старый offline grant с новым входом автоматически не смешивается.

Все операции держат отдельный `gemini/session.lock`, включая ожидание браузера и сетевой refresh. Конкурентный вызов получает `busy`; очереди нет. После аварийного завершения lock автоматически не удаляется. Удалять его вручную можно только после проверки, что ни один процесс не обслуживает эту сессию. Операции ChatGPT используют прежнее независимое хранилище/lock.

## OAuth и identity

Endpoints фиксированы в коде:

- Authorization: `https://accounts.google.com/o/oauth2/v2/auth`.
- Code exchange / refresh: `https://oauth2.googleapis.com/token`.
- Identity: `https://www.googleapis.com/oauth2/v2/userinfo?alt=json`.

При повторном входе и refresh клиент должен совпадать с сохранённым clientId. Право запрашивать указанные scopes зависит от регистрации Google OAuth. Источники и границы проверки — [исследование](gemini-research.md).

Authorization Code использует отдельные случайные state и PKCE verifier, S256, `access_type=offline`, `prompt=consent`. Verifier остаётся в памяти и не кодируется в state/authorization URL. Callback проверяет host/path/method, state, неоднозначные/неизвестные параметры, optional issuer и одноразовость. После начала обмена повторный callback отклоняется; ошибка Google не печатается в браузер/терминал целиком.

Запрашиваются scopes с префиксом `https://www.googleapis.com/auth/`:

- `cloud-platform`
- `userinfo.email`
- `userinfo.profile`
- `aicode`
- `cclog`
- `experimentsandconfigs`

Это совместимый с изученными реализациями кандидат набора, а не экспериментально доказанный минимум. Если token response содержит scope, проверяется наличие всех шести. Если scope отсутствует, действует OAuth-семантика неизменённого grant: requested scopes для первого входа или предыдущие scopes для refresh. Схема Google token response проверяет обязательные поля, тип Bearer и срок жизни; неизвестные дополнительные response-поля не используются.

Account identity устанавливается по `id` ответа фиксированного Google userinfo endpoint с новым access token. Ни email, ни непроверенные claims ID token не используются для привязки аккаунта. Userinfo вызывается после code exchange и refresh; несовпадение прежнего subject отклоняется. Успешный ответ авторизации сохраняется только после проверки identity. Не-Bearer/DPoP-сессии не поддерживаются и отклоняются.

Каждый fetch имеет deadline 15 секунд, охватывающий чтение ответа, и общий внешний AbortSignal. Redirect не следует; JSON должен иметь корректный UTF-8, object root и размер до 128 KiB. Сетевые/JSON/OAuth ошибки переводятся в фиксированные безопасные сообщения.

## Refresh и logout

`getGeminiAccessToken` читает хранилище под lock. Действующий access token возвращается с диска; за 60 секунд до истечения запрашивается refresh. Срок действия считается от начала запроса токена по `expires_in` (целое от 1 до 86400 секунд).

Google может не вернуть новый refresh token. Тогда сохраняется прежний; при наличии нового токена пара меняется атомарно. Отсутствующий scope сохраняет прежние permissions. Ответ `400 invalid_grant` удаляет локальную сессию и требует нового login. Другие ошибки, неполный grant, неправильная identity и отмена до записи сохраняют прежний файл. Если Google уже заменил refresh token, а последующая проверка/запись не удалась, может понадобиться повторный login; работоспособность старого grant после такого сбоя не гарантируется.

`status` только читает локальную сессию. Он показывает signed out либо saved session и expired/unexpired access token, всегда с `antigravityAccess: "unverified"`. Он не выполняет refresh, discovery, onboarding или генерацию и не выводит subject/credentials.

`logout` удаляет только `gemini/credentials.json`. Он не обращается к revocation endpoint и не отзывает общий Google grant, который может использовать официальный клиент. Серверный отзыв разрешения/удаление подключения Google — отдельное действие владельца.

## Программный контракт

`src/gemini-auth/gemini-auth.ts` экспортирует `startGeminiLogin`, `getGeminiAccessToken`, `getGeminiStatus`, `logoutGemini`. Параметры: directory (полный путь Gemini-каталога), optional signal и программный fetch request для локального стенда. У login есть программный port override для изолированных тестов; CLI его не предоставляет. Программный параметр `client: { id, secret }` позволяет передать настройки клиента явно. URL назначения фиксированы.

`GeminiAuthError.code`: `required`, `busy`, `storage`, `unavailable`, `cancelled`, `scope_missing`. CLI не печатает необработанные исключения, приватные пути или значения переменных. `NODE_TLS_REJECT_UNAUTHORIZED=0` отклоняется до открытия хранилища/listener.

## Проверки и оставшаяся работа

Локальные тесты проверяют Google OAuth на искусственном upstream, PKCE/state/callback, userinfo identity, scopes, refresh с ротацией/без неё, terminal/transient failures, account switch, redirects, размер/UTF-8, symlink/hardlink/FIFO/права, stale lock, отмену и SIGTERM в отдельном процессе. В полном прогоне 158 тестов вместе с существующими Claude/ChatGPT/API/CONNECT.

Настоящие login, granted scopes, refresh и доступ подписки не проверялись. Discovery и `/gemini` остаются следующим модулем с отдельным контрактом тела/streaming. Этот модуль не делает ainep неотличимым от официального клиента и не обещает защиту от блокировки.
