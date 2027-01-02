# AGENTS.md

Chrome-расширение (MV3): следит за RSS-лентами поиска zakupki.gov.ru и
уведомляет о новых закупках. Без сервера, без сборки — `extension/` грузится как есть.

## Структура

- `extension/background.js` — service worker: расписание (`chrome.alarms`),
  загрузка лент (`fetchFeedText` → `fetchWithAnubis` → `fetchPortalText`), уведомления, badge.
  **DOM API в SW нет**: разбор XML — в offscreen-документе.
- `extension/offscreen.{html,js}` + `extension/rss.js` — парсер RSS/Atom/RDF на `DOMParser`.
- `extension/anubis.js` — прохождение антибот-проверки Anubis портала
  (с 12.2026): распознать страницу, решить proof-of-work (SHA-256 на чистом JS),
  построить адрес `pass-challenge` (только на хост страницы проверки).
  SHA-256 — в `extension/sha256.js`. Без DOM и chrome.* — тестируется в Node.
- `extension/anubis-flow.js` — порядок запросов и выбор credentials/redirect
  (сеть передаётся параметром, сценарии — в `run.mjs`).
- `extension/errors.js` — классы ошибок загрузки и `describeError`.
- `extension/storage.js` — `chrome.storage.local`, `isAllowedFeedUrl` (только https://zakupki.gov.ru и поддомены),
  «Недавние» (`mergeRecent`: лимит на ленту + общий, скрытые; непоместившиеся непрочитанные — `droppedTotal`/`droppedDismissed`) и скрытые закупки (`hiddenIds`).
- `extension/preview.js` — короткие поля закупки из description для подсказки в popup (чистые функции).
- `extension/{popup,options}.*` — интерфейс; `_locales/` — строки манифеста.
- `tests/` — `run.mjs` (парсер, Anubis, допуск адресов, подсказка, «Недавние» и скрытие), `check-sw.mjs`
  (гард: нет DOM в SW, credentials/redirect, isAllowedFeedUrl до fetch), `cws-deploy.test.mjs`
  (скрипт выкладки против мока Store), `*-live.cjs` (живой портал, нужен доступ из РФ).
- `scripts/` — сборка иконок/промо/скриншотов, `cws-deploy.sh` (выкладка в Store).
- `docs/` — политика конфиденциальности, материалы Chrome Web Store.

## Инварианты

- Лента запрашивается с `credentials: "omit"`. `"include"` — только после того,
  как портал ответил страницей Anubis (повтор за лентой и ответ на задачу;
  ответ — с `redirect: "manual"`). Значения задаёт только `anubis-flow.js`.
  Держит `check-sw.mjs`; обещано в `docs/privacy-policy.md` — меняешь поведение,
  меняй и политику.
- Адрес проверяется `isAllowedFeedUrl` до запроса и по `resp.url` после редиректов.
- Anubis у портала: несколько экземпляров без общего хранилища задач → 500
  `store: key not found` на ответе бывает штатно, отсюда до 4 кругов. Портал
  отвечает 404 на не-браузерный User-Agent (curl), с браузерным — лента.

## Тесты (только Docker)

```bash
docker run --rm --user 1002:1002 -e HOME=/tmp -v "$PWD":/w -w /w/tests node:24-slim \
  sh -c 'npm ci --silent && node run.mjs && node check-sw.mjs'
```

`cws-deploy.test.mjs` требует `curl` и `jq` (в CI есть, в `node:*-slim` нет).

Живые тесты: SOCKS через российский хост (`ssh -f -N -D 127.0.0.1:18089 <хост>`),
затем по шапке `tests/e2e-live.cjs` с `--network host`
и `PROXY_SERVER=socks5://127.0.0.1:18089`.

## Релиз

Bump `version` в `extension/manifest.json` → CI (`release.yml`) собирает ZIP,
GitHub Release и выкладку в Chrome Web Store. Ручных тегов не нужно.
Изменения — в `CHANGELOG.md`, статус работ — в `TASKS.md`.
