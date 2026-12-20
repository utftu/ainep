# ainep

Шлюз запросов к AI-провайдерам с отдельными маршрутами и закрытыми схемами. Claude на `/claude` передаёт клиентский OAuth Bearer к фиксированному upstream; его credentials управляет клиент. ChatGPT на `/chatgpt` использует серверный OAuth разрешённой подписки и отдельный ключ доступа к шлюзу. Antigravity на `/antigravity/openai` принимает текст и изображения через официальный CLI по личной подписке.

## Установка npm-пакета

Для запуска в k3s подготовлен [OCI-образ](docs/docker.md): `dist/ainep-0.3.0-linux-amd64.oci.tar`. Сборка через Docker Buildx с `--output type=oci`. Настройки, OAuth volume и TLS подключаются при запуске пода.

Health как в h11-x: GET/HEAD `/ping` → `200 pong`, `/ready` → `200 []`, при остановке → `503 ["shutdown"]`. Пробы без авторизации и запросов к провайдерам. SIGTERM/SIGINT дают активным запросам до 25 секунд, затем отменяют оставшиеся и ждут cleanup; настройка `SHUTDOWN_GRACE_MS`. Подробности — [контракт контейнера](docs/docker.md).

API принимает до 16 одновременных запросов суммарно для Claude, ChatGPT и Antigravity, включая открытые SSE. При перегрузке — HTTP 429 и `Retry-After: 1`, без очереди. `GATEWAY_MAX_IN_FLIGHT` меняет лимит; `GATEWAY_REQUEST_TIMEOUT_MS` задаёт полный deadline от чтения тела до конца ответа (по умолчанию 600000 мс). Health-пробы не занимают слоты.

Подготовлена версия 0.3.0; она ещё не опубликована в registry. Требуется установленный Bun >=1.3.0 в PATH: Node.js сам по себе недостаточен.

После публикации:

```sh
bunx ainep
bunx ainep --help
bunx ainep --version
```

Для глобальной установки: `npm install -g ainep` или `bun add -g ainep`. Команда `ainep` без аргументов запускает общий HTTPS-вход API и CONNECT с переменными окружения, описанными ниже. Bun читает `.env` из рабочей папки; запускайте сервер из отдельной папки с его конфигурацией. `ainep connect` остаётся отдельным совместимым режимом; OAuth Claude обновляет сам клиент, OAuth ChatGPT — шлюз.

Локальную упаковку можно проверить до публикации:

```sh
npm pack --dry-run
npm pack
```

`prepack` запускает проверку типов, тесты и сборку. В npm-архив включаются только `dist/ainep.js`, package.json, README и файл лицензии, если он добавлен. Исходники, тесты, отчёты, `.env`, сертификаты и декларации внутренних модулей не публикуются. Зависимости desy/h11 устанавливаются npm отдельно и не встроены в сборку.

## ChatGPT

Вход через подписку ChatGPT:

```sh
ainep login chatgpt
ainep status chatgpt
ainep logout chatgpt
```

Из исходников: `bun src/proxy/main.ts login chatgpt`. На macOS login открывает локальную страницу в браузере для входа и разрешения использования плана. Credentials хранятся с правами 0600 в `~/apps/ainep`; другую приватную папку можно задать абсолютным `AINEP_AUTH_DIR`. Ключ GATEWAY_TOKEN для auth-команд не нужен. Ручной прогон 2026-11-22 подтвердил настоящий вход, каталог моделей и короткую генерацию через gateway; [обезличенный результат](docs/chatgpt-live-check.json). Автоматические тесты используют искусственные credentials.

После входа запустите сервер с GATEWAY_TOKEN. Клиент использует base URL `https://<gateway>/chatgpt/v1` и `Authorization: Bearer <GATEWAY_TOKEN>`. Gateway подставляет свой OAuth к фиксированному `https://api.openai.com`; клиентский ключ в OpenAI не отправляется. Одновременные x-api-key/x-gateway-token отклоняются.

| Метод | Маршрут | Формат |
| --- | --- | --- |
| GET | `/chatgpt/v1/usage` | Проценты и даты сброса лимитов отдельной сессии Codex |
| GET | `/chatgpt/v1/models` | Каталог OpenAI с массивом models |
| POST | `/chatgpt/v1/responses` | Responses API, SSE |

