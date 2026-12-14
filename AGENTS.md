# ainep

Локальный проект Aleksey: шлюз AI-провайдеров; Claude — первый провайдер на /claude. Не обещает предотвращение блокировок аккаунта.

Работать на русском, код на английском. Применять owner и js-style. Читать `docs/decisions.md` перед изменениями. Реализовывать по одному согласованному модулю; последующие модули требуют отдельного согласования.

## Стек и команды

- Bun 1.3.0+, TypeScript strict, h11 1.0.21, desy 0.0.29, встроенный fetch.
- `bun install --frozen-lockfile` — зависимости.
- `bun start` — сервер из исходников.
- `npm pack --dry-run` / `npm pack` — проверка состава / создание npm-архива; prepack запускает check, test и build.
- CLI пакета: `ainep`, `--help`, `--version`; требует Bun в PATH.
- `bun test` — локальные HTTP/SSE тесты с искусственными credentials.
- `bun run check` — проверка типов.
- `bun run build` — JS-сборка и декларации типов.
- `bun run audit /absolute/path/to/claude [report.json]` — ручной изолированный прогон настоящего клиента на macOS, отдельно от unit/integration tests.

## Структура

- `src/proxy/proxy.ts` — HTTP-модуль, экспорт startProxy и его типы.
- `src/proxy/main.ts` — запуск API или `ainep connect` с переменными окружения.
- `src/gateway/` — общий TLS/TCP-вход API и CONNECT на одном порту; первый метод выбирает приватный loopback-обработчик, тело не преобразуется. Default CLI запускает его; отдельный connect остаётся совместимым режимом.
- `bun run deploy` — команда владельца для выкладки готового OCI. В `src/deploy/` находятся доставка образа, Kubernetes Deployment и ожидание rollout. SSH и kubectl используют devDependency ramm 0.0.70. Подготовку ceph владелец запускает отдельно из ramm.
- `src/lifecycle/` — health как в h11-x (/ping, /ready, GET/HEAD) и draining API/CONNECT; SIGTERM/SIGINT, SHUTDOWN_GRACE_MS, ожидание cleanup перед выходом.
- `src/connect/connect.ts` — отдельный авторизованный HTTP(S) CONNECT listener; фиксированный список хостов авторизации.
- `src/run/run.ts` — launcher `ainep run claude [args...]`; настройки API/CONNECT только в окружении дочернего процесса, наследование терминала и передача сигналов.
- `src/chatgpt-auth/` — отдельный согласованный модуль OAuth ChatGPT: вход/выход/status, защищённые файлы, refresh и локальные тесты. HTTP-провайдер подключён к этому модулю.
- `src/gemini-auth/` — экспериментальный Google OAuth Antigravity: login/status/logout gemini, PKCE, userinfo identity, отдельное хранилище и refresh без обязательной ротации. fixture и тесты используют только искусственные credentials.
- `src/proxy/proxy.test.ts` — интеграционные проверки с локальным upstream.
- `src/proxy/limits.test.ts` — общий лимит активных API-запросов и deadline от загрузки тела до окончания ответа, освобождение слотов при ошибках/отмене; только искусственные credentials.
- `src/privacy/privacy.ts` — ограниченная распаковка, проверка UTF-8/JSON и сохранение исходных байтов.
- `src/providers/provider.ts` — общий контракт провайдера: method, gatewayAuth, async prepareRequest, responseType.
- `src/providers/chatgpt/` — маршруты OpenAI, серверный OAuth, закрытые desy-схемы и локальные HTTP/SSE тесты.
- `src/providers/claude/claude.ts` — маршруты, upstream, OAuth, query/version и заголовки Claude.
- `src/providers/claude/schema.ts` — закрытые desy-схемы Claude.
- `src/privacy/privacy.test.ts` — проверки очистки, точности значений и ошибок декодирования.
- `src/audit/audit.ts` — macOS sandbox, preflight, mock API, сценарии клиента и отчёт со структурой запросов.
- `src/audit/main.ts` — CLI запуска стенда.
- `docs/client-audit.md` и `docs/client-audit.json` — выводы и обезличенные результаты фактического запуска.
- `docs/audit.md` — исходный аудит cc-gateway и Claude Code 2.1.281.
- `docs/decisions.md` — действующие решения и ожидающие согласования вопросы.
- `docs/gemini-research.md` и `docs/gemini-research.json` — снимок исследования Antigravity HTTP/OAuth, фиксированные публичные исходники и статическая проверка официального CLI. `docs/gemini-auth.md` — реализованный первый auth-модуль; настоящий аккаунт не проверялся.
- `Dockerfile` и `.dockerignore` — multi-stage OCI-образ для k3s; экспорт через buildx type=oci в dist, параметры runtime и volume — `docs/docker.md`. Compose/Helm/манифесты кластера не входят в этот модуль.

