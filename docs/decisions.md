# Действующие решения

## Объём — согласован 2026-11-02

Пользователь поручил первые три шага: проверить штатный OAuth на фиктивных credentials, переделать авторизацию шлюза и ввести строгую проверку формата. Эти шаги выполнены последовательно. Клиентский launcher отдельно согласован 2026-11-03. Развёртывание VPS и сетевые правила Mac в объём не входят. Рабочая архитектура Claude: нативный клиент на Mac, шлюз на VPS, браузерные чаты напрямую. Серверная авторизация ChatGPT отдельно согласована 2026-11-20.

Модули: proxy — общий транспорт и авторизация шлюза; privacy — общая распаковка/JSON с callback проверки тела; providers — отдельные правила upstream, маршрутов, credentials, заголовков и схем; audit — изолированная проверка настоящего клиента. Стек Bun 1.3+, TypeScript strict, h11 1.0.21, desy 0.0.29. Использование desy для валидации отдельно поручено пользователем 2026-11-02.

## Proxy

- Вход Claude: отдельный `x-gateway-token` и клиентский `Authorization: Bearer`. ChatGPT принимает `Authorization: Bearer` с ключом шлюза; серверный OAuth подставляется отдельно. `x-api-key`, отсутствие/неверные/неоднозначные credentials отклоняются. Сравнение gateway token по SHA-256 через timingSafeEqual. Провайдер Claude проверяет access token на формат, но не на действительность: это делает upstream.
- Для Claude серверного OAuth access token в конфигурации нет. Upstream получает токен текущего запроса без подмены и кэширования; `x-gateway-token` не пересылается. Запись токенов Claude в файлы, логи или чтение Keychain не выполняются. Gateway token должен отличаться от access token. ChatGPT использует отдельное защищённое серверное хранилище через async prepareRequest.
- Origins фиксированы по провайдеру: https://api.anthropic.com и https://api.openai.com. Программный startProxy допускает upstreamOrigins по id провайдера для тестов; HTTP допустим только на loopback. Входящий Host/абсолютный request-target не меняет upstream. Redirect запрещён.
- Claude: только POST /claude/v1/messages и /claude/v1/messages/count_tokens с необязательным одиночным beta=true. ChatGPT: GET /chatgpt/v1/models и POST /chatgpt/v1/responses без query. API version только 2023-06-01, при отсутствии заголовка ставится она. OAuth endpoints и телеметрия не поддерживаются.
- Заголовки upstream: content-type, accept, accept-encoding, anthropic-version, anthropic-beta, authorization. Неизвестные заголовки и cookies не пересылаются. В ответе разрешены content-type, request-id, retry-after, anthropic-ratelimit-*.
- Bind по умолчанию 127.0.0.1:8443. Внешний listener требует TLS cert/key. Отключение TLS verification запрещает запуск.
- Лимит тела 16 MiB, deadline 10 минут вместе с SSE, idleTimeout 60 секунд. Отключение клиента отменяет upstream. После начала SSE ошибка прерывает поток.
- Сохраняется прямое чтение Request: h11 createSizeLimitModule теряет AbortSignal. Поток ответа использует явный cancel для Bun.
- Bun.serve запускается с development: false: ожидаемый обрыв SSE не печатает отладочный стек. Отмена upstream и завершение SSE по deadline сохраняются. Bun 1.3.0 может представить ошибку серверного потока клиенту как завершение HTTP без ошибки чтения в обоих режимах; тест допускает оба исхода.
- Логи содержат только provider/route/status/durationMs до начала ответа. Ошибки не включают тело, URL или секреты. CLI различает отсутствие/неверный GATEWAY_TOKEN, конфигурацию TLS и занятый порт; безопасные ошибки конфигурации помечены ProxyConfigurationError. Добавлены три проверки CLI, всего 34 теста.

## Privacy и схемы

- `sanitizeBody({ body, checkBody, encoding, maxBodyBytes })` возвращает Buffer либо фиксированную ошибку 400/413/415. checkBody предоставляется маршрутом провайдера. Схемы Claude находятся в src/providers/claude/schema.ts.
- Identity/gzip/deflate(zlib)/br; составные и неизвестные кодировки отклоняются. Распакованный размер ограничивается внутри декомпрессора. Проверяются UTF-8 и JSON через штатный JSON.parse.
- Схемы реализованы на desy 0.0.29 (версия закреплена). Объекты закрыты по умолчанию; адаптер createObject исключает массивы и создаёт shape без прототипа. Optionality добавляется через отдельную обёртку, чтобы не мутировать общие схемы; пустые строки разрешены без допуска null/undefined. По согласованию с пользователем самописный checkJsonStructure удалён. Дубликаты обрабатываются по правилам JSON.parse (последнее значение), отдельного ограничения глубины нет.
- Закрытые схемы протокольных объектов: обязательные поля, типы, перечисления, диапазоны известных числовых параметров. У count_tokens отдельный набор полей. Новые поля/типы не пересылаются до расширения схемы и тестов.
- Поддерживается ограниченное подмножество: text/image/thinking/redacted_thinking/tool_use/tool_result, custom tools, thinking, output_config и clear_thinking_20251015. Полный список в README и schema.ts. Document, server tools и неизвестные beta-блоки пока отклоняются.
- Tool input, JSON Schema инструментов/вывода и текст — пользовательские данные с произвольными ключами. metadata разрешает только user_id как непрозрачную строку. Проверка формата не является фильтром содержимого или анонимизацией.
- Metadata и идентификаторы сохраняются, подмены нет. Прежнее удаление metadata отменено при переходе к клиентскому OAuth. Принятые декодированные байты возвращаются без сериализации: подписи, форматирование и точные числовые литералы не меняются.
- При ошибке никакого upstream-вызова и возврата к непроверенному исходному телу нет.