В другом терминале с тем же GATEWAY_TOKEN можно получить каталог:

```sh
curl http://127.0.0.1:8443/chatgpt/v1/models \
  -H "Authorization: Bearer $GATEWAY_TOKEN"
```

Выберите доступный slug из каталога вместо MODEL_SLUG и отправьте запрос:

```sh
curl -N http://127.0.0.1:8443/chatgpt/v1/responses \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"MODEL_SLUG","input":[{"role":"user","content":"Привет!"}],"stream":true,"store":false}'
```

model/input/stream/store обязательны, input — непустой массив, stream только true, store только false. Поддерживаются изображения/файлы как входы, function/custom tools через namespaces или additional_tools, web search, reasoning items, verbosity и JSON Schema. Инструменты выполняет клиент; он возвращает tool outputs и исходные завершённые reasoning/assistant items в следующем запросе. Gateway сохраняет принятые декодированные байты и не исполняет инструменты. Неподдерживаемые поля дают 400 до чтения OAuth и вызова upstream.

Генерация изображений, hosted MCP, Code Interpreter, tool_search, temperature/top_p/max_output_tokens и другие запрещённые режимом подписки функции отклоняются. Доступность моделей и функций для конкретного аккаунта определяет OpenAI. Отсутствие входа, разрешения на план или busy хранилища дают безопасный 503; upstream-ошибки передаются с исходным телом/статусом, повторов нет.

Для проверки лимитов войдите в тот же аккаунт в [контейнере Codex](docs/deployment.md#лимиты-codex). Снимок обновляется по запросу и хранится до пяти минут. Обработка моделей и диалогов работает независимо от входа Codex.

```sh
curl --fail-with-body https://ainep.utftu.com/chatgpt/v1/usage \
  -H "Authorization: Bearer $GATEWAY_TOKEN"
```

Подробные схемы и коды ошибок: [docs/chatgpt-contract.md](docs/chatgpt-contract.md). Хранение, refresh и перенос на VPS: [docs/chatgpt-auth.md](docs/chatgpt-auth.md).

## Antigravity по личной подписке

`GET /antigravity/openai/v1/models` возвращает доступные модели текущего аккаунта. Используйте тот же ключ шлюза, что и для задач. Запрос не принимает тело и query-параметры.

```sh
curl --fail-with-body https://ainep.utftu.com/antigravity/openai/v1/models \
  -H "Authorization: Bearer $GATEWAY_TOKEN"
```

Пример фрагмента каталога

```json
{
  "models": [
    { "slug": "gemini-4-neon-high", "display_name": "Gemini Neon (High)" }
  ]
}
```

Для обоих каталогов, ChatGPT и Antigravity, читайте `models[].slug` и `models[].display_name`. ChatGPT сохраняет дополнительные сведения провайдера. Для получения каталога Antigravity используйте HTTP GET, поскольку метод OpenAI SDK `models.list()` ожидает массив `data`.

В поле `model` передайте точное значение `slug`. Работник сверит его с каталогом и передаст его [официальному CLI](https://antigravity.google/docs/cli/reference/) через настройки ACP для обоих вариантов ввода. Для автоматического выбора передайте `"antigravity"`. Этот псевдоним работает без чтения каталога и не входит в список. В JSON и событиях SSE поле `response.model` содержит запрошенное значение.

Каталог читается через `agy models` по запросу. Одновременные обращения к списку и проверка выбора модели используют один кэш на пять минут. После смены аккаунта список может оставаться прежним до истечения кэша. Неизвестный идентификатор возвращает HTTP 400 `unsupported_model` до начала генерации. Ошибка чтения каталога возвращает 502 `antigravity_models_unavailable`, отсутствие входа — 503 `antigravity_auth_required`. Ошибки не кэшируются.

`POST /antigravity/openai/v1/responses` принимает одну задачу для официального агента Google. В OpenAI SDK задайте `base_url="https://ainep.utftu.com/antigravity/openai/v1"`, передайте ключ ainep как `api_key` и вызовите `client.responses.create(model="antigravity", input="Объясни этот diff …")`. Текст доступен в `response.output_text`.

```sh
curl --fail-with-body https://ainep.utftu.com/antigravity/openai/v1/responses \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-4-neon-high","input":"Ответь одним словом: готово"}'
```

### Продолжение диалога Antigravity

Для первого хода отправьте обычный запрос. Возьмите `id` из завершённого JSON-ответа или `response.id` из события `response.completed`. Передайте его в `previous_response_id` вместе с той же моделью и только новым вводом. Без этого поля начнётся новый диалог. При сжатии истории отправьте сводку и новые сообщения в новый диалог.

Каждый ID действует до начала следующего шага. При обрыве после отправки шага потребуется восстановить контекст из локальной истории. Неизвестный, чужой или использованный ID даёт 404 `previous_response_not_found`, смена модели даёт 409 `previous_response_model_mismatch`. Если сам CLI потерял сессию после открытия SSE, проверьте `response.failed`. Ошибки 413 и 409 сохраняют ID.

### Ограничение входного текста Antigravity

На один ход допускается **184 320 байт (180 КиБ)** текста в UTF-8. Для строки учитывается весь `input`, для массива суммируются значения `text` всех блоков `input_text`. Подсчёт идёт после распаковки и разбора JSON. Экранирование JSON и base64 изображений не входят в этот счётчик. Для всего тела по-прежнему действует отдельный лимит 16 МиБ по умолчанию.

При превышении работник вернёт HTTP 413 с JSON до запуска `agy`, в том числе при `stream: true`. Пример для 193 457 байт

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "input_too_large",
    "message": "Antigravity input text is 193457 UTF-8 bytes. Maximum is 184320 bytes.",
    "limit_bytes": 184320,
    "actual_bytes": 193457
  }
}
```

Клиенту стоит обрабатывать `input_too_large` до чтения SSE, сокращать историю и результаты инструментов до `limit_bytes`, сохраняя обязательные инструкции и схемы. Повторять тот же запрос без изменений бессмысленно. Превышение общего лимита HTTP-тела даёт отдельную ошибку `body_too_large`.

Это защитный порог шлюза для одного шага `agy`. Он оставляет место под служебные данные агента. [Контекст модели](https://antigravity.google/docs/learn/context-and-tokens/) также расходуется на инструкции, инструменты и историю. Фактический бюджет зависит от версии CLI и модели. [Измерения на ceph](docs/decisions.md#защита-входного-текста-antigravity)

### Изображения на входе

Чтобы отправить картинку, передайте в `input` массив из одного сообщения с `role: "user"`. В `content` можно чередовать блоки `input_text` и `input_image`. Порядок сохраняется. Например, чтобы отправить локальный файл `screen.png`, выполните

```sh
bun -e '
  const data = Buffer.from(await Bun.file("screen.png").arrayBuffer()).toString("base64")
  console.log(JSON.stringify({
    model: "gemini-4-neon-high",
    input: [{ role: "user", content: [
      { type: "input_text", text: "Что на скриншоте?" },
      { type: "input_image", image_url: "data:image/png;base64," + data }
    ] }]
  }))' | curl --fail-with-body https://ainep.utftu.com/antigravity/openai/v1/responses \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @-
