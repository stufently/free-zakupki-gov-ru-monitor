// Получение ленты через антибот-проверку Anubis: какие запросы, в каком
// порядке и с какими credentials. Сеть сюда передаётся параметром (fetcher),
// поэтому порядок проверяется тестами без браузера (tests/run.mjs).
//
// fetcher(url, { credentials, redirect }) →
//   { text, url }            — тело ответа и финальный адрес после переходов;
//   { text: null, url }      — redirect: "manual" и сервер ответил переходом;
//   исключение с .status     — HTTP-ошибка (HttpError в background.js).

import {
  isAnubisPage,
  parseChallenge,
  solveChallenge,
  buildPassUrl,
  AnubisError,
  SOLVE_TIME_LIMIT_MS,
} from "./anubis.js";

// Сколько раз отвечать на задачу за одну проверку ленты.
export const ANUBIS_ATTEMPTS = 4;

// Лента публичная, cookie для неё не нужны: пользователь может быть
// авторизован на портале, и его сессия не должна уходить с фоновой проверкой.
const ANONYMOUS = { credentials: "omit", redirect: "follow" };
// С cookie — только после того, как портал показал проверку. Задача привязана
// к cookie, которую сервер ставит вместе со страницей проверки (при "omit"
// браузер её не сохраняет, и ответ отвергается с 500), а после ответа сервер
// ставит cookie допуска (~5 минут). Побочный эффект — уходят и прочие cookie
// zakupki.gov.ru из браузера. Сами cookie расширение не читает и не хранит.
// Переходы здесь разрешены: без них закрылись бы внутренние переходы портала.
// Уход с портала fetchPortalText ловит по resp.url, но запрос по адресу из
// редиректа браузер уже отправит — это возможно, только если сам портал
// начнёт перенаправлять ленту наружу (см. docs/privacy-policy.md).
const WITH_COOKIES = { ...ANONYMOUS, credentials: "include" };
// Ответ на задачу — без перехода. Сервер отвечает 302 на ленту и ставит cookie
// допуска; cookie сохраняется и без перехода, а за лентой мы идём сами.
// Так ответ с cookie не уйдёт по редиректу никуда, кроме портала.
const ANSWER = { credentials: "include", redirect: "manual" };

const isServerError = (e) => !!e && typeof e.status === "number" && e.status >= 500;
const notAccepted = () =>
  new AnubisError("Портал не принял антибот-проверку. Попробуйте позже или откройте zakupki.gov.ru в браузере.");

export async function fetchWithAnubis(url, fetcher, opts = {}) {
  const { attempts = ANUBIS_ATTEMPTS, timeBudgetMs = SOLVE_TIME_LIMIT_MS, now = Date.now, solve = solveChallenge } = opts;

  const first = await fetcher(url, ANONYMOUS);
  if (!isAnubisPage(first.text)) return first.text;

  // Подбор синхронный и держит service worker: срок общий на все попытки,
  // иначе повторы 5xx умножали бы его на число попыток.
  const deadline = now() + timeBudgetMs;

  // Сначала снова за лентой, уже с cookie: если допуск с прошлой проверки ещё
  // действует, портал сразу отдаст ленту. Иначе выдаст свежую задачу.
  let page = await fetcher(url, WITH_COOKIES);
  for (let attempt = 1; isAnubisPage(page.text); attempt++) {
    const challenge = parseChallenge(page.text);
    const started = now();
    const solution = solve(challenge, { deadline });
    const answerUrl = buildPassUrl(page.url || url, challenge, solution, now() - started);

    let answer;
    try {
      answer = await fetcher(answerUrl, ANSWER);
    } catch (e) {
      // У портала несколько экземпляров Anubis без общего хранилища задач:
      // задачу выдаёт один, ответ может попасть на другой, и тот отвечает 500
      // «store: key not found» (проверено 07.12.2026). Новый круг — новая задача.
      if (!isServerError(e)) throw e;
      if (attempt >= attempts) {
        throw new AnubisError(`Антибот-проверка портала дала сбой (${e.message}). Попробуйте позже.`);
      }
      page = await fetcher(url, WITH_COOKIES);
      continue;
    }
    if (answer.text != null && isAnubisPage(answer.text)) throw notAccepted();

    // Ответ принят — лента должна прийти. Снова проверка — повтор бесполезен.
    page = await fetcher(url, WITH_COOKIES);
    if (isAnubisPage(page.text)) throw notAccepted();
  }
  return page.text;
}