## Audit

- macOS sandbox-exec, отдельные временные config/tmp/cwd, искусственный fixture. Не наследует credentials, не подменяет HOME. Реальные пользовательские каталоги, Keychain и известные Keychain Mach-сервисы запрещены; разрешён один mock localhost-порт.
- Preflight проверяет разрешённый/запрещённый локальные порты и запрет чтения синтетического внешнего файла. При неудаче Claude не запускается.
- Восемь сценариев: OAuth из временного файла, OAuth из env, API-key сообщение/Read/resume, safe-mode, Read/resume через proxy. OAuth использует safe-mode: bare OAuth-сценарий не подтвердился. Settings/MCP пустые, телеметрия отключена, инструмент только Read для fixture.
- В proxy-сценариях проверены точное совпадение upstream Bearer с фиктивным access token, сохранение metadata и отсутствие ключа шлюза на upstream. Проверяются SSE, tool_result и сохранение контекста resume.
- В отчёте только структура/длины и булевы результаты сравнения, не credentials/идентификаторы/диалоги. Временные credentials-файлы удаляются после сценария; вся папка удаляется в finally.
- 2026-11-02: восемь сценариев 2.1.281 прошли; docs/oauth-audit.json и docs/oauth-audit.md. После рефакторинга провайдеров прошли 34 автоматических теста, check/build и восемь сценариев настоящего клиента с префиксом /claude. Новый отчёт — docs/provider-audit.json.

## Провайдеры — согласовано 2026-11-02

- Claude — первая реализация общего Provider в src/providers/provider.ts. Контракт содержит id, origin, точные пары внешних/upstream-маршрутов и функции проверки запроса/тела, формирования заголовков запроса/ответа.
- Общий proxy проверяет ключ ainep по gatewayAuth провайдера; клиентский OAuth проверяет Claude, серверный OAuth ChatGPT получает через callback. Query beta и anthropic-version тоже относятся к Claude. Privacy не импортирует ни одного провайдера.
- Внешние пути /claude/v1/messages* преобразуются в /v1/messages* по явным маршрутам, без произвольного URL или catch-all. Старые пути без /claude больше не работают; неизвестный префикс/маршрут даёт 404.
- Версия поднята до 0.2.0 из-за изменения адресов API. Для клиента ANTHROPIC_BASE_URL должен заканчиваться на /claude.

## Npm-пакет — согласован 2026-11-02

- Подготовка npm-дистрибутива ainep@0.3.0: исполняемая команда ainep, справка и версия, запуск без аргументов. Требуется Bun >=1.3.0; Node.js runtime не поддерживается.
- В bin указан dist/ainep.js с shebang /usr/bin/env bun. files разрешает только dist/ainep.js; npm добавляет package.json/README/license. Пакет — CLI, публичный программный API и декларации внутренних модулей не публикуются.
- Зависимости h11/desy остаются external, устанавливаются пакетным менеджером. prepack выполняет check/test/build, версия CLI берётся из package.json при сборке.
- Версия 0.3.0 подготовлена локально; публикация этой версии не выполнялась.
- Пользователь выбрал MIT; package.json и LICENSE содержат соответствующую лицензию.

## CONNECT — согласован 2026-11-02

- Отдельная команда ainep connect, listener default 127.0.0.1:8444. Переиспользуются GATEWAY_HOST/PORT/TOKEN и TLS_CERT_FILE/TLS_KEY_FILE; новый порт задаётся отдельно для процесса, если .env уже содержит GATEWAY_PORT.
- node:http/node:https CONNECT и node:net для туннеля. Никакого патча клиента, MITM или чтения настоящего Keychain. Внешний listener требует TLS; plaintext только loopback.
- Proxy-Authorization Basic: пользователь ainep, пароль GATEWAY_TOKEN. Сравнение хеша через timingSafeEqual, дубликаты заголовка отклоняются. Токены и заголовки не логируются.
- Фиксированный список platform.claude.com:443, claude.ai:443, claude.com:443. api.anthropic.com не разрешён, чтобы не открывать обход проверки сообщений через CONNECT. Проверка на уровне хоста; путь внутри TLS недоступен.
- 407 без авторизации, 403 для запрещённых назначений, 405 для обычного HTTP, 502 при недоступности upstream. Idle 60 секунд, установка upstream-соединения 10 секунд; ограничение отслеживаемых сокетов 128.
- Клиент использует HTTPS_PROXY к CONNECT и NO_PROXY только для собственного API-шлюза/localhost. API base URL остаётся с /claude. Настройки браузера и firewall не менялись.
- Проверено: обмен байтами после CONNECT; внешнее HTTPS-соединение к прокси с внутренним TLS до локального mock и проверкой сертификатов; отсутствие Proxy-Authorization на upstream. Восемь прежних клиентских сценариев и новая попытка refresh через CONNECT прошли на fixture. Refresh intentionally получает 502: доказывается путь соединения, не ротация.
- Версия 0.3.0, без npm-публикации и без упаковки tgz.