```

Шлюз принимает inline PNG, JPEG, WebP и GIF. Он проверяет base64 и сигнатуру формата. Поддержка конкретной картинки зависит от модели. Допустимо указать `detail: "auto"` или опустить это поле. Внешние ссылки, пути, `file_id` и другие уровни `detail` дают HTTP 400. Лимит по умолчанию составляет 16 МиБ на весь JSON с учётом base64. Изображения обрабатывает [официальный агент через ACP](https://antigravity.google/docs/ide/extensions/acp/). В ответе возвращается текст.

### Ответ и ограничения

Для SSE добавьте `"stream": true` и используйте `curl -N`. Части текста приходят в `response.output_text.delta`, итог в `response.completed`, ошибка агента в `response.failed`. При отсутствии входа работник возвращает `antigravity_auth_required` (HTTP 503 для JSON). Другие ошибки выполнения дают HTTP 502 для JSON. Работник обслуживает одну задачу одновременно, при занятости отдаёт 429. Доступны поля `model`, `input`, `stream` и `previous_response_id`. Без ID предыдущего ответа начинается отдельный разговор. Файлы, терминал, MCP и веб-инструменты ограничены правилами разрешений CLI. Для генерации нужна активная сессия официального CLI в контейнере работника. [Вход на ceph](docs/deployment.md#личный-аккаунт-antigravity) · [Протокол headless CLI](https://antigravity.google/docs/cli/headless/)

## Лимиты подписок

Оба маршрута принимают GET без тела и query. Передавайте ключ шлюза в `Authorization`.

```sh
curl --fail-with-body https://ainep.utftu.com/antigravity/openai/v1/usage \
  -H "Authorization: Bearer $GATEWAY_TOKEN"
