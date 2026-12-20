# Контракт провайдера ChatGPT — согласован 2026-11-22

Статус: реализован. Пользователь 2026-11-21 включил в первую версию изображения, инструменты, reasoning items и дополнительные настройки; реализация расширенного контракта поручена 2026-11-22. Каталог авторизации по умолчанию — `~/apps/ainep`.

## Объём первой версии

Один модуль `src/providers/chatgpt/`: список моделей, мультимодальные диалоги, function/custom tools, web search, reasoning items и настройки Responses API, доступные в режиме подписки. Авторизация, лимиты и потоковый транспорт остаются в своих слоях. Изменения общего контракта Provider и подключение в CLI входят в эту же итерацию как необходимые точки интеграции.

Контракт охватывает перечисленные ниже типы и поля; неизвестные варианты требуют расширения закрытых схем. Поддержка формата означает возможность передать запрос, а не подтверждение доступности функции у любой модели или аккаунта. Это не обещание совместимости со всеми режимами OpenAI SDK или Codex.

## HTTP

| Метод и внешний путь | Фиксированное назначение |
| --- | --- |
| GET `/chatgpt/v1/usage` | GET `http://127.0.0.1:8446/usage` внутри pod |
| GET `/chatgpt/v1/models` | GET `https://api.openai.com/v1/models` |
| POST `/chatgpt/v1/responses` | POST `https://api.openai.com/v1/responses` |

Произвольные query-параметры запрещены. GET не принимает тело. POST требует Content-Type application/json и проходит существующую распаковку/UTF-8/JSON/проверку схемы. Неизвестные пути/методы отклоняются. Дополнительных публичных OAuth-маршрутов нет; login/logout остаются CLI-командами владельца.

Для клиентов base URL — `https://<gateway>/chatgpt/v1`.

## Ключ шлюза и OAuth

Клиент отправляет только `Authorization: Bearer <GATEWAY_TOKEN>`. Это отдельный ключ ainep, он не является access token OpenAI. Несколько Authorization, x-api-key или одновременно переданный x-gateway-token отклоняются. Сравнение ключа — как в общем proxy, по хешу с timingSafeEqual.

На маршрутах models и responses после проверки ключа, маршрута и тела провайдер запрашивает актуальный access token у chatgpt-auth. Upstream получает новый `Authorization: Bearer <OpenAI access token>`. Входящий заголовок Authorization не копируется. Ключ шлюза не уходит в OpenAI, токены OpenAI не возвращаются клиенту.

Глобальный GATEWAY_TOKEN общий для ainep. Claude сохраняет свою существующую схему x-gateway-token плюс клиентский OAuth; ChatGPT использует Bearer ключа шлюза. Схема выбирается по точному маршруту, HTTP-запрос не может выбрать хранилище или аккаунт.

## Остаток лимитов Codex

`GET /chatgpt/v1/usage` запрашивает `account/rateLimits/read` у Codex. Пример ответа HTTP 200 для подписки с одним недельным окном приведён ниже.

```json
{
  "checked_at": 1797480000,
  "groups": {
    "codex": {
      "name": "Codex",
      "weekly": {
        "used_percent": 55,
        "remaining_percent": 45,
        "resets_at": 1797896466
      }
    }
  }
}
```

Контракт изменился. Вместо `checkedAt` используйте `checked_at`, вместо `primary` и `secondary` выбирайте `groups.codex.five_hours` или `groups.codex.weekly`. Ключ определяется по длительности окна (300 или 10 080 минут), независимо от порядка в ответе Codex. Неизвестная длительность и дублирование окна дают 502. Если окно отсутствует, его ключ пропускается. Время в `checked_at` и `resets_at` указано в секундах Unix. При неизвестной дате сброса `resets_at` равно `null`. Источник — отдельная сессия Codex. Процент остатка не подтверждает доступ к конкретной модели, дату оплаты или остаток денежных кредитов.

Работник принимает только фиксированный запрос, без ключей клиента и сессии генерации. Он запускает официальный CLI через stdio при отсутствии свежего результата. Одновременные чтения используют один процесс, при уходе последнего клиента процесс останавливается. Успешный ответ хранится в памяти до пяти минут, максимум до ближайшего сброса. Изменение файла входа инвалидирует кэш. Внешний ответ содержит `Cache-Control: no-store`. Фонового опроса и принудительного обновления через query нет.

