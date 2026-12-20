# Деплой ainep на ceph

Один адрес: `https://ainep.utftu.com:443` для API Claude, ChatGPT, Antigravity и CONNECT. nginx/Traefik передают TLS в один pod; сертификат предъявляет ainep. Новый публичный порт не открывается. ceph — VPS `31.220.44.124` с одноузловым k3s, а не Ceph storage.

Настройку ceph и деплой приложения запускает владелец.

## Инфраструктура

Создайте или проверьте публичную DNS-запись A: `ainep.utftu.com → 31.220.44.124`. Для HTTP-01 должен работать порт 80 существующего ceph. Факт настройки публичного DNS локальными проверками не подтверждён.

Перед первой выкладкой и при изменении инфраструктуры запустите настройку ainep для ceph из ramm.

```sh
cd /Users/aleksey/projects/ramm
bun settings/ceph/client.ts --ainep
```

Он создаёт namespace и лимит памяти 1Gi, Service 443 → 8443, Certificate letsencrypt, TCP TLS passthrough и HTTP redirect с исключением ACME. Ключ шлюза генерируется один раз на ceph в `/apps/ainep/secrets/gateway-token` и передаётся в Secret `ainep-gateway`; значение не печатается. OAuth-каталог `/apps/ainep/auth` принадлежит UID/GID 1000, mode 0700.

TLS Secret подключён целиком, без subPath. Root cron раз в час сравнивает публичный сертификат Secret с сертификатом работающего сервера, проверяя TLS и имя. При изменении или отказе TLS перезапускает Deployment через штатный graceful shutdown. Ротация ключа шлюза требует отдельного rollout restart после изменения Secret.

Общий прогон вызывает `setupAinep()` в `settings/ceph/server.ts`. При последующих выпусках приложения достаточно команды деплоя из ainep.

## OCI и приложение

Из ainep:

```sh
cd /Users/aleksey/projects/ainep
bun install --frozen-lockfile
mkdir -p dist
docker buildx build --platform linux/amd64 --provenance=false \
  -t ainep:0.3.0 --output type=oci,dest=dist/ainep-0.3.0-linux-amd64.oci.tar .
bun run deploy --plan
bun run deploy
```

Скрипт `src/deploy/client.ts` в ainep использует установленный npm-пакет ramm для SSH и копирования файлов. До отправки скрипт проверяет OCI layout, имя образа, digest metadata, Linux amd64/UID/entrypoint и считает SHA-256 архива. Файл передаётся по SSH в `/apps/ainep/releases/<sha256>.oci.tar`; на ceph checksum проверяется повторно. Затем образ импортируется в namespace k8s.io containerd, получает неизменяемый тег с digest manifest и применяется только Deployment.

`--plan` только печатает адрес, checksum и Deployment, без SSH. `--help` не читает архив и не выполняет деплой. Удалённый kubectl явно использует `/etc/rancher/k3s/k3s.yaml`, а не унаследованный KUBECONFIG.

Архивы старых выпусков автоматически не удаляются. На повторном деплое тот же manifest означает тот же image tag. Registry/push/npm-публикация для этой схемы не нужны.

Deployment привязан к узлу ceph: одна реплика, Recreate, UID/GID 1000, без fsGroup. HostPath сохраняет OAuth между подами, Secret TLS доступен read-only. ServiceAccount token не монтируется. Exec-пробы `/ping` и `/ready` подключаются по loopback с проверкой сертификата для `ainep.utftu.com`. Graceful shutdown — 25 секунд до отмены; termination grace — 60 секунд для cleanup.

Deploy ждёт готовности Certificate до 5 минут и rollout Deployment до 5 минут. При ошибке останавливается. Код не получает и не печатает ключи из кластера.

## Проверка адреса и клиент Claude

```sh
curl --fail https://ainep.utftu.com/ping
curl --fail https://ainep.utftu.com/ready
```

Ожидаются `pong` и `[]`. Без ключа `/chatgpt/v1/models` отвечает 401. Эти проверки не расходуют подписку и не требуют OAuth.

Запуск Claude Code из ainep с ключом, прочитанным владельцем через SSH прямо в окружение (без печати в терминал):

```sh
GATEWAY_URL=https://ainep.utftu.com \
GATEWAY_TOKEN="$(ssh root@31.220.44.124 'cat /apps/ainep/secrets/gateway-token')" \
bun src/proxy/main.ts run claude
```

CONNECT_PROXY_URL не нужен: используется тот же HTTPS-origin. OAuth Claude остаётся на Mac. Для ChatGPT клиент отправляет свой ключ шлюза в Authorization Bearer; OpenAI OAuth хранится на ceph.

## Перенос OAuth ChatGPT владельцем