```

Пример ответа Antigravity с двумя группами моделей

```json
{
  "checked_at": 1797708000,
  "groups": {
    "gemini": {
      "name": "Gemini Models",
      "five_hours": { "used_percent": 2.003, "remaining_percent": 97.997, "resets_at": 1797708353 },
      "weekly": { "used_percent": 1.431, "remaining_percent": 98.569, "resets_at": 1798295153 }
    },
    "third_party": {
      "name": "Claude and GPT models",
      "five_hours": { "used_percent": 0, "remaining_percent": 100, "resets_at": null },
      "weekly": { "used_percent": 0, "remaining_percent": 100, "resets_at": null }
    }
  }
}
```

| Маршрут | Ключи групп | Источник |
| --- | --- | --- |
| `/antigravity/openai/v1/usage` | `groups.gemini`, `groups.third_party` | `agy usage --json` |
| `/chatgpt/v1/usage` | `groups.codex` | `account/rateLimits/read` |

**Изменение контракта ChatGPT.** Клиентам со старым ответом `checkedAt`, `primary`, `secondary` нужно перейти на [новую схему](docs/chatgpt-contract.md#остаток-лимитов-codex). Например, недельный остаток доступен в `groups.codex.weekly.remaining_percent`.

Каждая группа содержит `name` и доступные окна `five_hours` и `weekly`. Отсутствующие группы и окна пропускаются. Проценты округлены до трёх знаков после запятой. Время проверки `checked_at` и сброса `resets_at` указано в секундах Unix. Неизвестное время сброса обозначено `null`.

Работники получают данные только по запросу, без генерации и фонового опроса. У каждого собственный кэш в памяти до пяти минут или ближайшего сброса. Одновременные запросы используют одно чтение. После смены аккаунта Antigravity старый снимок может сохраняться до истечения кэша. Ошибки не кэшируются. Внешние ответы содержат `Cache-Control: no-store`.

Если требуется вход, работник Antigravity возвращает 503 `antigravity_auth_required`. При ошибке CLI, неподдерживаемой схеме или превышении 20 секунд он возвращает 502 `antigravity_usage_unavailable`. При недоступном работнике шлюз возвращает 502 `upstream_error`.

## Сервер

Нужен Bun 1.3.0 или новее:

```sh
bun install --frozen-lockfile
```

В `.env` с правами 600 задать только отдельный ключ доступа к шлюзу:

```dotenv
GATEWAY_TOKEN="заменить-случайным-ключом"
```

Ключ должен содержать минимум 32 печатных ASCII-символа без пробелов. Генерация: `openssl rand -hex 32`. Файл `.env` исключён из git. `ANTHROPIC_AUTH_TOKEN` на сервере больше не используется; старое серверное значение следует убрать из своего окружения/хранилища при миграции. Программа не читает Keychain.

```sh
bun start
```

По умолчанию listener `http://127.0.0.1:8443`. Для внешнего listener задать `GATEWAY_HOST`, `GATEWAY_PORT`, `TLS_CERT_FILE`, `TLS_KEY_FILE`. Без TLS внешний listener запрещён; проверку TLS upstream отключать нельзя. Сборка: `bun run build`, запуск: `bun dist/ainep.js`.

## Клиент и авторизация Claude

Для запуска через launcher задайте на Mac один адрес шлюза и общий ключ в окружении или `.env` с правами 600:

```dotenv
GATEWAY_URL=https://ainep.utftu.com
GATEWAY_TOKEN="заменить-ключом-сервера"
```

Адрес — origin без `/claude`, имени пользователя и пароля. CONNECT использует тот же origin; необязательный CONNECT_PROXY_URL сохраняет отдельный override. Для локального запуска допустим `http://127.0.0.1:8443`; вне loopback требуется HTTPS.

```sh
ainep run claude
ainep run claude --resume
```