Без входа возвращается 503 `codex_auth_required`. При ошибке протокола, отсутствии обоих окон или превышении 20 секунд работник возвращает 502 `codex_usage_unavailable`. При недоступном работнике шлюз возвращает 502 `upstream_error`. Ошибки не кэшируются. Подготовка и ограничения авторизации описаны в [руководстве по деплою](deployment.md#лимиты-codex).

## Закрытая схема POST

Обязательны:

- `model`: непустая строка до 256 символов, slug из каталога моделей. Доступность выбранной модели проверяет OpenAI; gateway не хранит копию каталога.
- `input`: непустой массив сообщений и известных протокольных items, описанных ниже. Верхнеуровневая строка вместо массива не принимается.
- `stream: true`.
- `store: false`.

Дополнительные поля верхнего уровня:

| Поле | Поддерживаемое значение |
| --- | --- |
| instructions | Строка, включая пустую |
| tools | Массив namespace, web_search и clock; function/custom вне namespace передаются через additional_tools |
| tool_choice | none / auto / required, выбор function/custom по name либо allowed_tools с mode auto/required и закрытыми ссылками на известные инструменты |
| parallel_tool_calls | boolean |
| reasoning | Закрытый объект effort, summary, context, mode, experimental.persistent |
| multi_agent | enabled и необязательное положительное целое max_concurrent_subagents |
| text | Закрытый объект verbosity и format |
| include | Массив известных значений: reasoning.encrypted_content, message.input_image.image_url, web_search_call.action.sources |
| stream_options | Закрытый объект с необязательным include_obfuscation: boolean |
| prompt_cache_key | Непустая строка; сохраняется без подмены |

Отсутствие optional-поля не приравнивается к null. Null допускается только в явно nullable полях нативного формата, в частности при повторной передаче output items; обязательные model/input/stream/store не допускают null. Неизвестные протокольные ключи отклоняются на любой глубине. Тексты, содержимое JSON Schema, аргументы/результаты инструментов и непрозрачные строки — пользовательские данные; их внутренние ключи и содержимое не фильтруются как протокол.

### Сообщения, изображения и файлы

- Простое сообщение: role user/assistant/developer, content — строка либо массив известных content-блоков; необязательный type: message. Для assistant принимается phase commentary/final_answer/null и сохраняется при повторной передаче. Role system запрещён: для инструкций используются instructions/developer.
- Input message с content-массивом может также содержать status in_progress/completed/incomplete по нативному формату.
- `input_text`: type и text. Пустой text допустим.
- `input_image`: type, один источник image_url или file_id; detail необязателен, допустимы auto/low/high/original. image_url — HTTPS URL либо data URI с base64 PNG/JPEG/WebP/GIF. Для file_id доступность ресурса определяет OpenAI.
- `input_file`: type, один источник file_data/file_url/file_id; необязательны filename и detail auto/low/high. file_url — HTTPS URL; file_data — inline-представление файла согласно API. Отдельный Files upload endpoint не предоставляется.
- Полный assistant output message: type message, id, role assistant, status и content с output_text/refusal; необязательный phase сохраняется. Для output_text принимаются text, нативные annotations и logprobs. Annotation-объекты закрыты по известным вариантам url_citation/file_citation/container_file_citation/file_path; logprobs — по полям token/bytes/logprob/top_logprobs. Refusal содержит type/refusal.

Gateway не загружает image/file URL, не открывает локальные файлы и не перекодирует изображения. Адреса являются содержимым запроса, не адресом upstream gateway. Проверяется протокольное представление, семантику файла проверяет OpenAI. Весь JSON с inline base64 должен укладываться в общий лимит 16 MiB.

### Function/custom tools и их результаты

Верхнеуровневый tools допускает:

- `namespace`: type, name, description и непустой tools, содержащий function/custom. Вложенные namespace не принимаются.
- `function` внутри namespace: type, name; parameters и output_schema — объекты JSON Schema, description и strict — по нативному формату. Optional/nullable значения сохраняются согласно API. Ключи внутри JSON Schema произвольные.
- `custom` внутри namespace: type, name, необязательные description и format. Format — `{type: "text"}` либо `{type: "grammar", syntax: "lark" | "regex", definition: string}`. Gateway не исполняет grammar.
- У function/custom принимается async: boolean; allowed_callers ограничен direct. Defer_loading допускается только false либо отсутствует: tool_search в этом режиме недоступен.
- `clock` принимает только поле type.
- `web_search` / `web_search_2025_08_26`: необязательные external_web_access, filters.allowed_domains, search_context_size low/medium/high и user_location с известными type/city/country/region/timezone. Применимость поиска определяется моделью и политикой аккаунта.

`additional_tools` в input содержит type, role developer, tools и необязательный id. В tools разрешены function/custom напрямую либо namespace с теми же закрытыми схемами. Это штатный альтернативный способ передать function/custom в режиме подписки; gateway не переносит определения между полями и не переименовывает инструменты.

Tool choice сохраняет нативный формат: строка none/auto/required; `{type: "function", name}` / `{type: "custom", name}`; либо `{type: "allowed_tools", mode, tools}` с закрытыми ссылками function/custom по name или web_search по type. Значения имён передаются без переписывания, их разрешение выполняет OpenAI. Ссылки на неподдерживаемые hosted tools запрещены.

В input также принимаются:

| type | Поля |
| --- | --- |
| function_call | arguments (строка JSON), call_id, name; optional id, namespace, status, async, caller |
| function_call_output | call_id, output — строка либо массив input_text/input_image/input_file; optional id, name, namespace, status, caller |
| custom_tool_call | call_id, input (строка), name; optional id, namespace, async, caller |
| custom_tool_call_output | call_id, output — строка либо массив input_text/input_image/input_file; optional id, caller |

Caller допускает только закрытый объект `{type: "direct"}`; programmatic caller не принимается. Status — только in_progress/completed/incomplete, где поле предусмотрено нативным типом. Nullable optional-поля tool output сохраняются по нативной схеме. Аргументы остаются строкой; gateway не разбирает их для переписывания или исполнения.

Инструменты выполняет клиент. Он принимает завершённый tool call из SSE, выполняет свою функцию, добавляет tool output с тем же call_id и делает следующий POST с историей. Gateway ничего не запускает на сервере и не реализует agent loop.

Для повторной передачи результатов web search принимается `web_search_call`: type, id, status и optional action. Action закрыт по вариантам search (query/queries/sources с type url и url), open_page (url), find_in_page (pattern/url). Status допускает in_progress/searching/completed/failed/incomplete. URL и цитаты сохраняются, не запрашиваются самим gateway.

### Reasoning и дополнительные настройки

`reasoning`:

- Для `effort` в Responses API предусмотрены `none`, `minimal`, `low`, `medium`, `high`, `xhigh` и `max`. Доступность зависит от модели.
- summary: auto/concise/detailed.
- context: auto/current_turn/all_turns.
- mode: standard/pro.

Все поля необязательны; поддерживаемые значения и доступность pro проверяет выбранная модель/OpenAI. Gateway не устанавливает собственный effort/mode и не переключает тариф при отказе.

Для multi-agent клиент передаёт `multi_agent: {enabled: true, max_concurrent_subagents: 5}` и заголовок `OpenAI-Beta: responses_multi_agent=v1`. Для persistent клиент передаёт `reasoning.experimental.persistent.deadline: "24h"`, опускает effort и включает hosted tool `clock`. Шлюз проверяет структуру и пересылает принятые байты. Поддержка модели и подписки определяется OpenAI. Как значения effort строки `ultra` и `persistent` отклоняются при валидации.

`reasoning` item в input: обязательные type, id, summary (массив `{type: "summary_text", text}`, может быть пустым); необязательные encrypted_content (строка/null), content (массив `{type: "reasoning_text", text}`) и status in_progress/completed/incomplete. Gateway не расшифровывает и не меняет encrypted_content.

Клиент сохраняет законченный reasoning item из response.output_item.done либо response.completed и возвращает его вместе с tool calls/outputs и сообщениями. Начальный item из output_item.added может быть неполным и не подходит для такого переноса. Поле include: ["reasoning.encrypted_content"] принимается для совместимости; в актуальном stateless-протоколе завершённое encrypted_content возвращается по умолчанию.

`text`:

- verbosity: low/medium/high.
- format: `{type: "text"}`, `{type: "json_object"}` либо `{type: "json_schema", name, schema, description?, strict?}`.
- schema — пользовательский объект JSON Schema с произвольными ключами; description/strict следуют нативной optional/nullable схеме. Семантическую поддержку схемы обеспечивает OpenAI.

Настройки публичного API не считаются автоматически доступными по подписке. Запрещены temperature, top_p, top_logprobs, max_output_tokens, max_tool_calls, metadata, background, conversation, previous_response_id, moderation, prompt, prompt_cache_retention, safety_identifier, truncation и user. Service-tier overrides также не включены в контракт. Неизвестные дополнительные настройки дают 400, а не молча удаляются.

Не принимаются image_generation, file_search, Code Interpreter, native computer use, hosted MCP/connectors, tool_search и programmatic_tool_calling. Audio/video input и отдельные endpoints Files/Audio/Images не предоставляются. Изображение как вход поддерживается; генерация изображения hosted tool этим режимом подписки не поддерживается.

Пример с обозначением модели, которое клиент заменяет на slug из GET models:

```json
{
  "model": "MODEL_SLUG",
  "instructions": "Отвечай по-русски.",
  "input": [
    {
      "role": "user",
      "content": [
        { "type": "input_text", "text": "Опиши изображение и сохрани описание инструментом." },
        { "type": "input_image", "image_url": "https://example.com/image.png", "detail": "auto" }
      ]
    }
  ],
  "tools": [
    {
      "type": "namespace",
      "name": "local",
      "description": "Client tools",
      "tools": [
        {
          "type": "function",
          "name": "save_description",
          "parameters": {
            "type": "object",
            "properties": { "description": { "type": "string" } },
            "required": ["description"],
            "additionalProperties": false
          },
          "strict": true
        }
      ]
    }
  ],
  "tool_choice": "auto",
  "parallel_tool_calls": true,
  "reasoning": { "effort": "medium", "summary": "auto" },
  "text": { "verbosity": "medium" },
  "stream": true,
  "store": false
}
```

Клиент передаёт историю каждый раз. Серверных диалогов и ссылок previous_response_id нет. Принятые декодированные байты передаются upstream без изменения или сериализации; значения stream/store не дописываются автоматически. Отсутствие обязательного поля даёт 400.

## Ответы

GET models возвращает JSON OpenAI без преобразования и кэша. Каталог в этом OAuth-режиме содержит массив models; gateway не превращает его в стандартный SDK-список data.

Успешный POST передаёт исходный SSE-поток Responses API. Gateway не собирает ответ в строку, не подменяет события и не превращает его в Chat Completions. Явно заданный другой content-type отклоняется как 502. Фактический OpenAI plan endpoint может не возвращать Content-Type: тогда gateway проверяет SSE framing по ограниченному префиксу (event response.*/error и data с JSON либо data-only JSON), выставляет text/event-stream и воспроизводит каждый прочитанный байт. JSON/произвольный текст без SSE framing дают 502; общий deadline действует и при распознавании префикса.

Клиент считает генерацию успешной только после response.completed; response.failed, response.incomplete и преждевременное завершение потока означают отдельные исходы. После начала потока gateway может только прервать передачу при сетевой ошибке или deadline.

Upstream HTTP-ошибки передаются с исходными статусом и телом, в том числе 401/403/429. Шлюз формирует content-type для POST, accept, accept-encoding: identity и серверный authorization. Для POST разрешён заголовок OpenAI-Beta с единственным значением responses_multi_agent=v1. В ответе разрешены content-type, x-request-id, retry-after, x-ratelimit-*; для каждого из окон x-codex-primary и x-codex-secondary также передаются used-percent, window-minutes и reset-at, если они пришли от OpenAI. Gateway добавляет cache-control: no-store. Cookies, forwarding, credentials, content-length/content-encoding не копируются.

## Ошибки ainep

До обращения к OpenAI gateway возвращает JSON с безопасными фиксированными сообщениями:

```json
{
  "type": "error",
  "error": {
    "type": "gateway_error",
    "code": "chatgpt_auth_required",
    "message": "ChatGPT authorization is required."
  }
}
```

| Ситуация | Статус | code |
| --- | --- | --- |
| Ключ шлюза отсутствует, неверен или неоднозначен | 401 | gateway_unauthorized |
| Все API-слоты заняты; Retry-After: 1 | 429 | gateway_busy |
| Query, JSON или схема не поддерживаются | 400 | unsupported_request |
| Тело превышает лимит | 413 | body_too_large |
| Content-Type/Content-Encoding не поддерживаются | 415 | unsupported_content |
| Нет сессии либо refresh подтвердил её окончание | 503 | chatgpt_auth_required |
| Нет разрешения использовать план | 503 | chatgpt_plan_disabled |
| Хранилище заблокировано другой операцией | 503 | chatgpt_auth_busy |
| Auth upstream временно недоступен | 503 | chatgpt_auth_unavailable |
| Повреждено/недоступно защищённое хранилище | 503 | chatgpt_auth_storage_error |
| Сетевой/протокольный сбой inference | 502 | upstream_error |
| Истёк общий deadline | 504 | upstream_timeout |
| Сервер останавливается и не принимает новую работу | 503 | gateway_shutdown |

401 шлюза относится к ключу клиента. 503 авторизации ChatGPT требует действия владельца сервера либо повторной попытки позднее. Upstream-ошибки OpenAI сохраняют собственный формат; значения их тел и заголовков не логируются. Действующий отдельный исход отмены клиентом сохраняется в общем proxy.

Нельзя разбирать тексты исключений для выбора статуса: auth-модуль должен предоставлять стабильную классификацию ошибок. Автоматического повторения inference, ротации после upstream 401 и переключения на API-ключ нет.

## Внутренние границы

- `ProviderRoute` получает явный method GET/POST. checkBody применяется только к POST; GET не передаётся в sanitizeBody.
- `Provider` объявляет схему gatewayAuth: x-gateway-token для Claude, bearer для ChatGPT. Проверка ключа остаётся обязанностью proxy.
- Вместо синхронного buildHeaders вводится prepareRequest(req, signal), возвращающий Promise<Headers | ProviderError>. ProviderError содержит status, безопасное message и необязательный code. При ошибке inference-fetch не выполняется.
- Синхронный validateRequest сохраняет проверку формата заголовков/query провайдера. Формат ответа и фильтр заголовков ответа остаются в провайдере.
- `createChatGptProvider({getAccessToken})` получает callback получения токена; провайдер не читает окружение или файлы самостоятельно. Callback принимает AbortSignal. CLI передаёт каталог хранилища chatgpt-auth явно; тесты передают искусственную реализацию.
- chatgpt-auth добавляет стабильные категории ожидаемых ошибок и поддержку отмены сетевых запросов общим сигналом. Обновление токенов и межпроцессная блокировка остаются в этом модуле.
- Proxy отвечает за gateway key, method/path, TLS, body limit, общий deadline, отмену, redirects и потоки. Deadline/Request.signal охватывают подготовку OAuth и inference, а не только последний fetch.
- CLI использует тот же AINEP_AUTH_DIR/default `~/apps/ainep` для auth-команд и провайдера. При отсутствии ChatGPT login сервер может обслуживать Claude; запрос ChatGPT получает 503.

Файлы реализации: `src/providers/chatgpt/chatgpt.ts`, `schema.ts`, `chatgpt.test.ts`, `schema.test.ts`; интеграция — provider.ts, proxy, chatgpt-auth и CLI. Новые зависимости не добавлены. Программный startProxy принимает chatGptAuthDirectory и callback chatGptAccessToken для изолированных тестов; HTTP-клиент их менять не может. Upstream override по id chatgpt ограничен существующими правилами origin/TLS.

## Сохраняемые ограничения

16 MiB до/после распаковки, общий deadline 10 минут от начала чтения тела до конца ответа и idle timeout 60 секунд. GATEWAY_REQUEST_TIMEOUT_MS меняет deadline. GATEWAY_MAX_IN_FLIGHT задаёт общий лимит активных API-запросов Claude/ChatGPT (default 16), включая SSE; пробы не учитываются, очереди нет. Проверка TLS включена. Origin фиксирован, клиент не управляет URL назначения. Неподдерживаемое тело не отправляется upstream; OAuth для него не запрашивается. Хранилище не содержит диалоги; [журнал API](../README.md#журнал-api) содержит provider/route/status/responseMs/durationMs/outcome и для SSE дополнительно streamOutcome. CONNECT allowlist Claude не расширяется.

Проверки реализации: локальный mock, искусственные credentials и временное хранилище; оба HTTP-метода, авторизация, отсутствие OAuth/inference при отказе, точные байты, SSE/отмена, ошибки и refresh, регрессии Claude. Отдельно: image/file sources и лимиты base64; полный function/custom цикл с namespaces/additional_tools; возврат reasoning.encrypted_content и assistant.phase без изменений; web-search items/citations; JSON Schema с произвольными ключами; отказы для неизвестных вложенных полей и функций, запрещённых режимом подписки. Реальный аккаунт не используется в автоматических тестах.

## Источники

OpenAI Docs проверены 2026-11-21: [модели и inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [ограничения использования плана](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create), [function/custom tools](https://developers.openai.com/api/docs/guides/function-calling), [reasoning и перенос состояния](https://developers.openai.com/api/docs/guides/reasoning), [изображения](https://developers.openai.com/api/docs/guides/images-vision), [структурированные ответы](https://developers.openai.com/api/docs/guides/structured-outputs), [web search](https://developers.openai.com/api/docs/guides/tools-web-search). Подмножество выше — предложение для ainep; поддержка функции публичным API сама по себе не означает доступность этой функции по подписке.