Docker build/test/dependencies работают на BUILDPLATFORM, runtime — на целевой платформе. Это допустимо для текущих pure-JS desy/h11/utftu, без native addons. Linux amd64 Bun под Rosetta на текущем Mac искажает дробные числа; для числовых проверок использовать native builder, не ослаблять тесты под эмуляцию. Источник/ограничения — docs/docker.md.

## Инварианты

Не читать реальные credentials или историю для тестов. Не выводить тела запросов, токены, произвольные URL или заголовки в логи. Не отключать проверку TLS. Не разрешать клиенту выбирать upstream и не следовать редиректам. При неподдерживаемом формате возвращать ошибку.

В h11 1.0.21 createSizeLimitModule использует copyReq, который теряет Request.signal. Прокси ограничивает тело самостоятельно, сохраняя исходный Request. Не заменять эту реализацию без теста отключения клиента.

Privacy сохраняет metadata и всё принятое тело побайтно после декодирования. sanitizeBody принимает checkBody от провайдера. Неизвестные протокольные поля/типы отклоняются. JSON разбирается штатным JSON.parse, отдельного запрета дубликатов и лимита глубины нет. Tool input, JSON Schema, тексты и непрозрачный metadata.user_id остаются пользовательскими данными; их ключи/содержимое не являются перечнем протокольных полей. Новые API-блоки требуют расширения schemas конкретного провайдера и тестов. Claude требует x-gateway-token отдельно от клиентского Authorization: Bearer; ChatGPT принимает только Authorization: Bearer с ключом шлюза. x-api-key отклоняется. Для Claude серверный OAuth удалён из конфигурации; клиентский токен не сохраняется и не кэшируется. ChatGPT использует защищённое серверное хранилище OAuth и обновляет токен перед обращением к фиксированному OpenAI upstream. Полной анонимизации или совместимости всех функций это не означает.

Audit запускается с искусственными API/OAuth credentials и allowlist окружения, отдельными CLAUDE_CONFIG_DIR/CLAUDE_CODE_TMPDIR/TMPDIR. Не подменять HOME, не наследовать secrets, не ослаблять network deny при сбое клиента. Sandbox preflight должен пройти до запуска Claude. В отчёте сохраняются имена полей, типы/длины, имена заголовков; значения credentials, идентификаторов и содержимое диалогов не сохраняются. Изоляция macOS не равнозначна VM: разрешён системный доступ, пользовательские каталоги и известные Keychain Mach-сервисы запрещены.


Проверка после введения /claude: docs/provider-audit.json; методика — docs/oauth-audit.md. Восемь сценариев штатного клиента успешны на mock. OAuth refresh использует отдельный фиксированный TOKEN_URL; ANTHROPIC_BASE_URL его не меняет. Полный запрет прямой сети до решения этого вопроса не включать.

Схемы используют desy 0.0.29. Не применять optional()/allowEmpty() напрямую к обязательным полям: они разрешают null/undefined. Общие схемы не мутировать при добавлении optionality. createObject исключает массивы и использует shape без прототипа для строгой проверки ключей.

Npm-пакет 0.3.0: bin → dist/ainep.js, files → только dist/ainep.js (README/package.json/license добавляет npm). JS-сборка external для зависимостей desy/h11. Публиковать отчёты аудита, пользовательские данные и секреты нельзя. Лицензия MIT выбрана пользователем; текст в LICENSE. Публикация в registry пока не выполнена.

Маршруты Claude только /claude/v1/messages и /claude/v1/messages/count_tokens. Старые /v1/... отклоняются. Для локальных тестов startProxy принимает upstreamOrigins: { claude: origin }; клиент назначение менять не может. Журнал содержит provider/route/status/durationMs.