Из исходников: `bun src/proxy/main.ts run claude`; после сборки: `bun dist/ainep.js run claude`. Штатный Claude Code должен быть установлен в PATH. Launcher передаёт аргументы без shell, рабочую папку, stdin/stdout/stderr и код завершения; SIGINT/SIGTERM/SIGHUP передаются клиенту. API-сервер и CONNECT-сервер он не запускает.

Настройки применяются только к дочернему процессу: launcher добавляет `/claude`, задаёт `ANTHROPIC_CUSTOM_HEADERS` с ключом шлюза, формирует proxy URL с кодированным паролем. Заменяет верхний и нижний регистр HTTP_PROXY/HTTPS_PROXY/ALL_PROXY и NO_PROXY; bypass содержит только hostname API-шлюза и loopback. Прежние custom headers заменяются целиком. Остальное окружение, включая клиентскую авторизацию, наследуется. Ключ доступен дочернему клиенту в его окружении; launcher его не печатает и не сохраняет.

Команда не устанавливает alias `claude`, не меняет shell-конфигурацию и не блокирует прямую сеть средствами ОС. Настройки HTTPS_PROXY могут ограничивать сетевые инструменты/MCP тем же списком хостов CONNECT. Проверки launcher выполнены с искусственным клиентом; реальный OAuth login/refresh этим не подтверждён.

Схема для проверенного custom API origin:

```text
ANTHROPIC_BASE_URL=https://<домен-шлюза>/claude
ANTHROPIC_CUSTOM_HEADERS=x-gateway-token: <отдельный-ключ-шлюза>
```

Это обозначения настроек, а не готовые секреты или инструкция извлечения токена из Keychain. Штатный OAuth access token клиент добавляет в `Authorization: Bearer`; шлюз передаёт его без подмены. Сам `x-gateway-token` остаётся на шлюзе. `x-api-key`, отсутствие или неоднозначность credentials отклоняются. В серверной конфигурации upstream OAuth отсутствует. Ротация клиентского access token не требует перезапуска шлюза.

Тест с временным сохранённым OAuth и тест с `CLAUDE_CODE_OAUTH_TOKEN` прошли на mock в режиме safe-mode. Реальный Keychain и аккаунт не использовались. `--bare` не является проверенным OAuth-сценарием.

Обновление OAuth Claude можно направить через CONNECT на том же адресе шлюза с помощью HTTPS_PROXY. Сервер не обновляет и не хранит OAuth Claude. Проверена попытка refresh штатного клиента через прокси с фиктивным токеном и искусственным отказом upstream; полноценный вход в реальный аккаунт Claude не выполнялся. Настройки ниже.

## HTTP и поддерживаемая схема Claude

Только POST `/claude/v1/messages` и `/claude/v1/messages/count_tokens`, необязательный одиночный `?beta=true`. Content-Type — application/json. Поддерживаемая версия `anthropic-version: 2023-06-01` (используется и по умолчанию). Остальные версии отклоняются. Префикс `/claude` снимается перед отправкой: upstream получает `/v1/messages` или `/v1/messages/count_tokens`. Старые маршруты `/v1/...` без префикса и неизвестные провайдеры возвращают 404. Origin провайдера Claude всегда `https://api.anthropic.com`; пользователь не может выбирать адрес назначения. Редиректы не выполняются и возвращаются как 502 без Location.

Поддерживаемое подмножество описано desy 0.0.29 в `src/providers/claude/schema.ts`:

- Оба маршрута: model, messages; optional system, tools, tool_choice, thinking, context_management.
- Messages дополнительно требует max_tokens; допускает metadata.user_id, stream, temperature, top_p, top_k, stop_sequences, service_tier, cache_control, output_config.
- Блоки: text, image (base64/url), thinking, redacted_thinking, tool_use, tool_result. В tool_result — строка или text/image блоки.
- Инструменты: пользовательские JSON Schema, strict/defer_loading/cache_control. Серверные инструменты и document-блоки пока не поддерживаются.
- Context management: только clear_thinking_20251015. Другие варианты отклоняются до добавления схемы и тестов.

Неизвестные поля во вложенных протокольных объектах и неизвестные типы блоков дают 400 без отправки upstream. Tool input, input_schema и output_config.format.schema являются пользовательскими данными с произвольными ключами; строки, включая metadata.user_id, не проверяются на отсутствие личных данных. Это контроль формата, не фильтр содержимого. Beta-заголовок передаётся; это не обещание поддержки всех beta-функций. Неизвестные входящие заголовки не пересылаются.

