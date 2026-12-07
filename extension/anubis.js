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
// страницы Anubis стоит в <head>. Ленту, где строка встретится в описании
// закупки, так не спутать — там она будет далеко за первыми килобайтами,
// и к тому же внутри XML, а не в теге <script id=…>.
export function isAnubisPage(text) {
  if (!text) return false;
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
  const difficulty = Number(rules.difficulty);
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

// ---- SHA-256 на чистом JS ------------------------------------------------
// crypto.subtle асинхронен и на миллион коротких хешей в разы медленнее.
// Вход — только ASCII (hex + цифры), поэтому байт = код символа.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const W = new Uint32Array(64);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

// Сжимает 64-байтовый блок bytes[off..off+63] в state (на месте).
function compress(state, bytes, off) {
  for (let i = 0; i < 16; i++) {
    const j = off + i * 4;
    W[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
  }
  for (let i = 16; i < 64; i++) {
    const a = W[i - 15], b = W[i - 2];
    const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
    const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
  }
  let [a, b, c, d, e, f, g, h] = state;
  for (let i = 0; i < 64; i++) {
    const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0] = (state[0] + a) | 0; state[1] = (state[1] + b) | 0;
  state[2] = (state[2] + c) | 0; state[3] = (state[3] + d) | 0;
  state[4] = (state[4] + e) | 0; state[5] = (state[5] + f) | 0;
  state[6] = (state[6] + g) | 0; state[7] = (state[7] + h) | 0;
}

const toHex = (state) => Array.from(state, (w) => (w >>> 0).toString(16).padStart(8, "0")).join("");

// Полный SHA-256 ASCII-строки, hex. Экспортирован для тестов.
export function sha256Hex(str) {
  const state = new Int32Array(H0);
  const total = str.length;
  const padded = new Uint8Array((((total + 8) >> 6) + 1) * 64);
  for (let i = 0; i < total; i++) padded[i] = str.charCodeAt(i);
  padded[total] = 0x80;
  const bits = total * 8;
  const end = padded.length;
  padded[end - 4] = (bits >>> 24) & 0xff; padded[end - 3] = (bits >>> 16) & 0xff;
  padded[end - 2] = (bits >>> 8) & 0xff; padded[end - 1] = bits & 0xff;
  padded[end - 5] = Math.floor(bits / 2 ** 32) & 0xff;
  for (let off = 0; off < end; off += 64) compress(state, padded, off);
  return toHex(state);
}

// Ищет nonce. Полные 64-байтовые блоки randomData сжимаются один раз
// (midstate), на каждый nonce досчитывается только хвост — это в 2–3 раза
// быстрее наивного хеширования строки целиком.
export function solveChallenge(
  { randomData, difficulty },
  { timeLimitMs = SOLVE_TIME_LIMIT_MS, maxIterations = Infinity } = {}
) {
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

  const deadline = Date.now() + timeLimitMs;
  for (let nonce = 0; nonce < maxIterations; nonce++) {
    if ((nonce & 0xffff) === 0xffff && Date.now() > deadline) break;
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

// URL ответа на задачу. Строится от адреса ленты: тот же хост, а redir —
// сама лента, поэтому сервер после проверки перенаправит прямо на неё.
export function buildPassUrl(feedUrl, challenge, solution, elapsedMs) {
  const u = new URL(challenge.basePrefix + PASS_PATH, feedUrl);
  u.searchParams.set("id", challenge.id);
  u.searchParams.set("response", solution.hash);
  u.searchParams.set("nonce", String(solution.nonce));
  u.searchParams.set("redir", feedUrl);
  u.searchParams.set("elapsedTime", String(Math.max(0, Math.round(elapsedMs))));
  return u.toString();
}