## Launcher — согласован 2026-11-03

- Отдельный модуль src/run/run.ts, команда `ainep run claude [args...]`. Запускает установленный claude из PATH без shell; сохраняет cwd, stdin/stdout/stderr и код завершения. SIGINT/SIGTERM/SIGHUP передаются дочернему процессу, завершение сигналом возвращает 128 + номер сигнала.
- GATEWAY_URL и CONNECT_PROXY_URL обязательны: origin без credentials, пути, query или fragment. HTTPS обязателен вне loopback. GATEWAY_TOKEN — общий ключ API и CONNECT с прежними ограничениями. `/claude`, заголовок шлюза и Basic credentials CONNECT формируются автоматически, пароль URL-кодируется.
- Только в копии окружения заменяются ANTHROPIC_BASE_URL, ANTHROPIC_CUSTOM_HEADERS, обе формы HTTP_PROXY/HTTPS_PROXY/ALL_PROXY и NO_PROXY. NO_PROXY содержит только hostname API-шлюза и localhost/loopback. Старые custom headers не объединяются. Входные GATEWAY_URL/CONNECT_PROXY_URL/GATEWAY_TOKEN из копии удаляются; ключ остаётся в заголовке и proxy URL, необходимых клиенту.
- Остальное окружение, включая OAuth клиента, наследуется. Launcher не читает Keychain, не извлекает credentials и не меняет настройки shell, браузера или firewall. TLS verification отключать нельзя. API и CONNECT серверы запускаются отдельно. Hijack/release не входят в этот модуль.
- Тесты запускают искусственный claude из временного PATH с искусственными credentials. Реальный клиент и аккаунт для этих тестов не запускаются.

## Авторизация ChatGPT — согласована 2026-11-20

- Целевая схема: клиент знает собственный ключ ainep, шлюз использует и обновляет OAuth своей регистрации ChatGPT. Пользователь подтвердил первый модуль: вход/выход, защищённое хранение и обновление токенов, проверки на искусственных credentials. HTTP-провайдер отдельно согласован и реализован 2026-11-22.
- `src/chatgpt-auth/chatgpt-auth.ts` — `startChatGptLogin`, `getChatGptAccessToken`, `getChatGptStatus`, `logoutChatGpt`; `storage.ts` — файловое хранилище/блокировка; `cli.ts` — подключение к CLI. `chatgpt-auth.test.ts` и `cli.test.ts` — проверки на локальном mock. Новых зависимостей нет; встроенные fetch/node:crypto, h11 и desy прежних версий.
- CLI: `ainep login chatgpt`, `ainep logout chatgpt`, `ainep status chatgpt`. `AINEP_AUTH_DIR` — абсолютный путь, по умолчанию `~/apps/ainep` (каталог изменён по поручению пользователя 2026-11-21). Эти команды не требуют GATEWAY_TOKEN. Одно хранилище обслуживает одну регистрацию; отдельный аккаунт требует отдельной папки. Существующие credentials автоматически не перемещаются.
- Официальный OSS Sign in with ChatGPT: dynamic_agent_client только для первичной регистрации, issued client_id для обмена/повторного входа; стабильный отдельный host ID; state, nonce, PKCE S256; callback только HTTP 127.0.0.1 с точным `/auth/callback`, порт выбирает ОС. Открывается локальная страница с Continue with ChatGPT, ссылки авторизации с id_token_hint в терминал не выводятся. На macOS страница открывается через /usr/bin/open без shell, на остальных системах вручную. Вход ожидает callback или отмену пользователем.
- ID token проверяется по фиксированному JWKS: RS256/RSA >=2048, уникальный kid, подпись, issuer, audience/azp, exp/iat/nbf, nonce; при повторном входе также прежний subject и client_id. Непроверенная сессия не заменяет прежнюю. Разрешение подписки определяется по granted scopes, а не по самому наличию подписки или ID token.
- `host.json` содержит `{version, hostId}`; `credentials.json` — `{version, clientId, subject, session?}`. Session содержит accessToken, refreshToken, idToken, scopes, expiresAt (Unix ms). Схемы локального формата закрытые, на desy. Файлы 0600, папка 0700, проверяются владелец, тип файла, hardlink/symlink, размер. Запись через приватный временный файл и rename; пара токенов заменяется целиком. Host хранится отдельно, чтобы перенос credentials на VPS не заменял его ID.
- `getChatGptAccessToken` читает диск, возвращает действующий access token либо обновляет его за 60 секунд до истечения. JWKS загружается перед refresh, чтобы сетевая ошибка проверки не потребляла rotating token. Refresh без scope сохраняет grant; замена refresh token обязательна. Терминальные ошибки refresh удаляют локальные токены, сохраняя регистрацию; временные ошибки сохраняют прежний файл. Дополнительного таймера/демона или кэша нет.
- Все операции с папкой удерживают эксклюзивный `session.lock`, включая вход и сетевой refresh. При конкуренции возвращается безопасная ошибка busy; это запрещает гонку rotating refresh token между процессами без скрытых повторов. После аварийного завершения lock удаляется оператором только после проверки, что владелец завершён. Штатная отмена закрывает callback и освобождает lock.
- Logout пытается отозвать refresh token, затем удаляет токены локально; регистрация и host остаются. Если удалённый отзыв не подтверждён, CLI явно сообщает об этом. Discovery принимается только с ожидаемым issuer и фиксированным revocation endpoint.
- Сеть: только фиксированные auth.openai.com authorize/token/JWKS/discovery/revoke, redirect manual, fetch deadline 15 секунд и ответ до 128 KiB. Отключение TLS verification запрещено в CLI. Пользовательские URL, credentials, OAuth-ответы и ID token hints не логируются; CLI скрывает неожиданные ошибки с путями и содержимым. Реальные credentials/Keychain/история в тестах не читаются.
- Документация: [модуль авторизации](chatgpt-auth.md). Проверены 25 новых тестов, всего 69, check/build. Подключение к настоящей подписке и запрос inference не выполнялись; успешные mock-сценарии не подтверждают eligibility аккаунта. CONNECT allowlist Claude не расширялся; auth-команды выполняют собственные HTTPS-запросы к OpenAI.

