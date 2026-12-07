// Прохождение антибот-проверки Anubis (https://github.com/TecharoHQ/anubis),
// которой zakupki.gov.ru с декабря 2026 закрыл весь сайт, включая RSS.
//
// Anubis отдаёт вместо ленты HTML-страницу с задачей proof-of-work: найти
// целое nonce, при котором hex(SHA-256(randomData + nonce)) начинается с
// `difficulty` нулей. Браузер решает её своим JS; расширение делает то же
// самое здесь и отдаёт ответ на /api/pass-challenge — ровно то, что сделала
// бы открытая вкладка. Это не обход: сервер получает настоящую работу.
//
// Модуль без DOM и без chrome.* — работает и в service worker, и в Node-тестах.

import { H0, compress, toHex } from "./sha256.js";

export { sha256Hex } from "./sha256.js";

export class AnubisError extends Error {}

// Выше 6 браузер пользователя считал бы задачу минутами; такую сложность
// портал включает против ботов, и молча жечь CPU в фоне мы не будем.
export const MAX_DIFFICULTY = 6;
// Подбор синхронный и держит service worker, поэтому ограничен по времени.
// На ~1 млн хешей/с сложность 5 решается в среднем за секунду, 6 — за ~17 с.
export const SOLVE_TIME_LIMIT_MS = 25000;

const PASS_PATH = "/.within.website/x/cmd/anubis/api/pass-challenge";

function scriptJson(html, id) {
  const re = new RegExp(
    `<script\\b[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)</script>`,
    "i"
  );
  const m = re.exec(html);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]);
  } catch {
    throw new AnubisError("Не удалось прочитать антибот-проверку портала (повреждённые данные)");
  }
}

// Только начало ответа: настоящая лента бывает в сотни КБ, а признак
// страницы Anubis стоит в <head>. И только не XML: лента, у которой в первой
// записи процитирована разметка проверки (CDATA в описании закупки), начинается
// с пролога или корневого элемента ленты, а страница Anubis — с HTML.
// \s в JS включает и BOM (U+FEFF), отдельно его учитывать не нужно.
// Комментарии перед корнем ленты допустимы и тоже пропускаются.
const XML_START = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:\?xml|rss[\s>]|feed[\s>]|rdf:RDF[\s>])/i;