Deploy намеренно не копирует локальные credentials. Без сессии ChatGPT отвечает 503 chatgpt_auth_required, остальные маршруты остаются доступны.

Первый перенос выполняется отдельно, после остановки всех локальных login/refresh/gateway с этой папкой. Сначала создайте host.json ceph, затем остановите pod и дождитесь удаления:

```sh
ssh root@31.220.44.124 'kubectl -n ainep exec deployment/ainep -- bun /app/ainep.js status chatgpt'
ssh root@31.220.44.124 'kubectl -n ainep scale deployment/ainep --replicas=0 && kubectl -n ainep wait --for=delete pod -l app=ainep --timeout=120s'
```

Передайте только credentials.json в приватный временный файл, затем атомарно замените целевой файл:

```sh
ssh root@31.220.44.124 'set -eu; umask 077; file=$(mktemp /apps/ainep/auth/.import.XXXXXX); trap '\''rm -f "$file"'\'' EXIT; cat > "$file"; chown 1000:1000 "$file"; chmod 600 "$file"; mv -T "$file" /apps/ainep/auth/credentials.json' < "$HOME/apps/ainep/credentials.json"
ssh root@31.220.44.124 'kubectl -n ainep scale deployment/ainep --replicas=1 && kubectl -n ainep rollout status deployment/ainep --timeout=5m'
```

host.json Mac не переносится. После переноса локальную копию той же rotating-сессии больше не использовать. При аварийном session.lock сначала убедиться, что прежний владелец завершён; автоматически lock не удаляется. Подробнее — [авторизация ChatGPT](chatgpt-auth.md).

Настоящий refresh, перенос и inference на ceph считаются проверенными только после ручного прогона владельцем. Локальные тесты этого не подтверждают.

## Личный аккаунт Antigravity

При первой выкладке этой версии выполните подготовку ceph из ramm, затем деплой из ainep по командам выше. Ramm создаёт каталог `/apps/ainep/antigravity` с правами 0700 для UID 1000. Один pod запускает контейнеры `ainep`, `antigravity` и `codex` из одного OCI. У работника отдельный домашний каталог и временное рабочее пространство. Он слушает только `127.0.0.1:8445` внутри pod. Gateway Secret и TLS-том подключены к контейнеру `ainep`.

Для входа под личным аккаунтом запустите официальный CLI в терминале работника и следуйте экранным инструкциям. Переменная SSH_TTY включает сценарий удалённого терминала.

```sh
ssh -t root@31.220.44.124 'kubectl -n ainep exec -it deployment/ainep -c antigravity -- env SSH_TTY=/dev/pts/0 agy acp --login'
```

После входа отправьте тестовую текстовую задачу по примеру в README. Только успешный ответ с `status: "completed"` подтверждает работоспособность этого аккаунта на ceph. Сессия CLI сохраняется при замене pod на том же узле. Каталог может также содержать историю, которую ведёт сам CLI. [Вход через удалённый терминал](https://antigravity.google/docs/acp/)

## Лимиты Codex

[OpenAI ограничивает авторизацию App Server](https://learn.chatgpt.com/docs/app-server#auth-endpoints) для коммерческих и hosted-сервисов. Явное исключение для личного VPS в этом разделе не указано. Владельцу следует учитывать это до входа. Ограничение касается способа авторизации, кэширование его не снимает.

Перед первой выкладкой с Codex выполните подготовку из ramm. Каталог `/apps/ainep/codex` принадлежит UID/GID 1000 с правами 0700. Только контейнер `codex` монтирует его в `/home/bun`. Он использует собственную сессию в `/home/bun/.codex`, временный `/tmp` и loopback внутри pod. Браузерный вход нужен отдельно от `ainep login chatgpt`. Выберите тот же аккаунт, иначе ответ покажет лимиты другого аккаунта. Шлюз их идентичность не проверяет.

Для входа через SSH оставьте первый терминал открытым до подтверждения входа.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:1455:127.0.0.1:45455 root@31.220.44.124 \
  'kubectl -n ainep port-forward --address 127.0.0.1 deployment/ainep 45455:1455'
```

Во втором терминале запустите команду и откройте ссылку из её вывода в своём браузере. Не пересылайте ссылку и коды входа.

```sh
ssh -t root@31.220.44.124 'kubectl -n ainep exec -it deployment/ainep -c codex -- codex login'
```

После входа закройте туннель через Ctrl+C. Для проверки и выхода используйте `codex login status` и `codex logout` в том же контейнере. Сессия сохраняется при замене pod. Проба готовности не обращается в OpenAI. Реальный результат проверяется запросом из [README](../README.md) к `/chatgpt/v1/usage`.

[Официальная инструкция для удалённого входа](https://learn.chatgpt.com/docs/auth)