## Провайдер ChatGPT — согласован и реализован 2026-11-22

- Клиент выбирает нативный multi_agent или persistent с clock. Разрешённый beta-заголовок для multi-agent передаётся только для POST; тело сохраняется побайтно. Как значения reasoning.effort строки ultra и persistent отклоняются шлюзом.
- Пользователь подтвердил реализацию расширенного [контракта](chatgpt-contract.md): GET /chatgpt/v1/models, POST /chatgpt/v1/responses, Bearer ключа ainep, серверный OAuth. Входы: сообщения/изображения/файлы, function/custom через namespace/additional_tools, web search, reasoning и повторная передача assistant output. Настройки reasoning/text/tools/stream закрыты desy-схемами. Функции, запрещённые режимом подписки, отклоняются.
- ProviderRoute имеет method GET/POST и optional responseType json/sse. Provider задаёт gatewayAuth; async prepareRequest(req, signal) возвращает Headers либо ProviderError. Готовое JSON-тело сохраняется побайтно. OAuth запрашивается только после проверки запроса и всего тела. Новый HTTP-клиент не может выбирать аккаунт, upstream или хранилище.
- createChatGptProvider получает getAccessToken callback. CLI передаёт AINEP_AUTH_DIR, default ~/apps/ainep. Программные chatGptAccessToken/upstreamOrigins используются в локальных тестах; реальное хранилище в автоматических тестах не читается. Отсутствие login даёт 503 только на маршрутах ChatGPT и не мешает Claude.
- ChatGptAuthError.code: required/plan_disabled/busy/storage/unavailable. Сетевые auth-запросы получают общий AbortSignal; deadline/отключение клиента отменяют подготовку OAuth и inference. Upstream HTTP-ошибки/SSE передаются без повторов; неизвестный успешный content-type и redirects дают 502. В логи не попадают значения credentials/тел/URL.
- При реальном входе исправлена обработка aud как массива с одним client ID без azp; для нескольких audiences azp должен совпадать. Подпись/issuer/exp/nonce/subject продолжают проверяться. Callback закрывается gracefully после ответа браузеру; тест покрывает гонку CLI completion и HTTP-ответа.
- Фактический plan endpoint вернул корректный SSE с response.completed, но без Content-Type. При отсутствующем заголовке proxy распознаёт framing по ограниченному префиксу и воспроизводит исходные байты с Content-Type text/event-stream. Явный неверный тип, JSON и произвольный текст без SSE по-прежнему дают 502. Распознавание не буферизует полный ответ и отменяется общим сигналом.
- Файлы нового модуля: src/providers/chatgpt/chatgpt.ts, schema.ts, chatgpt.test.ts, schema.test.ts. Интеграция затрагивает общий Provider/proxy, chatgpt-auth и CLI. Новых зависимостей нет. Состав npm-пакета/версия и CONNECT allowlist не изменялись.

## Остаётся нерешённым

