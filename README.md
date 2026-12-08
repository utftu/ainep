# ainep

Шлюз запросов к AI-провайдерам с отдельными маршрутами и закрытыми схемами. Claude на `/claude` передаёт клиентский OAuth Bearer к фиксированному upstream; его credentials управляет клиент. ChatGPT на `/chatgpt` использует серверный OAuth разрешённой подписки и отдельный ключ доступа к шлюзу. Gemini на `/gemini` использует серверный ключ Gemini Developer API.

## Установка npm-пакета

Для запуска в k3s подготовлен [OCI-образ](docs/docker.md): `dist/ainep-0.3.0-linux-amd64.oci.tar`. Сборка через Docker Buildx с `--output type=oci`. Настройки, OAuth volume и TLS подключаются при запуске пода.

Health как в h11-x: GET/HEAD `/ping` → `200 pong`, `/ready` → `200 []`, при остановке → `503 ["shutdown"]`. Пробы без авторизации и запросов к провайдерам. SIGTERM/SIGINT дают активным запросам до 25 секунд, затем отменяют оставшиеся и ждут cleanup; настройка `SHUTDOWN_GRACE_MS`. Подробности — [контракт контейнера](docs/docker.md).

API принимает до 16 одновременных запросов суммарно для Claude, ChatGPT и Gemini, включая открытые SSE. При перегрузке — HTTP 429 и `Retry-After: 1`, без очереди. `GATEWAY_MAX_IN_FLIGHT` меняет лимит; `GATEWAY_REQUEST_TIMEOUT_MS` задаёт полный deadline от чтения тела до конца ответа (по умолчанию 600000 мс). Health-пробы не занимают слоты.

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

Подробные схемы и коды ошибок: [docs/chatgpt-contract.md](docs/chatgpt-contract.md). Хранение, refresh и перенос на VPS: [docs/chatgpt-auth.md](docs/chatgpt-auth.md).

## Gemini API

Шлюз принимает `POST /gemini/v1/models/{model}:generateContent` и `POST /gemini/v1/models/{model}:streamGenerateContent?alt=sse`. Для beta-функций доступны те же методы под `/gemini/v1beta`. Шлюз проверяет поля по выбранной версии и передаёт запрос в ту же версию Google API. Клиент передаёт ключ ainep в `x-goog-api-key` или `Authorization: Bearer`. Сервер подставляет собственный `GEMINI_API_KEY` и обращается к `generativelanguage.googleapis.com`. Доступные модели и расход квоты определяет проект Google, которому принадлежит ключ. [Методы Gemini API](https://ai.google.dev/api/generate-content) · [Ключи Gemini API](https://ai.google.dev/gemini-api/docs/api-key)

Для потокового запроса задайте `GEMINI_MODEL` равным ID модели, доступной в вашем проекте, и выполните:

```sh
curl -sS -N --fail-with-body \
  "https://ainep.utftu.com/gemini/v1/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse" \
  -H "x-goog-api-key: $GATEWAY_TOKEN" -H 'Content-Type: application/json' \
  -d '{"contents":[{"role":"user","parts":[{"text":"Ответь одним словом: pong"}]}]}'
```

Для одного JSON-ответа используйте суффикс `:generateContent`. Потоковый метод без `alt=sse` передаёт JSON-представление Google. Закрытая схема проверяет поля `GenerateContentRequest`, включая мультимодальные части, инструменты, параметры генерации и настройки безопасности. Исходные байты запроса после распаковки, JSON-ответы, SSE и тела ошибок Google проходят через шлюз. Дополнительные методы Gemini и ключи в URL не поддерживаются. При отсутствии серверного ключа маршрут отвечает `503 UNAVAILABLE`. Настройка k3s описана в [инструкции по деплою](docs/deployment.md).

## Экспериментальный OAuth Antigravity

Добавлен экспериментальный модуль авторизации личной подписки Google:

```sh
bun src/proxy/main.ts login gemini
bun src/proxy/main.ts status gemini
bun src/proxy/main.ts logout gemini
```

Для входа и обновления токенов задайте `GEMINI_OAUTH_CLIENT_ID` и `GEMINI_OAUTH_CLIENT_SECRET` своей регистрации Google OAuth в окружении процесса. Для `status` и `logout` эти параметры не нужны.

В сборке: `bun dist/ainep.js login gemini`. Хранилище — `~/apps/ainep/gemini` или подкаталог `gemini` в AINEP_AUTH_DIR; credentials ChatGPT не меняются. Callback — loopback `localhost:51121/oauth-callback`. Logout локальный, без отзыва общего Google grant. Ключ шлюза этим командам не нужен.

Реальный вход и доступ подписки пока не проверены; `status` показывает только сохранённую OAuth-сессию. Маршруты Gemini API используют отдельный ключ Google. Контракт, refresh и ограничения — [docs/gemini-auth.md](docs/gemini-auth.md).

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

Deadline 10 минут, включая SSE; idleTimeout 60 секунд. При отключении клиента upstream отменяется. После начала SSE ошибку передают обрывом потока, поэтому клиент должен проверять завершающее событие. Журнал содержит только provider/route/status/durationMs до начала ответа; тела и credentials в журнал не попадают.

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