export function isAnubisPage(text) {
  if (!text || XML_START.test(text.slice(0, 4096))) return false;
  const head = text.slice(0, 16384);
  return /<script\b[^>]*\bid=["']anubis_challenge["']/i.test(head);
}

export function parseChallenge(html) {
  const data = scriptJson(html, "anubis_challenge");
  if (!data || !data.challenge || !data.rules) {
    throw new AnubisError("Не удалось прочитать антибот-проверку портала");
  }
  const { challenge, rules } = data;
  const algorithm = String(rules.algorithm || challenge.method || "");
  if (algorithm !== "fast" && algorithm !== "slow") {
    throw new AnubisError(
      `Портал включил антибот-проверку нового типа («${algorithm}»), расширение пока её не умеет`
    );
  }
  const difficulty = rules.difficulty;
  if (!Number.isInteger(difficulty) || difficulty < 0) {
    throw new AnubisError("Не удалось прочитать антибот-проверку портала (сложность)");
  }
  if (difficulty > MAX_DIFFICULTY) {
    throw new AnubisError(
      `Портал включил слишком сложную антибот-проверку (${difficulty}), расширение не будет её решать в фоне`
    );
  }
  if (typeof challenge.id !== "string" || !challenge.id ||
      typeof challenge.randomData !== "string" || !challenge.randomData) {
    throw new AnubisError("Не удалось прочитать антибот-проверку портала (нет задачи)");
  }
  let basePrefix = scriptJson(html, "anubis_base_prefix");
  if (typeof basePrefix !== "string") basePrefix = "";
  return { id: challenge.id, randomData: challenge.randomData, difficulty, basePrefix };
}

// Ищет nonce. Полные 64-байтовые блоки randomData сжимаются один раз
// (midstate), на каждый nonce досчитывается только хвост — это в 2–3 раза
// быстрее наивного хеширования строки целиком.
export function solveChallenge(
  { randomData, difficulty },
  { timeLimitMs = SOLVE_TIME_LIMIT_MS, deadline, maxIterations = Infinity } = {}
) {
  // deadline — общий срок на все попытки одной ленты (см. anubis-flow.js);
  // без него лимит считается от начала этого подбора.
  const until = deadline === undefined ? Date.now() + timeLimitMs : deadline;
  if (Date.now() >= until) throw new AnubisError("Не удалось решить антибот-проверку портала за разумное время");
  for (let i = 0; i < randomData.length; i++) {
    if (randomData.charCodeAt(i) > 0x7f) throw new AnubisError("Антибот-проверка портала: неожиданные данные");
  }
  const fullLen = randomData.length & ~63;
  const mid = new Int32Array(H0);
  const prefixBytes = new Uint8Array(fullLen);
  for (let i = 0; i < fullLen; i++) prefixBytes[i] = randomData.charCodeAt(i);
  for (let off = 0; off < fullLen; off += 64) compress(mid, prefixBytes, off);
  const tail = randomData.slice(fullLen);

  const buf = new Uint8Array(192);
  const state = new Int32Array(8);
  // Сложность в полубайтах: проверяем старшие биты первых слов хеша напрямую.
  const fullWords = difficulty >> 3;
  const restBits = (difficulty & 7) * 4;

  for (let nonce = 0; nonce < maxIterations; nonce++) {
    if ((nonce & 0xfff) === 0xfff && Date.now() > until) break;
    const msg = tail + nonce;
    const len = msg.length;
    const blocks = ((len + 8) >> 6) + 1;
    const end = blocks * 64;
    buf.fill(0, 0, end);
    for (let i = 0; i < len; i++) buf[i] = msg.charCodeAt(i);
    buf[len] = 0x80;
    const bits = (fullLen + len) * 8;
    buf[end - 4] = (bits >>> 24) & 0xff; buf[end - 3] = (bits >>> 16) & 0xff;
    buf[end - 2] = (bits >>> 8) & 0xff; buf[end - 1] = bits & 0xff;
    state.set(mid);
    for (let off = 0; off < end; off += 64) compress(state, buf, off);

    let ok = true;
    for (let w = 0; w < fullWords; w++) if (state[w] !== 0) { ok = false; break; }
    if (ok && restBits && state[fullWords] >>> (32 - restBits) !== 0) ok = false;
    if (ok) return { nonce, hash: toHex(state) };
  }
  throw new AnubisError("Не удалось решить антибот-проверку портала за разумное время");
}

// URL ответа на задачу. Строится от адреса, с которого пришла страница
// проверки (после всех переходов), а не от ссылки из настроек: задачу выдал
// именно этот хост, ему и отвечаем. basePrefix приходит со страницы; адрес,
// который он уводит на другой хост (абсолютный или «//host»), отвергается.
// redir — тот же адрес: туда сервер перенаправит после проверки.
export function buildPassUrl(pageUrl, challenge, solution, elapsedMs) {
  const page = new URL(pageUrl);
  const u = new URL(challenge.basePrefix + PASS_PATH, page);
  // Ещё и путь: префикс с «?» или «#» увёл бы pass-challenge в query/фрагмент.
  if (u.origin !== page.origin || !u.pathname.endsWith(PASS_PATH) || u.search || u.hash) {
    throw new AnubisError("Антибот-проверка портала ведёт на другой адрес — расширение не будет отвечать");
  }
  u.searchParams.set("id", challenge.id);
  u.searchParams.set("response", solution.hash);
  u.searchParams.set("nonce", String(solution.nonce));
  u.searchParams.set("redir", page.href);
  u.searchParams.set("elapsedTime", String(Math.max(0, Math.round(elapsedMs))));
  return u.toString();
}
