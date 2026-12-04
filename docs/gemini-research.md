# Gemini по подписке через Antigravity: исследование

Дата: 2026-11-29. Задача — прямой HTTP-адаптер для ainep с Google OAuth личной подписки. Это исследование протокола, а не реализованный провайдер или подтверждённый вход аккаунта.

Это снимок исследовательского этапа. После него реализован первый [модуль авторизации](gemini-auth.md): зафиксированы callback-кандидат, scopes, userinfo identity и локальный logout. Предложения и открытые вопросы ниже описывают состояние до реализации; JSON сохраняет первоначальные границы статической проверки. HTTP-провайдер и настоящий доступ аккаунта по-прежнему не проверены.

## Вывод

Существуют независимые реализации прямого доступа к Antigravity без запуска CLI. Они используют Google OAuth, обнаружение проекта/доступных моделей и JSON/SSE Code Assist API. В официальном Linux CLI статически обнаружены совпадающий OAuth client ID, адреса и имена методов. Это достаточная основа для экспериментального модуля авторизации, но не подтверждение работоспособности конкретного запроса на аккаунте владельца.

Нельзя просто подставить Google OAuth в обычный Gemini Developer API или повторить реализацию ChatGPT. У Antigravity собственная обёртка запроса, проект, модельный каталог, служебные поля и обёртка ответа. Текущий Provider ainep не умеет менять тело и распаковывать ответ; для HTTP-модуля потребуется согласованное расширение контракта.

## Что и как проверено

- Прочитаны официальные документы Google и исходники трёх независимых адаптеров на фиксированных revisions. Код адаптеров не устанавливался и не исполнялся.
- С официального сайта скачан установочный скрипт; из него получен адрес Linux amd64 release manifest. Скрипт не запускался.
- Скачан указанный manifest архив Antigravity CLI 1.5.19: 103658205 байт. SHA-512 совпал с manifest. Бинарник извлечён только в временную папку и исследован статически; он не запускался, не устанавливался и не открывал пользовательское хранилище.
- Не читались Keychain, история, конфигурация и credentials настоящих клиентов. Вход, refresh, генерация и обращения к авторизованным Code Assist методам не выполнялись. На ceph ничего не менялось.
- [Машиночитаемые результаты](gemini-research.json) содержат версии, URL, хеши публичных источников и границы проверки. Исходники и бинарник в репозиторий/OCI не включены.

Исходники для воспроизведения исследования:

| Источник | Revision | Для чего использован |
| --- | --- | --- |
| [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/tree/dbe641f286a489ecb39e3c041c554371e6add864) | `dbe641f286a489ecb39e3c041c554371e6add864` | OAuth, refresh, discovery, актуальная обёртка agent-запроса |
| [opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth/tree/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de) | `821f824440b2b7c9ffe96bbdfad9d5cdead2f1de` | PKCE, callback, проект/каталог, Gemini/SSE преобразования |
| [Antigravity-Manager](https://github.com/lbjlaq/Antigravity-Manager/tree/148838519e12b2f27aec227a4e789e9bacde2f49) | `148838519e12b2f27aec227a4e789e9bacde2f49` | Независимое сравнение scopes, OAuth и обёрток Gemini |

Это первичные источники поведения самих адаптеров. Их комментарии о том, что обязательно для Google, не считаются официальной спецификацией backend.

## 1. OAuth

В адаптерах совпадают базовые точки входа:

| Назначение | URL |
| --- | --- |
| Authorization Code | `https://accounts.google.com/o/oauth2/v2/auth` |
| Code exchange / refresh | `https://oauth2.googleapis.com/token` |
| Userinfo | Google OAuth userinfo; в исходниках встречаются версии v1 и v2 |

Они используют общий client ID, который также найден в официальном бинарнике 1.5.19. Значение относится к приложению Google, а не к аккаунту владельца; это не зарегистрированный Google OAuth client приложения ainep. В адаптерах есть также встроенная константа client secret установленного приложения: её наличие не даёт прав аккаунта и не означает разрешение сторонних интеграций. Значение в отчёт не копируется. [Константы CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/blob/dbe641f286a489ecb39e3c041c554371e6add864/internal/auth/antigravity/constants.go).

Authorization URL в изученном PKCE-адаптере содержит `response_type=code`, `client_id`, `redirect_uri`, `scope`, `access_type=offline`, `prompt=consent`, `state`, `code_challenge` и `code_challenge_method=S256`. Обмен кода — POST form-urlencoded с `grant_type=authorization_code`, `code`, `redirect_uri`, client credentials и `code_verifier`. Другие адаптеры не передают PKCE: их реализацию нельзя механически переносить в ainep. [OAuth opencode](https://github.com/NoeFabris/opencode-antigravity-auth/blob/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de/src/antigravity/oauth.ts), [Google desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app).

Важное расхождение callback: сторонние реализации используют `http://localhost:51121/oauth-callback`; в официальном CLI присутствует также `https://antigravity.google/oauth-callback`. Статическое наличие строки не устанавливает, какая ветка используется при конкретном входе. Документация описывает отдельный SSH-вход с кодом из браузера. Поэтому нельзя объявлять случайный loopback-порт, публичный callback ainep или устаревший OOB-flow совместимыми без проверки зарегистрированного redirect. Для первого эксперимента кандидат — известный loopback callback; его принятие OAuth-сервером ещё не проверено. [Официальная авторизация](https://antigravity.google/docs/install#remote-ssh-oauth-flow).

Общий набор scopes в адаптерах: `cloud-platform`, `userinfo.email`, `userinfo.profile`, `cclog`, `experimentsandconfigs` с префиксом `https://www.googleapis.com/auth/`. Более свежие CLIProxyAPI и Manager добавляют `aicode`; все шесть строк найдены в официальном бинарнике. Manager дополнительно запрашивает `openid`. Минимально обязательный набор для личного аккаунта экспериментом не установлен. Запрашивать произвольные дополнительные разрешения и считать ID token гарантированным нельзя. Нужны проверка фактически выданных scopes и согласованный способ определения стабильного subject.

Для ainep случайный `state` и PKCE verifier должны храниться раздельно в памяти текущего входа. В opencode verifier кодируется прямо в URL-параметре state; этот приём не переносим. Callback обязан проверять ожидаемый state, точные host/path и единственность `code`/`state`, принимать ответ однократно. Ссылку с OAuth-параметрами и callback URL с кодом не выводить в журнал.

## 2. Refresh и logout

Refresh — POST form-urlencoded на тот же token endpoint, `grant_type=refresh_token`, client credentials и сохранённый refresh token. Успех содержит access token и `expires_in`; новый refresh token может отсутствовать. В таком случае сохраняется прежний, а при наличии нового пара обновляется атомарно. В отличие от текущего ChatGPT-модуля требовать обязательную ротацию нельзя. [Refresh CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/blob/dbe641f286a489ecb39e3c041c554371e6add864/internal/runtime/executor/antigravity_executor_auth.go), [Google offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline).

Предложение для ainep: один аккаунт и отдельный lock на Gemini; refresh по запросу за 60 секунд до expiry, без daemon и повторов генерации. Временная ошибка не портит прежний файл, terminal OAuth error возвращает состояние требуемого повторного входа. Ответы endpoint ограничены по размеру; текст OAuth-ошибок, токены и URL не попадают в логи.

Локальный logout и отзыв разрешения Google — разные результаты. Вариант удалённого logout — фиксированный Google revocation endpoint; точный эффект на общий grant встроенного клиента и другие сессии следует проверить до включения remote revoke по умолчанию. Обещать, что отзыв затронет только ainep, нельзя.

## 3. Проект, подписка, каталог

Кандидат основного origin для личной Antigravity-сессии — `https://daily-cloudcode-pa.googleapis.com`. Актуальные opencode и CLIProxyAPI выбирают его; строка есть в официальном CLI. В бинарнике присутствует и `https://cloudcode-pa.googleapis.com`, но это не доказывает взаимозаменяемость квот. Автоматический fallback между daily/production/sandbox для ainep не предлагается. [Адреса opencode](https://github.com/NoeFabris/opencode-antigravity-auth/blob/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de/src/constants.ts).

Последовательность в адаптерах:

1. `POST /v1internal:loadCodeAssist` с OAuth и `{"metadata":{"ideType":"ANTIGRAVITY"}}`.
2. Прочитать `cloudaicompanionProject`: встречается строка или объект с `id`. Отдельно прочитать сведения о tier; само наличие access token не доказывает подписку или доступ к генерации.
3. При отсутствии проекта существует `POST /v1internal:onboardUser` с `tier_id` и отдельной snake_case metadata. Ответ может быть незавершённой операцией. Это изменяющая состояние операция, которую не следует незаметно вызывать из `status`. Для первого модуля её автоматическое включение не согласовано.
4. `POST /v1internal:fetchAvailableModels`, обычно с `{"project":"..."}`. Ответ содержит account-specific каталог `models` и, по изученным адаптерам, `quotaInfo.remainingFraction/resetTime`.

Project и служебный origin определяет сервер. Подставлять чужой/выдуманный project при отсутствии результата discovery нельзя. Каталог моделей не фиксируется по рекламным названиям или суффиксам: берутся реальные backend IDs доступного аккаунту каталога. [Проект](https://github.com/NoeFabris/opencode-antigravity-auth/blob/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de/src/plugin/project.ts), [Каталог/квоты](https://github.com/NoeFabris/opencode-antigravity-auth/blob/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de/src/plugin/quota.ts).

В бинарнике и исходниках найдены AI Credits, в том числе `enabledCreditTypes`/`GOOGLE_ONE_AI`. Их расход — отдельный механизм. Для задачи работы в пределах подписки автоматическое включение credits, pay-as-you-go или смена аккаунта не предлагаются. [Credits CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/blob/dbe641f286a489ecb39e3c041c554371e6add864/internal/runtime/executor/antigravity_executor_credits.go).

## 4. Запросы генерации

В изученных адаптерах используются:

| Операция | Метод и путь |
| --- | --- |
| Обычный ответ | `POST /v1internal:generateContent` |
| Streaming | `POST /v1internal:streamGenerateContent?alt=sse` |

Схематическая обёртка, не окончательная wire-схема:

```json
{
  "project": "<discovered-project>",
  "model": "<account-model-id>",
  "request": {
    "contents": [{"role": "user", "parts": [{"text": "Hello"}]}]
  },
  "userAgent": "antigravity",
  "requestType": "agent",
  "requestId": "<generated-id>"
}
```

Внутреннее содержимое близко к Gemini GenerateContent: `contents/parts`, `systemInstruction`, `generationConfig`, `tools`, `toolConfig`; имеются image data, function call/result и `thoughtSignature`. Это не OpenAI Responses API. [Официальный формат Gemini](https://ai.google.dev/api/generate-content), [Построение запроса opencode](https://github.com/NoeFabris/opencode-antigravity-auth/blob/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de/src/plugin/request.ts).

В свежем CLIProxyAPI обёртка сложнее: `request.sessionId`, labels для cascade/trajectory/model enum и коррелированные request IDs. В opencode часть идентификаторов строится иначе. Считать все эти поля обязательными только по исходнику одного адаптера нельзя. Точная необходимость меток, срок их жизни и формат session для текущего backend остаются открытыми. [Agent envelope](https://github.com/router-for-me/CLIProxyAPI/blob/dbe641f286a489ecb39e3c041c554371e6add864/internal/runtime/executor/helps/antigravity_agent_envelope.go).

Адаптеры задают заголовок User-Agent текущей версии Hub; в некоторых управляющих вызовах добавляется X-Goog-Api-Client. Названия/версии CLI и Hub различаются. Наличие идентичных HTTP-заголовков не означает идентичный TLS/HTTP transport Bun и Google-клиента и не доказывает принятие запроса сервером. Чужие готовые prompt rewriting, подстановка проекта, исправление/выдумывание signatures и изменение tool JSON не совместимы с текущими инвариантами ainep и не предлагаются как часть переноса.

## 5. Ответы, streaming, tools и reasoning

Встречается внешний объект `{"response":{"candidates":[...],"usageMetadata":{...}}}` с дополнительной служебной информацией. Для Gemini-совместимого внешнего API надо выделять `response`, а не отдавать весь объект клиенту. SSE несёт такие JSON-объекты в `data:`. [Stream transformer](https://github.com/NoeFabris/opencode-antigravity-auth/blob/821f824440b2b7c9ffe96bbdfad9d5cdead2f1de/src/plugin/core/streaming/transformer.ts), [Независимая распаковка](https://github.com/lbjlaq/Antigravity-Manager/blob/148838519e12b2f27aec227a4e789e9bacde2f49/src-tauri/src/proxy/mappers/gemini/streaming.rs).

Будущий адаптер должен обрабатывать целые SSE events с ограничением размера, разрывами UTF-8/chunk/CRLF, backpressure, отменой клиента и существующим общим deadline. Нельзя считать EOF доказательством успешно законченной генерации или придумывать OpenAI `[DONE]`. Точное terminal-поведение и delta/cumulative семантика отдельных reasoning chunks на настоящем аккаунте не проверены.

`thoughtSignature`, части истории и пары functionCall/functionResponse нужно сохранять и возвращать в следующие ходы без выдуманных значений и скрытого удаления. Необходимы самостоятельные проверки текста, изображения, tool round trip, reasoning/signature round trip и прерывания потока. Доступность функции у публичного Gemini API не доказывает её доступность на конкретной модели Antigravity.

## 6. Что потребуется изменить в ainep

Сейчас `Provider.prepareRequest` возвращает только Headers или ProviderError; proxy сам отправляет принятые байты на фиксированный upstreamPath и напрямую передаёт ответ. Gemini с серверным project требует как минимум сборки обёртки запроса и обработки JSON/SSE ответа. Поэтому это отдельное расширение Provider/proxy, а не один новый файл с заголовками.

При сборке внешней обёртки можно сохранить исходный проверенный request как байты, сериализовав только серверные поля. Полная операция `JSON.parse → JSON.stringify` принятого тела нарушит текущее побайтное сохранение и может изменить числовые литералы. Если backend требует внедрять labels/sessionId внутрь request, нужен явный контракт на расположение и изменение этих полей. Аналогично, выделение response должно учитывать точность значений. Решение пока не реализуется.

Кандидат внешнего API — нативный формат Gemini под `/gemini` с собственной Bearer-авторизацией ainep; точные маршруты, запрос/ответ, совместимость SDK и служебные идентификаторы пока не согласованы. Project, OAuth, origin, credentials и применение credits не выбираются HTTP-клиентом. Схемы протокольных объектов остаются закрытыми, с отдельными тестами инструментов/JSON Schema как пользовательских данных. Для внешнего входа остаётся тот же `https://ainep.utftu.com:443`.

## 7. Предложение следующего модуля: только авторизация

Это проект контракта, а не запись о реализации:

- `ainep login gemini`, `status gemini`, `logout gemini`; GATEWAY_TOKEN этим командам не нужен.
- Папка `${AINEP_AUTH_DIR}/gemini`, по умолчанию `~/apps/ainep/gemini`; папка 0700, файлы 0600, owner/type/symlink/hardlink проверки, атомарная запись и отдельный session.lock. На ceph это подкаталог уже подключённого `/data`; credentials ChatGPT не меняются.
- `startGeminiLogin`, `getGeminiAccessToken`, `getGeminiStatus`, `logoutGemini`; программный fetch для локального mock. Фиксированные Google endpoints и кандидаты OAuth-параметров из исследования; scope/redirect должны быть окончательно закреплены перед реализацией.
- Локальная сохранённая сессия и подтверждённый доступ к Antigravity показываются разными состояниями. `status` не запускает onboarding/генерацию. Успешная авторизация сохраняется только после проверки ответа и привязки к account identity.
- Refresh допускает отсутствие нового refresh token. Одновременные операции отклоняются под lock. Отмена и сигналы освобождают callback/lock; аварийный lock автоматически не удаляется.
- Локальный logout обязателен; remote revoke и его влияние на официальный клиент уточняются отдельно.
- Все тесты с искусственными credentials и локальными endpoint fixtures; настоящий вход/refresh только отдельным ручным действием владельца. Нет чтения чужого хранилища или запуска CLI с настоящим аккаунтом.

Перед написанием этого модуля нужно окончательно выбрать redirect, scopes, способ проверки identity и семантику logout. HTTP-провайдер, модельный каталог для клиентов, streaming и расширение Provider следуют отдельным согласованным модулем.

## 8. Границы подтверждения

Не проверены: реальный OAuth callback, granted scopes, token binding/DPoP, refresh, права проекта/подписки, текущая обязательность labels/идентификаторов, принятие Bun fetch, перечень моделей, inference и streaming. Статические строки бинарника не показывают активную ветку авторизации и не доказывают обязательность параметра. Следующий реальный опыт следует разделить на вход → discovery → одну короткую генерацию, без автоматического повторения при ошибках.

Google сообщил о прекращении доступа личных подписок через Gemini CLI с 18 июня 2026 и переходе на Antigravity. На старые страницы Gemini CLI нельзя опираться как на актуальный контракт личной подписки. [Объявление Google](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/).

Риск условий сервиса не устранён исследованием: Google прямо относит доступ сторонних приложений по Antigravity OAuth к нарушению; headless-обёртка также не объявлена разрешённым способом для consumer-планов. В исследовании нет обещания предотвращения блокировки и нет доказанной схемы «неотличимого клиента». [Условия, п. 6](https://antigravity.google/terms), [FAQ](https://antigravity.google/docs/faq).
