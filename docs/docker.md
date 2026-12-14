# OCI-образ для k3s

Dockerfile собирает сервер ainep. Результат — OCI Image Layout archive `dist/ainep-0.3.0-linux-amd64.oci.tar`. Образ не содержит OAuth, ключ шлюза, сертификаты, исходники, тесты и отчёты. Compose и Kubernetes-манифесты в этот модуль не входят.

## Сборка

Из корня репозитория для узлов x86-64:

```sh
mkdir -p dist
docker buildx build --platform linux/amd64 --provenance=false \
  -t ainep:0.3.0 \
  --output type=oci,dest=dist/ainep-0.3.0-linux-amd64.oci.tar .
```

Требуется buildx builder с поддержкой OCI exporter. OCI-формат задаётся явно через `type=oci`; `--provenance=false` оставляет в архиве только образ без отдельного attestation manifest. Архив создаётся локально, без публикации в registry. Подробнее — [OCI exporter Docker Build](https://docs.docker.com/build/exporters/oci-docker/).

Для ARM64 используйте `--platform linux/arm64` и соответствующее имя архива. Архитектура образа должна соответствовать узлу k3s. Builder выполняет frozen install, check, test и build. В runtime копируются JS-сборка, production node_modules, LICENSE и официальный Antigravity CLI 1.5.27 для целевой архитектуры. Dockerfile сверяет SHA-512 архива CLI перед распаковкой. Bun зафиксирован на версии 1.3.0 и digest образа; приложение не требует Bun на самом узле k3s.

Стадии зависимостей и build используют BUILDPLATFORM, runtime — выбранную целевую платформу. Текущие production-зависимости desy/h11/utftu содержат JavaScript без native addons, поэтому JS-сборку и зависимости можно копировать между архитектурами. При появлении нативных зависимостей эту схему нужно пересмотреть.

Для локальной проверки можно загрузить OCI-архив в Docker с поддержкой этого формата:

```sh
docker load -i dist/ainep-0.3.0-linux-amd64.oci.tar
docker run --rm --platform linux/amd64 ainep:0.3.0 --version
```

Перенесите OCI-архив на каждый нужный узел k3s и импортируйте:

```sh
sudo k3s ctr images import ainep-0.3.0-linux-amd64.oci.tar
sudo k3s ctr images list
```

Архив содержит имя `docker.io/library/ainep:0.3.0`; после импорта сверьте его со списком containerd. Для локального образа используйте imagePullPolicy IfNotPresent или Never. Подробнее — [импорт образов k3s](https://docs.k3s.io/add-ons/import-images).

## Контракт запуска

Entry point: `bun /app/ainep.js`. Kubernetes command переопределять не требуется.

| Режим | args | Порт по умолчанию |
| --- | --- | --- |
| Единый API Claude/ChatGPT + CONNECT | отсутствуют | 8443/TCP |
| Работник Antigravity | `["antigravity-worker"]` | 8445, только loopback внутри pod |
| Отдельный CONNECT, совместимый режим | `["connect"]` | 8444/TCP |
| Версия/справка | `["--version"]` / `["--help"]` | — |

По умолчанию один контейнер обслуживает API и CONNECT на одном HTTPS-адресе. На ceph это https://ainep.utftu.com:443, Service направляет трафик в порт 8443. Никаких отдельных публичных адресов или портов CONNECT не требуется. Launcher и штатный Claude Code остаются на клиентском Mac; бинарник Claude в образ не включён.

Внутри процесса два приватных loopback listener; наружу опубликован только общий TLS/TCP-вход. Он различает соединения по первому HTTP-методу и передаёт исходные байты без конвертации тела. API отвечает Connection: close после каждого ответа, CONNECT остаётся долгим туннелем. Полный ответ дожидается отправки до штатного закрытия listener; grace period ограничивает зависшие соединения.

| Переменная | Значение |
| --- | --- |
| GATEWAY_TOKEN | Обязательный отдельный ключ шлюза; передаётся через Secret/env |
| GATEWAY_HOST | По умолчанию в образе 0.0.0.0 |
| GATEWAY_PORT | Необязателен: 8443 для API, 8444 для connect |
| TLS_CERT_FILE | Путь к смонтированному сертификату, например /run/tls/tls.crt |
| TLS_KEY_FILE | Путь к смонтированному ключу, например /run/tls/tls.key |
| AINEP_AUTH_DIR | По умолчанию /data; нужен API для OAuth ChatGPT |
| SHUTDOWN_GRACE_MS | 25000; целое 0..600000, время ожидания активных операций до отмены |
| GATEWAY_MAX_IN_FLIGHT | 16; положительное безопасное целое, общий лимит активных API-запросов |
| GATEWAY_REQUEST_TIMEOUT_MS | 600000; целое 1..2147483647, общий deadline API в миллисекундах |

TLS внутри ainep обязателен для 0.0.0.0, включая сеть подов. Одной TLS-терминации на ingress недостаточно: backend должен использовать HTTPS. Образ не меняет проверку TLS и не создаёт сертификаты. Пара cert/key подключается read-only и должна читаться runtime-пользователем.

Health соответствует h11-x на обоих listener: GET/HEAD /ping возвращает 200 и текст pong; GET/HEAD /ready — 200 и JSON []. При SIGTERM/SIGINT readiness становится 503 ["shutdown"], новые рабочие запросы отклоняются. Пробы открыты без ключа шлюза, не читают OAuth и не обращаются к провайдерам; HEAD не содержит тела.

Остановка ждёт активные запросы до SHUTDOWN_GRACE_MS, включая передачу SSE и CONNECT-туннели. Затем незавершённые операции отменяются; cleanup OAuth-lock завершается до закрытия сервера. terminationGracePeriodSeconds должен превышать SHUTDOWN_GRACE_MS с запасом для cleanup. SIGKILL/авария всё ещё могут оставить lock: автоматического удаления нет.

Лимит API общий для Claude и ChatGPT в одном процессе. Слот занят от приёма авторизованного рабочего запроса до конца/отмены ответа, включая SSE и cleanup OAuth. При заполнении лимита сервер сразу возвращает 429 с кодом gateway_busy и Retry-After: 1; очереди и автоматического повтора нет. /ping и /ready не занимают слот. CONNECT сохраняет отдельный лимит сокетов.

Deadline API включает загрузку тела, распаковку/валидацию, OAuth, inference и передачу ответа. До отправки заголовков истечение даёт 504 upstream_timeout, после начала потока передача прерывается. Таймер освобождается по завершении операции. Лимит тела 16 MiB и idle timeout 60 секунд действуют дополнительно.

## OAuth и volume

Образ запускается как UID/GID 1000:1000. Writable volume для ChatGPT монтируется в /data. Его папка должна принадлежать фактическому UID процесса и иметь mode 0700; host.json/credentials.json — тому же UID с mode 0600. Mount скрывает созданную в образе папку /data, поэтому владельца/права volume нужно подготовить при развёртывании. fsGroup не заменяет проверку владельца и может изменить режимы файлов; расширенные групповые права хранилище не принимает.

Каталог хоста `~/apps/ainep` может быть источником hostPath/bind mount, но постоянное хранилище k3s также может предоставляться PVC. Образ не зависит от пути хоста: внутри используется /data. Read-only Secret volume не подходит для credentials.json — refresh записывает новый файл и заменяет его через rename. CONNECT не использует OAuth ChatGPT, ему volume /data не нужен.

Первый вход выполните штатной CLI на Mac. На стороне пода предварительно создайте собственный host.json через `status chatgpt` с подключённым writable volume, затем безопасно перенесите только credentials.json. Host ID Mac не должен заменять host ID сервера. Подробнее — [авторизация и перенос](chatgpt-auth.md).

У одной rotating OAuth-сессии должен быть один владелец, включая обновления подов. Копирование токенов между репликами не делает хранилище распределённым. При аварии session.lock автоматически не удаляется — действуют правила восстановления auth-модуля.

## Проверка сборки

Тесты builder работают только с искусственными credentials и localhost upstream. macOS sandbox audit в контейнере не запускается. Контейнерные проверки используют отдельные временные TLS/credentials, а не реальный `~/apps/ainep`.

Проверено 2026-11-26: локальный `ainep:0.3.0`, linux/amd64, около 89 MB. При сборке прошли check, 97 тестов и build. В runtime проверены version/help, API и CONNECT с проверкой временного TLS-сертификата, отказы без авторизации и для запрещённого CONNECT-хоста, приватный volume UID 1000 и его сохранение между контейнерами. Запуск без ключа шлюза или без TLS на 0.0.0.0 отклоняется. Исключение секретов из build context проверено на искусственных файлах. ARM64, registry и настоящий кластер k3s этим прогоном не проверены.

OCI-архив проверен отдельно: oci-layout 1.0.0, OCI media types для index/manifest/config/layers, размеры и SHA-256 всех blobs. Config digest совпадает с проверенным runtime. Импорт через docker load успешен. Рядом с архивом сохранён файл `.sha256` для проверки при переносе. Сгенерированные артефакты находятся в игнорируемом Git каталоге dist.

Обновлено 2026-11-29: в OCI включены lifecycle/health и лимиты API. Check, 111 тестов и build прошли на Mac ARM64 и в native Linux ARM64 builder. Итоговый runtime linux/amd64, UID 1000; OCI импортирован обратно в Docker. С искусственными TLS/credentials проверены GATEWAY_MAX_IN_FLIGHT=1, 429 gateway_busy/Retry-After, 504 незавершённой загрузки и повторное использование слота, GET/HEAD probes, readiness при остановке и SIGTERM API/CONNECT. Кластер k3s и настоящее OAuth-хранилище не использовались.

На текущем Mac Linux amd64 через Rosetta воспроизводимо обрезает дробные числа даже в чистом Bun 1.3.0; native Linux ARM64 этого не делает. Это соответствует описанному [сбою Rosetta](https://github.com/oven-sh/bun/issues/19677). Поэтому тесты выполняются на BUILDPLATFORM; проверки amd64-контейнера здесь подтверждают перечисленные HTTP/TLS-сценарии с целочисленными настройками, но не числовую семантику под этой эмуляцией. Запуск на настоящем Linux amd64 узле остаётся непроверенным.

Сборка общего API/CONNECT-входа 2026-11-29 прошла 121 тест в native builder. На единственном опубликованном порту 8443 контейнера проверены TLS, API/health, CONNECT 407/403 без обращения к внешним серверам, exec readiness probe с проверкой DNS-имени/CA и SIGTERM. OCI blobs и checksum проверены; образ не содержит ramm. Деплой на ceph подготовлен по [инструкции](deployment.md), но серверный прогон не выполнялся.

Последующая сборка 2026-11-29 добавляет экспериментальные `login/status/logout gemini` и включает 158 успешных тестов в native Linux builder. OCI linux/amd64 пересобран, digest/размер каждого blob проверены; SHA-256 архива записан рядом в `.tar.sha256`. В runtime с `--network none` проверены help, status, local logout и отмена login через SIGTERM с освобождением session.lock без создания credentials. Google/настоящий аккаунт в smoke не использовались. Новый auth store — `${AINEP_AUTH_DIR}/gemini`, то есть `/data/gemini`; для interactive login callback 51121 остаётся loopback внутри контейнера и не публикуется штатным Deployment. HTTP `/gemini` и реальный вход пока не проверены/не подключены.

Файлы модуля: Dockerfile, .dockerignore и этот документ. В build context разрешены только Dockerfile, манифест/lockfile, tsconfig, LICENSE и TypeScript-файлы src. Это исключает .env, JSON-хранилища, приватные ключи и отчёты до передачи контекста Docker daemon. Итоговый runtime дополнительно получает только явно скопированные файлы.

Подход к multi-stage сборке основан на [официальном руководстве Bun](https://bun.sh/guides/ecosystem/docker).