API: GATEWAY_MAX_IN_FLIGHT default 16, общий лимит по провайдерам одного процесса, без очереди. Переполнение — 429 gateway_busy + Retry-After: 1 до чтения тела/OAuth. Слот удерживается до EOF/отмены и cleanup, пробы не учитываются. GATEWAY_REQUEST_TIMEOUT_MS default 600000 (1..2147483647) включает чтение тела, OAuth и весь ответ; перед заголовками 504 upstream_timeout, после — обрыв потока. Таймеры очищаются при завершении. CONNECT сохраняет свой лимит сокетов.

CONNECT: команда ainep connect, default 127.0.0.1:8444; для внешнего listener TLS обязателен. Proxy Basic login ainep, пароль GATEWAY_TOKEN. Разрешены только platform.claude.com:443, claude.ai:443, claude.com:443; api.anthropic.com запрещён. Не логировать Proxy-Authorization. openConnection — программная подстановка для локальных тестов. Сборка и тесты выполняются без создания tgz, если пользователь не попросил релиз/архив. Проверка docs/connect-audit.json наблюдает CONNECT попытки refresh, а не успешную ротацию токена.

Launcher: обязательны GATEWAY_URL и CONNECT_PROXY_URL (origin без пути и credentials, HTTPS вне loopback), GATEWAY_TOKEN. Сам добавляет /claude и proxy credentials. Заменяет обе формы proxy env/NO_PROXY и ANTHROPIC_CUSTOM_HEADERS только у дочернего процесса. Остальное окружение и OAuth клиента наследуются. Без shell/alias/hijack, изменения Keychain и firewall. Тесты используют искусственный claude во временном PATH; не запускать реальный аккаунт для тестов.

ChatGPT auth: `ainep login chatgpt`, `logout chatgpt`, `status chatgpt`; `AINEP_AUTH_DIR` — абсолютная приватная папка, default `~/apps/ainep`. Не требует GATEWAY_TOKEN. `host.json` и `credentials.json` раздельны, 0600, папка 0700. Один аккаунт на папку; при переносе на VPS копируют только credentials.json, сохраняя host.json VPS. Все операции под session.lock; busy отклоняется, аварийный lock автоматически не удаляется. Только официальный OSS OAuth, фиксированные auth endpoints и проверка RS256 ID token. Никаких реальных токенов в тестах, вывода authorization URL с id_token_hint или чтения чужого credentials-хранилища. Refresh вызывается `getChatGptAccessToken`, daemon отсутствует. Провайдер `/chatgpt` согласован и реализован 2026-11-22: GET /chatgpt/v1/models и POST /chatgpt/v1/responses, Responses API с stream=true/store=false, закрытые мультимодальные/tool/reasoning схемы. prepareRequest асинхронный; общий сигнал отменяет OAuth и inference. Ошибки auth имеют стабильный code; неизвестные поля и неподдерживаемые plan-функции отклоняются до OAuth. Инструменты выполняет клиент.

Gemini auth: `ainep login/status/logout gemini`, хранилище `${AINEP_AUTH_DIR}/gemini`, default `~/apps/ainep/gemini`, отдельный session.lock и 0700/0600. Callback-кандидат localhost:51121/oauth-callback, IPv4/IPv6 loopback, state отдельно от PKCE verifier. Шесть scopes из исследования; identity — стабильный id фиксированного Google HTTPS userinfo, не email и не непроверенный ID token. Refresh сохраняет прежний refresh token при отсутствии нового и проверяет subject; 400 invalid_grant очищает только Gemini-сессию. Logout локальный, без remote revoke общего grant. Status не делает сетевых вызовов и оставляет Antigravity access unverified. Antigravity discovery/onboarding/AI Credits не реализованы; настоящий Google login/refresh не проверялся.

Antigravity: `src/providers/antigravity/` — POST /antigravity/openai/v1/responses, закрытая текстовая схема и loopback-работник с официальным agy. В pod один OCI для двух контейнеров. Только работник монтирует /apps/ainep/antigravity; без доступа к Secret шлюза и TLS. Проверки используют подставной CLI. Реальная генерация по личной подписке ожидает ручного прогона.