- Успешный OAuth refresh/первый login с настоящим аккаунтом и дополнительные служебные адреса не проверены. HTTPS_PROXY маршрут до TOKEN_URL подтверждён локальным стендом; некоторые вспомогательные адреса могут отклоняться allowlist.
- Настоящий Keychain, реальный аккаунт, refresh, все beta-функции и производственный TLS не проверялись. Mock не доказывает принятие запросов Anthropic или соответствие условиям сервиса.
- VPS, macOS firewall и возможные дополнительные сетевые маршруты ещё не реализованы. Launcher не является запретом прямой сети.
- ChatGPT: реальный вход и разрешение использования плана подтверждены 2026-11-22; каталог моделей и короткий запрос через gateway вернули 200, получен response.completed. Обезличенный итог — [chatgpt-live-check.json](chatgpt-live-check.json). Все модели, реальные image/file/tool циклы и реальный refresh этим не проверены. VPS не развёрнут, требуются SSH-адрес/домен/TLS.

## Контейнерный образ — согласован 2026-11-22

- Пользователь поручил только образ для запуска в k3s. Docker Compose, Kubernetes manifests/Helm и развёртывание кластера в модуль не входят.
- 2026-11-26 пользователь уточнил формат: OCI. Результат — dist/ainep-0.3.0-linux-amd64.oci.tar, экспорт Docker Buildx type=oci без отдельного provenance manifest. Registry для передачи образа не требуется; архив импортируется в containerd на узле k3s.
- Один multi-stage Dockerfile на фиксированных версии и digest официального oven/bun 1.3.0; builder выполняет check/test/build. С 2026-11-29 стадии зависимостей/build используют BUILDPLATFORM, runtime — target platform: production-зависимости desy/h11/utftu не содержат native addons. Это исключает ошибочную Rosetta-эмуляцию Bun из сборочных тестов на Mac. Runtime содержит только dist/ainep.js, production-зависимости и лицензию; исходники, тесты, credentials, .env, сертификаты и отчёты не включаются. Build context ограничен разрешённым списком .dockerignore.
- Entry point — bun /app/ainep.js. Без args запускается общий API/CONNECT-вход; args connect сохраняет отдельный совместимый listener. Runtime по умолчанию UID/GID 1000:1000, рабочая папка /app; AINEP_AUTH_DIR=/data. GATEWAY_TOKEN и сертификаты передаются только при запуске пода.
- Для bind 0.0.0.0 TLS обязателен по прежним правилам; образ не ослабляет требование ради ingress. Порты API/CONNECT 8443/8444. Никаких записей OAuth в слой образа: /data подключается writable volume с владельцем UID runtime, папка 0700 и файлы 0600. Одну rotating сессию обслуживает один pod/владелец; образ не реализует координацию реплик между узлами.
- Файлы модуля: Dockerfile, .dockerignore, docs/docker.md и ссылки в README/AGENTS. Проверки: сборка образа, CLI/version/help, API/CONNECT по TLS с искусственными credentials, состав runtime и исключение секретов из build context. Реальное OAuth-хранилище для контейнерных проверок не используется.
- 2026-11-26: локальный ainep:0.3.0 linux/amd64 собран, около 89 MB. Check, 97 тестов, build и перечисленные runtime-проверки успешны. ARM64 и запуск в настоящем k3s не проверялись; в registry образ не опубликован.
- OCI-архив экспортирован; структура OCI и media types, размеры и SHA-256 всех blobs проверены. Config digest совпадает с проверенным runtime; docker load успешно импортировал архив. Контрольная сумма архива сохранена рядом в .sha256; артефакты dist игнорируются Git.

## Lifecycle и health — согласован 2026-11-28

- Пользователь поручил исправить пять замечаний эксплуатации поэтапно. Первый модуль — lifecycle API/CONNECT и health; формат health пользователь уточнил: как в h11-x. Контракт проверен по src/health/health.ts h11-x и README h11-x 0.0.34. Новых зависимостей нет.
- GET/HEAD /ping без авторизации: 200, text/plain; charset=utf-8, pong. GET/HEAD /ready: JSON-массив имён неготовых проверок, 200 [] либо 503 ["shutdown"] при остановке. HEAD без тела; неизвестные методы/пути не становятся служебными маршрутами. Пробы не читают OAuth, не ходят в upstream и не раскрывают ошибки/секреты. Отсутствие ChatGPT login не блокирует Claude.
- SIGTERM/SIGINT переводят сервер в draining, новые рабочие запросы получают 503. Текущие запросы, включая SSE/подготовку OAuth и CONNECT-туннели, могут закончиться в пределах SHUTDOWN_GRACE_MS (default 25000). Затем общий сигнал отменяет незавершённые операции; сервер ждёт их cleanup, включая освобождение OAuth session.lock, и закрывает listener. Время cleanup может увеличивать grace; SIGKILL не гарантирует cleanup, аварийный lock автоматически не удаляется.
- Программный startProxy сохраняет Bun Server API и получает shutdown(); ConnectProxy получает shutdown(), close() остаётся немедленным закрытием для прежних тестов/стенда. SHUTDOWN_GRACE_MS — целое 0..600000, 0 означает немедленную отмену с ожиданием cleanup.
- Реализация: src/lifecycle/lifecycle.ts и тесты, интеграция proxy/connect/main. Дальнейшие модули лимитов/журнала и ручной проверки реального OAuth выполняются после первого.
- Первый модуль реализован: check/build и 103 автоматических теста успешны. Проверены GET/HEAD health на обоих listener, draining с завершением SSE, принудительная отмена OAuth с освобождением lock, естественное/принудительное закрытие CONNECT и сигналы CLI. При принудительной остановке клиент может получить обрыв соединения вместо HTTP-ошибки. Lifecycle включён в обновлённый OCI 2026-11-29 вместе с лимитами API.