metadata сохраняется: прежнее удаление отменено. Всё принятое JSON-тело сохраняется побайтно после распаковки, без повторной сериализации. Разбор выполняется JSON.parse: при дублировании ключа проверяется последнее значение. Отдельного лимита глубины нет. Проверка структуры не заменяет все семантические ограничения сервера Anthropic.

Поддерживаются identity, gzip, deflate (zlib), br. Неизвестная/составная кодировка — 415, повреждённое сжатие или UTF-8/JSON — 400, превышение 16 MiB до/после распаковки — 413. Проверка распакованного лимита выполняется внутри декомпрессора.

Входящие cookies, forwarding-заголовки и заголовки SDK не копируются. Из ответа передаются content-type, request-id, retry-after, anthropic-ratelimit-*; cookies и Content-Length/Content-Encoding не копируются. Ошибки upstream, включая 401/429, получает клиент. Повторов и OAuth refresh на сервере нет.

Deadline 10 минут, включая SSE. Idle timeout 60 секунд. При отключении клиента шлюз отменяет запрос к провайдеру. Клиент должен проверять завершающее событие SSE.

## Журнал API

Шлюз пишет в stdout одну строку JSON при завершении запроса. Для потока запись появляется после его закрытия или отмены. Пробы `/ping` и `/ready` пропускаются. Тела, URL, заголовки, токены и тексты ошибок в журнал не попадают.

```json
{"provider":"chatgpt","route":"responses","status":200,"responseMs":450,"durationMs":32400,"outcome":"complete","streamOutcome":"failed"}
```

В этом примере заголовки были готовы через 450 мс. За 32,4 секунды шлюз передал весь ответ с HTTP 200, но провайдер сообщил об ошибке генерации.

- `responseMs` отсчитывается от начала обработки запроса до готовности заголовков. `durationMs` включает чтение тела ответа до конца или отмены. Эти времена измеряются на шлюзе.
- `outcome` описывает обработку запроса. `complete` означает штатное завершение успешного HTTP-ответа, `error` — ошибочный HTTP-статус или сбой передачи, `cancelled` — отключение клиента, `timeout` — истечение срока запроса, `shutdown` — отказ или отмену при остановке шлюза.
- `streamOutcome` присутствует только у SSE. Для ChatGPT и Antigravity завершающие события `response.completed`, `response.failed` и `response.incomplete` дают `completed`, `failed` и `incomplete`. У Claude `message_stop` даёт `completed`. Событие `error` даёт `failed` у всех провайдеров. Если шлюз не распознал завершающее событие, записывается `unconfirmed`. Одного конца потока или `[DONE]` для подтверждения недостаточно.

## Проверка

```sh
bun test
bun run check
bun run build
bun run audit /absolute/path/to/claude docs/provider-audit.json
```

Автоматические тесты проверяют авторизацию, закрытые схемы, отсутствие OAuth/upstream при отказе, сжатие/лимиты и точность тела, защиту адреса назначения, SSE/отмену, launcher и сигналы. Для ChatGPT отдельно проверяются ID token, callback и завершение браузерного ответа, защищённое хранение, ротация/конкуренция, GET/POST, tool/reasoning цикл и безопасные ошибки. Все credentials в автоматических тестах искусственные.

Восемь сценариев настоящего клиента повторно прошли с префиксом `/claude`: [docs/provider-audit.json](docs/provider-audit.json). Методика и ограничения описаны в [docs/oauth-audit.md](docs/oauth-audit.md). Стенд использует отдельные временные config/tmp/cwd, фиктивные credentials и sandbox с единственным разрешённым localhost-портом. Настоящие credentials, настройки пользователя и диалоги недоступны. Preflight проверяет изоляцию до запуска Claude; временные файлы удаляются. Реальный вход/refresh и весь сетевой трафик обычного клиента этим не проверены.

Прокси сам по себе не блокирует прямую сеть клиента. Развёртывание на VPS и правила macOS ещё не выполнены. Аудиты [docs/audit.md](docs/audit.md) и [docs/client-audit.md](docs/client-audit.md) описывают предыдущую реализацию; актуальные решения — [docs/decisions.md](docs/decisions.md).

## Лицензия

MIT — см. [LICENSE](LICENSE).