## Лимиты API — согласован 2026-11-29

- Следующий модуль по поручению пользователя — лимиты и общий deadline API. GATEWAY_MAX_IN_FLIGHT=16 по умолчанию, положительное безопасное целое; общий лимит на все API-маршруты/провайдеры одного процесса. CONNECT сохраняет собственные ограничения сокетов.
- Очереди и автоматических повторов нет. Переполнение даёт 429 gateway_busy с Retry-After: 1 до чтения тела, OAuth и inference. Слот занят до конца/отмены ответа и cleanup, включая SSE. Пробы /ping и /ready, неизвестные маршруты и отказы авторизации слот не занимают.
- GATEWAY_REQUEST_TIMEOUT_MS=600000 по умолчанию, целое 1..2147483647 мс. Deadline начинается при приёме рабочего запроса перед чтением тела и включает распаковку/валидацию, OAuth, inference и полный ответ. До заголовков — 504 upstream_timeout; после начала передачи поток прерывается. Клиентская отмена сохраняет 499, остановка сервера — 503 gateway_shutdown. Лимит тела 16 MiB и idleTimeout 60 секунд сохраняются.
- ProxyOptions получает maxInFlight; requestTimeoutMs действует на полный цикл. Счётчик lifecycle используется как единственный источник числа активных операций. Таймеры и слушатели отмены освобождаются при завершении/ошибке. Новых зависимостей и форматов запросов провайдеров нет.
- Файлы модуля: proxy.ts/main.ts, lifecycle.ts (число активных операций), limits.test.ts/main.test.ts и документация. Журнал завершения SSE и реальный OAuth-прогон остаются следующими модулями.
- Check/build и 111 тестов успешны на Mac ARM64 и Linux ARM64 builder; OCI linux/amd64 пересобран и импортирован в Docker. Проверены TLS, лимиты из env, 429/Retry-After, 504 загрузки и освобождение слота, health/draining и остановка обоих listener. Все credentials и сертификаты искусственные.
- Воспроизведён [сбой Rosetta](https://github.com/oven-sh/bun/issues/19677): Bun linux/amd64 теряет дробную часть числа, native Linux ARM64 корректен. Дробные проверки не исключены и валидация не ослаблена: builder переведён на родную платформу. Native Linux amd64/k3s, реальный refresh/перенос сессии ещё не проверены.

## Единый вход API и CONNECT — согласован 2026-11-29

- Для деплоя на ceph пользователь поручил один адрес: https://ainep.utftu.com:443 и для API, и для CONNECT. Отдельный домен/публичный порт CONNECT отменён. Протоколы различаются HTTP-методом: обычные запросы обрабатывает API, CONNECT — существующий обработчик туннелей с прежней авторизацией и allowlist.
- Без аргументов ainep запускает общий HTTP(S) listener, GATEWAY_HOST/PORT сохраняются (default loopback:8443, в k3s Service публикует 443). Отдельная команда connect остаётся совместимым режимом. Внешний listener требует TLS; отключение проверки TLS не допускается.
- src/gateway/gateway.ts предоставляет один внешний TLS/TCP listener и по первым байтам метода направляет соединение в один из двух приватных loopback-listener процесса. API сохраняет исходный Bun Request и его AbortSignal; HTTP-конвертации тела и повторной сериализации нет. Адреса внутренних listener выбирает только программа, клиент не задаёт назначение. API отвечает Connection: close; CONNECT сохраняется как долгий туннель. Это позволяет завершать HTTP-ответ до закрытия общего входа; Node HTTP-адаптер Bun после принятого POST не обеспечивал надёжную отмену SSE и не используется.
- Общий listener учитывает HTTP-работу и CONNECT-туннели при draining, SIGTERM ждёт cleanup обоих обработчиков. Авторизация API, 16 слотов, полный deadline, лимиты тела и отдельный лимит CONNECT сохраняются. Пробы /ping и /ready доступны на том же адресе. CONNECT_PROXY_URL launcher по умолчанию равен GATEWAY_URL; отдельный override сохраняется.
- Новых зависимостей нет. Локальные HTTP/SSE/TLS/CONNECT проверки выполняются с искусственными credentials и локальным upstream. Реальный деплой остаётся следующим этапом: конфиг ceph изучен; правило ramm/AGENTS.md требует запуск серверного прогона владельцем.

## Деплой ramm на ceph — поручен 2026-11-29

- Пользователь поручил деплой через ramm на ceph, затем уточнил единый адрес https://ainep.utftu.com:443. Конфиг ceph прочитан: одноузловой k3s на 31.220.44.124, nginx SNI → Traefik, cert-manager letsencrypt. Новые публичные порты не нужны. Общий вход API/CONNECT — подготовительный модуль этого деплоя.
- В ramm добавляется отдельный setupAinep и узкий owner-only запуск settings/ceph/client.ts --ainep: namespace ainep, Secret ключа шлюза, приватная папка OAuth /apps/ainep/auth UID 1000 mode 0700, Service 443 → 8443, Certificate, TCP TLS passthrough и HTTP redirect с исключением ACME. Продление TLS обслуживает root cron, перезапуская Deployment только при смене сертификата/ошибке проверенного TLS.
- Инфраструктуру ceph заранее готовит отдельный прогон ramm. Deployment и доставка OCI принадлежат ainep. Команда владельца bun run deploy запускает локальный src/deploy/client.ts: проверка OCI/архитектуры/контрольной суммы, передача архива по SSH, import в k3s containerd, immutable image tag, Deployment одной реплики с Recreate, health probes и termination grace 60 секунд. Реестр и публикация npm не требуются.
- Скрипты не переносят OAuth автоматически и не печатают ключ шлюза, credentials или TLS-ключи. Перенос только credentials.json, сохранение host.json ceph и остановка использования локальной rotating-сессии описываются отдельным шагом владельца. Реальные credentials и кластер не используются в автоматических тестах.
- Обычно серверный прогон запускает владелец. Для выкладки 2026-12-14 владелец дал разовое разрешение выполнить `bun settings/ceph/client.ts --ainep` в ramm и `bun run deploy` в ainep.
- Подготовлено и проверено локально: 121 тест ainep, 8 тестов инфраструктуры ramm с существующими apps, check/build и компиляция обоих server entrypoint без выполнения. Deploy --plan проверил реальный OCI и сформировал dist/ainep-deploy-plan.json без SSH; --help не запускает деплой. Конфигурация kubeconfig явно закреплена на /etc/rancher/k3s/k3s.yaml ceph.
- Финальный OCI linux/amd64 пересобран; проверены все blob digest/размеры и импорт в Docker. На одном TLS-порту контейнера проверены API/health, CONNECT 407/403 без внешнего dial, exec probe с проверкой имени/CA и штатный SIGTERM. В production-runtime нет dev-only ramm. Проверка кластера для текущей выкладки описана в разделе Antigravity.

## Gemini / Antigravity — исследование поручено 2026-11-29

- Первоначально исследовался прямой HTTP-адаптер. Для задач по подписке выбран официальный CLI, см. раздел Antigravity через OpenAI Responses.
- Результаты: docs/gemini-research.md и JSON с versions/checksums/границами проверки. Сверены фиксированные revisions CLIProxyAPI, opencode-antigravity-auth, Antigravity-Manager; официальный Linux CLI 1.5.19 скачан по manifest, SHA-512 проверен, исследован статически без запуска. Реальные credentials, Keychain, аккаунты и ceph не использовались.
- Установлен общий каркас адаптеров: Google OAuth, refresh с необязательной ротацией refresh token, discovery проекта/моделей на daily-cloudcode-pa, обёртка GenerateContent и JSON/SSE response. Наличие строк в официальном бинарнике подтверждает общую основу, но не активную OAuth-ветку, обязательность полей или работоспособность на аккаунте.
- Для HTTP-провайдера нужно отдельно согласовать преобразование тела/ответа в Provider: текущие hooks меняют только заголовки, privacy сохраняет принятые байты. Старые клиенты, выдуманные project IDs, переписывание prompts/tools/signatures и fallback между средами не переносятся автоматически.
- Для первого auth-модуля выбран отдельный store ${AINEP_AUTH_DIR}/gemini (default ~/apps/ainep/gemini), login/status/logout gemini и refresh под lock. Состояние сохранённого OAuth не равно проверенному доступу к генерации. Автоматический onboarding и расход AI Credits не согласованы.
- Непубличный протокол, права подписки и настоящий refresh/inference остаются непроверенными. Подмена User-Agent/совместимость с Antigravity не является обещанием предотвращения блокировок; ограничения Google и переход личных подписок с Gemini CLI на Antigravity описаны со ссылками в отчёте.

## Gemini auth — реализация поручена 2026-11-29

- Первый модуль: src/gemini-auth/{gemini-auth,storage,cli}.ts и локальные fixture/tests. CLI main добавляет login/status/logout gemini; GATEWAY_TOKEN не нужен. Новых зависимостей, HTTP-маршрутов и изменений существующих провайдеров нет.
- Фиксированные Google endpoints, OAuth client задаёт владелец через GEMINI_OAUTH_CLIENT_ID и GEMINI_OAUTH_CLIENT_SECRET при запуске, шесть scopes cloud-platform/userinfo.email/userinfo.profile/aicode/cclog/experimentsandconfigs. Кандидат redirect — http://localhost:51121/oauth-callback, listener только IPv4/IPv6 loopback. Программный port=0 допускается в тестах, env/CLI override отсутствует. State и PKCE verifier независимы, S256; verifier не попадает в authorization URL. Callback одноразовый, точные method/authority/path, проверка state/optional issuer, неизвестные/повторные параметры отклоняются.
- Account identity — стабильный id фиксированного HTTPS Google userinfo после exchange/refresh. ID token не сохраняется и не используется как непроверенная identity. Проверяется соответствие прежнему subject; для смены аккаунта требуется явный local logout. Новый login не наследует прежний refresh token.
- Схема credentials: {version:1, clientId, subject, session:{accessToken,refreshToken,expiresAt,scopes}}. Closed desy schema, Unix ms, ограниченные ASCII-токены. Корень и Gemini-child 0700, credentials 0600, owner/type/size/symlink/hardlink/FIFO проверки. Запись через приватный temp/fsync/rename, отдельный session.lock для всех операций; busy без очереди, crash-lock не удаляется автоматически. Credentials/host ChatGPT не читаются и не меняются.
- Refresh вызывается по запросу за 60 секунд до expiry, без daemon. Отсутствующий refresh_token сохраняет прежний; новый меняет пару атомарно. Scope absent сохраняет requested/предыдущий grant по OAuth-семантике. 400 invalid_grant удаляет только Gemini credentials; transient/validation/cancellation failures сохраняют прежний файл. Fetch deadline 15 секунд на запрос с чтением, ограниченный UTF-8 JSON до 128 KiB, redirects запрещены. Ошибки безопасные и не содержат тело/токены/приватные пути.
- Logout только локальный: remote revoke общего Google grant не включён. Status без сети, refresh и onboarding: signedIn/expired/expiresAt и antigravityAccess:unverified. Google/Antigravity subscription/inference не заявляются проверенными. Отмена и SIGTERM/SIGINT/SIGHUP освобождают listeners и lock.
- Документация — docs/gemini-auth.md, README и AGENTS; исследование сохранено как исторический снимок. Check/build и 158 локальных тестов успешны, включая искусственный Google upstream, callback/PKCE/identity/refresh, файловые атаки и SIGTERM отдельного процесса. Настоящие login/granted scopes/refresh/discovery/inference не выполнялись.
- OCI linux/amd64 пересобран с 158 успешными тестами native Linux builder; blobs/checksum проверены. Manifest sha256:93e06aa7105879e29a2c3cc707711e61d4e0a7bf9d535f870492468e50923a66. Контейнер с отключённой сетью прошёл help/status/logout и отмену login по SIGTERM с освобождением lock без credentials. Deploy --plan обновлён локально без SSH; кластер и настоящие auth stores не менялись.

## Antigravity через OpenAI Responses

- Согласован маршрут `POST /antigravity/openai/v1/responses` для задач личного агента. Base URL OpenAI SDK заканчивается на `/antigravity/openai/v1`. Ключ ainep проверяется на входе. Пример запроса использует `model: "antigravity"` и текстовый `input`; для него предусмотрены обычный ответ и SSE при `stream: true`.
- Задачу выполняет официальный `agy` под личным аккаунтом владельца в отдельном контейнере. Сессией Google управляет сам CLI. По решению владельца от 2026-12-14 публичный Gemini Developer API удалён. Для выполнения задач используется сессия официального CLI. Отдельный процесс на одну задачу принимает текст через stdin; шлюз возвращает Responses JSON/SSE. Состояние CLI доступно только контейнеру работника; каталог на ceph подготавливает ramm. Владелец входит через `agy acp --login` в контейнере antigravity. Если CLI сообщает о сбое авторизации, JSON возвращает HTTP 503 с кодом `antigravity_auth_required`, SSE завершает поток событием `response.failed` с тем же кодом.
- 2026-12-14 обновлён ceph. Контейнеры ainep и antigravity запущены из одного образа, pod 2/2 Ready. Публичные /ping и /ready вернули HTTP 200. В новой сборке 164 теста, дополнительно проверены настройки ramm и локальный запуск двух контейнеров.

## Ожидает решения

- Журнал (модуль 3): одна запись по окончании передачи, provider/route/status, responseMs до заголовков, durationMs полной передачи, outcome complete/cancelled/timeout/shutdown/error; для SSE streamOutcome completed/failed/incomplete/unconfirmed. Содержимое диалога, токены и заголовки не записываются. Формат ожидает согласования.
- Ручной реальный OAuth: выбран целевой сервер ceph; перенос/refresh/inference выполняются после выкладки владельцем по инструкции docs/deployment.md. Локальные тесты сохраняют искусственные credentials и не подтверждают работу настоящего аккаунта на ceph.
- Antigravity: discovery и генерация через OAuth подписки остаются открытым вопросом. Экспериментальная авторизация реализована; реальное принятие callback/scopes и настоящий refresh требуют отдельной ручной проверки аккаунта владельца.