Если запуск сообщает об отсутствии GATEWAY_TOKEN, задайте отдельный ключ шлюза через окружение или .env в рабочей папке. CLI сообщает ошибки конфигурации без вывода значений ключей и путей к приватным файлам.

## Модули провайдеров

Общий транспорт в src/proxy отвечает за ключ шлюза, TLS, лимиты, timeout и потоки. Общая обработка тела в src/privacy распаковывает JSON и вызывает переданную провайдером проверку.

src/providers/provider.ts определяет контракт: id, фиксированный origin, gatewayAuth, точные GET/POST-маршруты, проверка запроса/тела, асинхронный prepareRequest и фильтр заголовков ответа. src/providers/claude и src/providers/chatgpt содержат реализации и закрытые desy-схемы. ChatGPT получает callback access token; файлы/refresh остаются в chatgpt-auth. Общий deadline и отмена охватывают подготовку OAuth и inference.

Переход на 0.2.0 требует добавить `/claude` к ANTHROPIC_BASE_URL. Клиентский ключ x-gateway-token и OAuth Bearer остаются прежними.

## Авторизация через VPS: CONNECT-прокси

По умолчанию API и CONNECT используют один HTTPS-listener:

```sh
GATEWAY_PORT=8443 ainep
```

Для внешнего listener задайте GATEWAY_HOST=0.0.0.0, GATEWAY_TOKEN, TLS_CERT_FILE и TLS_KEY_FILE в окружении или .env. На ceph Service публикует его на 443; [деплой из ainep](docs/deployment.md). При необходимости отдельного совместимого CONNECT-listener остаётся `GATEWAY_PORT=8444 ainep connect`.

На Mac задайте перед запуском Claude Code (значения в угловых скобках замените своими):

```sh
export ANTHROPIC_BASE_URL="https://ainep.utftu.com/claude"
export ANTHROPIC_CUSTOM_HEADERS="x-gateway-token: <ключ-шлюза>"
export HTTPS_PROXY="https://ainep:<ключ-шлюза-в-URL-кодировке>@ainep.utftu.com"
export NO_PROXY="ainep.utftu.com,localhost,127.0.0.1"
```

Ключ из `openssl rand -hex 32` не требует URL-кодировки. Имя пользователя CONNECT-прокси строго `ainep`, пароль — GATEWAY_TOKEN. NO_PROXY относится к адресу назначения: запросы к нашему API-шлюзу идут прямо на VPS, а внешние HTTPS-соединения клиента — через CONNECT. Если уже установлены lowercase `https_proxy`, `http_proxy` или `no_proxy`, уберите конфликтующие значения перед запуском: они могут иметь приоритет.

Разрешённые CONNECT-назначения: platform.claude.com:443, claude.ai:443, claude.com:443. Прочие домены, IP, порты и прямой api.anthropic.com запрещены. Обычный HTTP forward proxy не поддерживается. Неподходящие credentials дают 407, запрещённое назначение — 403, отказ upstream — 502. При отказе не предусмотрен прямой fallback внутри ainep.

Прокси не расшифровывает внутренний TLS, не читает URL-путь или OAuth-токены. Это разрешение соединений с хостами, а не проверка только `/v1/oauth/token`. Proxy-Authorization заканчивается на прокси и не передаётся upstream. Не создаётся открытый прокси: обязательны credentials и фиксированный список назначений. HTTPS до самого VPS защищает ключ прокси; plaintext допускается только на loopback для тестов.

Соединение с upstream ограничено 10 секундами, idle-туннель закрывается через 60 секунд; число одновременно отслеживаемых сокетов ограничено. Произвольные назначения, в том числе сетевые обращения некоторых инструментов/MCP, с этим HTTPS_PROXY будут отклоняться. Не расширяйте NO_PROXY на Anthropic для обхода ошибок: сначала проверьте требуемый маршрут.

Настройки применяются к Claude Code, а не автоматически к браузеру входа. Сеть браузера настраивается отдельно. Деплой ceph подготовлен через ramm и запускается владельцем; firewall на Mac не устанавливается. Строгий запрет прямого выхода средствами ОС — отдельный шаг.

Проверка: [docs/connect-audit.md](docs/connect-audit.md). Успешный обмен/ротация реального OAuth и все вспомогательные маршруты первого входа ещё не проверены; некоторые могут требовать отдельного решения маршрутизации без открытия прямого API.
