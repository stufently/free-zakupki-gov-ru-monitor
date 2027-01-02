// Простой раннер для парсера. Запуск: docker run --rm -v $PWD:/w -w /w node:20-slim node tests/run.mjs
// Использует @xmldom/xmldom для эмуляции DOMParser в Node (в браузере он нативный).

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DOMParser } from "@xmldom/xmldom";

// Полифил DOMParser в global для импорта rss.js без правок.
globalThis.DOMParser = DOMParser;

const here = dirname(fileURLToPath(import.meta.url));
const { parseFeed } = await import(join(here, "..", "extension", "rss.js"));

let pass = 0;
let fail = 0;
const fails = [];

function assert(cond, msg) {
  if (cond) {
    pass++;
  } else {
    fail++;
    fails.push(msg);
  }
}

function fixture(name) {
  return readFileSync(join(here, "fixtures", name), "utf8");
}

// --- Test 1: RSS 2.0 базовый
{
  const feed = parseFeed(fixture("rss2-basic.xml"));
  assert(feed.channelTitle === "Тестовый фид", "rss2 channel title");
  assert(feed.items.length === 2, `rss2 items count = ${feed.items.length}`);
  assert(feed.items[0].id === "guid-1", "rss2 first guid");
  assert(feed.items[0].title === "Закупка 1", "rss2 first title");
  assert(feed.items[0].link === "https://zakupki.gov.ru/foo/1", "rss2 first link");
  assert(feed.items[0].pubDate === "Fri, 01 May 2026 10:00:00 +0300", "rss2 first pubDate");
}

// --- Test 2: Atom + alternate link + dc:date
{
  const feed = parseFeed(fixture("atom-with-dc-date.xml"));
  assert(feed.channelTitle === "Atom feed", "atom channel title");
  assert(feed.items.length === 1, `atom items count = ${feed.items.length}`);
  assert(feed.items[0].link === "https://example.com/alt", `atom alternate link = ${feed.items[0].link}`);
  assert(feed.items[0].pubDate.startsWith("2026-05-01"), `atom uses dc:date when no updated, got: ${feed.items[0].pubDate}`);
}

// --- Test 3: HTML entities в description
{
  const feed = parseFeed(fixture("rss2-entities.xml"));
  const desc = feed.items[0].description;
  assert(!/&amp;|&lt;|&gt;|&nbsp;/.test(desc), `entities decoded: ${desc}`);
  assert(desc.includes("Закупка №42"), `nbsp/entity decoded text: ${desc}`);
}

// --- Test 4: RSS с dc:date вместо pubDate
{
  const feed = parseFeed(fixture("rss2-dc-date.xml"));
  assert(feed.items[0].pubDate === "2026-04-30T12:00:00Z", `dc:date used: ${feed.items[0].pubDate}`);
}

// --- Test 5: Невалидный XML — пустой ввод
// (Полноценная проверка <parsererror> работает только в браузерном DOMParser;
// xmldom печатает warnings вместо исключений. Поэтому проверяем только пустой ввод.)
{
  let threw = false;
  try {
    parseFeed("");
  } catch (e) {
    threw = true;
  }
  assert(threw, "throws on empty input");
}

// --- Test 6: относительные <link> разворачиваются относительно URL фида.
// До 0.2.0 такая ссылка уезжала в chrome.tabs.create как есть и не открывалась.
{
  const base = "https://zakupki.gov.ru/epz/order/extendedsearch/rss.html?searchString=охрана";
  const feed = parseFeed(fixture("rss2-relative-link.xml"), base);
  assert(
    feed.items[0].link === "https://zakupki.gov.ru/epz/order/notice/view.html?regNumber=0173100007725000123",
    `relative link resolved: ${feed.items[0].link}`
  );
  assert(
    feed.items[1].link === "https://zakupki.gov.ru/epz/order/notice/view.html?regNumber=999",
    `absolute link untouched: ${feed.items[1].link}`
  );
}

// --- Test 7: HTML вместо RSS должен падать с внятной ошибкой, а не давать items=[].
// Молчаливый items=[] помечал ленту инициализированной, и уведомления не приходили никогда.
{
  let msg = "";
  try {
    parseFeed(fixture("html-error-page.xml"));
  } catch (e) {
    msg = String(e.message);
  }
  assert(/HTML/i.test(msg), `HTML page rejected with clear message, got: ${msg}`);
}

// --- Test 8: XML с чужим корнем — тоже ошибка, а не пустая лента
{
  let msg = "";
  try {
    parseFeed(fixture("not-a-feed.xml"));
  } catch (e) {
    msg = String(e.message);
  }
  assert(/RSS|Atom/i.test(msg), `non-feed XML rejected, got: ${msg}`);
}

// --- Test 9: валидный RSS без записей — это НЕ ошибка,
// и заголовок канала берётся из channel, а не из первой записи
{
  const feed = parseFeed(fixture("rss2-empty-channel.xml"));
  assert(feed.items.length === 0, `empty channel yields 0 items, got ${feed.items.length}`);
  assert(feed.channelTitle === "Пустая лента", `channel title from channel: ${feed.channelTitle}`);
}

// --- Test 10: в RSS-фиде разбираются только <item>; <entry> игнорируется.
// Раньше обе ветки выполнялись всегда и могли давать фантомные записи.
{
  const feed = parseFeed(fixture("rss2-with-stray-entry.xml"));
  assert(feed.items.length === 1, `RSS parses only <item>, got ${feed.items.length}`);
  assert(feed.items[0].id === "real-1", `real item kept: ${feed.items[0].id}`);
  assert(
    !feed.items.some((i) => i.id === "phantom-1"),
    "stray <atom:entry> is not treated as an item"
  );
  assert(
    feed.channelTitle === "RSS с посторонним entry",
    `channel title not confused by atom:link: ${feed.channelTitle}`
  );
}

// --- Test 11: заголовок канала не подменяется заголовком первой записи
{
  const feed = parseFeed(fixture("rss2-basic.xml"));
  assert(feed.channelTitle === "Тестовый фид", `channel title stable: ${feed.channelTitle}`);
  assert(feed.channelTitle !== feed.items[0].title, "channel title != first item title");
}

// --- Test 12: НАСТОЯЩАЯ HTML-страница (невалидная как XML) тоже распознаётся.
// Предыдущая фикстура была намеренно XML-корректной и не проверяла главный случай:
// у реального HTML5 незакрытые <meta>/<br>/<img>, и DOMParser отдал бы
// бесполезное «Невалидный XML» вместо понятного объяснения.
{
  let msg = "";
  try {
    parseFeed(fixture("html-real-page.html.xml"));
  } catch (e) {
    msg = String(e.message);
  }
  assert(/HTML-страницу/i.test(msg), `real HTML5 page detected before XML parsing, got: ${msg}`);
}

// --- Test 13: <item>, вложенный в содержимое записи, не становится отдельной записью.
// getElementsByTagName обходит всё поддерево, поэтому обход переведён на прямых потомков.
{
  const feed = parseFeed(fixture("rss2-nested-item.xml"));
  assert(feed.items.length === 1, `nested <item> ignored, got ${feed.items.length} items`);
  assert(feed.items[0].id === "real-1", `outer item kept: ${feed.items[0].id}`);
  assert(!feed.items.some((i) => i.id === "phantom-1"), "nested item is not a separate entry");
}

// --- Test 14: RSS 1.0 (RDF), где item лежат рядом с channel, а не внутри него
{
  const feed = parseFeed(fixture("rdf-rss1.xml"));
  assert(feed.channelTitle === "Лента RSS 1.0", `rdf channel title: ${feed.channelTitle}`);
  assert(feed.items.length === 1, `rdf items count = ${feed.items.length}`);
  assert(feed.items[0].title === "Закупка из RDF-ленты", `rdf item title: ${feed.items[0].title}`);
  assert(feed.items[0].pubDate === "2026-07-20T09:00:00Z", `rdf dc:date: ${feed.items[0].pubDate}`);
}

// --- Test 15: лента без XML-пролога, у которой в описании встречается <html>,
// не должна отвергаться как HTML-страница
{
  const feed = parseFeed(fixture("rss2-no-prolog-html-mention.xml"));
  assert(feed.items.length === 1, `feed without prolog still parsed, got ${feed.items.length}`);
  assert(feed.channelTitle === "Лента без XML-пролога", `channel title: ${feed.channelTitle}`);
}

// --- Test 16: РЕАЛЬНАЯ лента ЕИС (снята 29.07.2026 через российский прокси).
// До 0.2.0 парсер вообще не проверялся на живых данных — только на придуманных
// фикстурах, из-за чего отказ 0.1.0 прожил три месяца незамеченным.
{
  const base = "https://zakupki.gov.ru/epz/order/extendedsearch/rss.html?searchString=охрана";
  const feed = parseFeed(fixture("real-eis-rss.xml"), base);

  assert(feed.items.length === 5, `real feed items = ${feed.items.length}`);

  // В лентах ЕИС <guid> нет вообще, поэтому идентичность держится на <link>
  // с regNumber. Если это сломается, дедупликация начнёт слать дубли уведомлений.
  assert(
    feed.items.every((i) => i.id && i.id === i.link),
    "real feed: id falls back to <link> (no <guid> in EIS feeds)"
  );
  assert(
    feed.items.every((i) => /^https:\/\/zakupki\.gov\.ru\/.*regNumber=\d+/.test(i.link)),
    "real feed: every link is absolute and carries regNumber"
  );
  assert(
    new Set(feed.items.map((i) => i.id)).size === feed.items.length,
    "real feed: ids are unique — no dedup collisions"
  );
  assert(
    feed.items.every((i) => i.pubDate && !isNaN(new Date(i.pubDate).getTime())),
    "real feed: pubDate present and parseable"
  );
  // description приходит с двойным кодированием (&lt;b&gt;), после разбора
  // не должно остаться ни тегов, ни entity — иначе они полезут в уведомление.
  assert(
    feed.items.every((i) => !/<[a-z/]/i.test(i.description || "")),
    "real feed: no HTML tags left in description"
  );
  assert(
    feed.items.every((i) => !/&(lt|gt|amp|nbsp|quot);/.test(i.description || "")),
    "real feed: no leftover entities in description"
  );
  assert(
    feed.channelTitle === "Результаты поиска в реестре заказов и закупок",
    `real feed channel title: ${feed.channelTitle}`
  );
}

// ---- 17. Допуск адресов лент -------------------------------------------
// host_permissions чужой домен не блокируют: fetch туда уйдёт, ответ просто
// закроет CORS. Значит адрес из настроек — это то, что расширение реально
// пойдёт запрашивать, и фильтр должен быть настоящим.
{
  const { isAllowedFeedUrl } = await import(join(here, "..", "extension", "storage.js"));

  const allowed = [
    "https://zakupki.gov.ru/epz/order/extendedsearch/rss.html?searchString=охрана",
    "https://ZAKUPKI.GOV.RU/epz/order/extendedsearch/rss.html", // регистр хоста не важен
    "https://old.zakupki.gov.ru/feed.rss", // поддомен разрешён host_permissions
  ];
  for (const u of allowed) {
    assert(isAllowedFeedUrl(u) === true, `должен быть разрешён: ${u}`);
  }

  const denied = [
    "http://zakupki.gov.ru/feed.rss",           // только https
    "https://example.com/feed.rss",             // чужой сайт
    "https://zakupki.gov.ru.evil.com/feed.rss", // хост лишь начинается с нужного
    "https://evilzakupki.gov.ru/feed.rss",      // без точки перед доменом — другой хост
    "https://zakupki.gov.ru@evil.com/feed.rss", // нужный домен в userinfo, а не в хосте
    "https://zаkupki.gov.ru/feed.rss",          // кириллическая «а»: другой хост после punycode
    "https://user:pass@zakupki.gov.ru/feed.rss", // логин/пароль в адресе ленты не бывает
    "https://zakupki.gov.ru:444/feed.rss",      // нестандартный порт
    "javascript:alert(1)",                      // не URL ленты вовсе
    "не ссылка",
    "",
    null,
    undefined,
  ];
  for (const u of denied) {
    assert(isAllowedFeedUrl(u) === false, `должен быть запрещён: ${JSON.stringify(u)}`);
  }

  // Явный порт 443 — это и есть https по умолчанию, адрес остаётся тем же.
  assert(isAllowedFeedUrl("https://zakupki.gov.ru:443/feed.rss") === true, "порт 443 = обычный https");

  // Якорь не должен плодить «разные» ленты из одного адреса.
  const { feedKey } = await import(join(here, "..", "extension", "storage.js"));
  const base = "https://zakupki.gov.ru/epz/order/extendedsearch/rss.html?searchString=x";
  assert(
    feedKey({ url: base + "#a" }) === feedKey({ url: base + "#b" }),
    "адреса, различающиеся только якорем, должны давать один ключ ленты"
  );
  assert(feedKey({ url: base }) === feedKey({ url: base + "#a" }), "якорь не должен менять ключ ленты");
}

// ---- 18. Антибот-проверка Anubis ----------------------------------------
// С декабря 2026 портал отдаёт вместо ленты страницу Anubis с задачей
// proof-of-work. Фикстура — настоящая страница с zakupki.gov.ru (IP заменён).
{
  const { createHash } = await import("node:crypto");
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const A = await import(join(here, "..", "extension", "anubis.js"));
  const page = fixture("anubis-challenge.html");
  // Сообщение AnubisError; null — если исключения не было ИЛИ оно другого
  // класса (SyntaxError, TypeError): проверка «!== null» тогда честно падает.
  const throwsAnubis = (fn) => {
    try { fn(); } catch (e) { return e instanceof A.AnubisError ? e.message : null; }
    return null;
  };
  // Вызов, чьё исключение роняет одну проверку, а не весь прогон.
  const safe = (fn) => { try { return fn(); } catch { return undefined; } };
  assert(throwsAnubis(() => { throw new SyntaxError("x"); }) === null, "САМОПРОВЕРКА: чужое исключение не засчитывается");

  // SHA-256 на чистом JS — на всех длинах вокруг границ блока (55/56/64).
  let shaOk = true;
  for (let n = 0; n <= 200; n++) {
    const s = "0123456789abcdef".repeat(13).slice(0, n);
    if (A.sha256Hex(s) !== sha(s)) { shaOk = false; assert(false, `sha256Hex неверен на длине ${n}`); break; }
  }
  assert(shaOk, "sha256Hex совпадает с node:crypto");

  assert(A.isAnubisPage(page), "страница Anubis распознаётся");
  assert(!A.isAnubisPage(fixture("real-eis-rss.xml")), "настоящая лента не принимается за Anubis");
  assert(!A.isAnubisPage("<rss><channel><item><description>anubis_challenge</description></item></channel></rss>"),
    "слово в описании закупки — не страница Anubis");
  assert(!A.isAnubisPage(""), "пустой ответ — не Anubis");
  // Признак ищется только в начале ответа: разметка страницы Anubis, процитированная
  // в описании закупки где-то в глубине большой ленты, ленту не ломает.
  const bigFeed = "<?xml version=\"1.0\"?><rss><channel>" + "<item><title>x</title></item>".repeat(800) +
    "<item><description><![CDATA[" + page + "]]></description></item></channel></rss>";
  assert(bigFeed.indexOf("anubis_challenge") > 16384 && !A.isAnubisPage(bigFeed),
    "страница Anubis глубоко внутри ленты не делает ленту страницей проверки");
  // Та же цитата в ПЕРВОЙ записи — признак в первых 16 КБ, но это XML-лента.
  for (const start of ['<?xml version="1.0"?><rss>', "\uFEFF  <rss version=\"2.0\">", "<feed xmlns=\"x\">", "<rdf:RDF>", "<!-- лента ЕИС -->\n<!--2--><rss>"]) {
    const quoted = start + "<channel><item><description><![CDATA[" + page + "]]></description></item></channel></rss>";
    assert(quoted.indexOf("anubis_challenge") < 16384 && !A.isAnubisPage(quoted),
      `цитата разметки Anubis в первой записи ленты (${JSON.stringify(start.slice(0, 12))}) — не страница проверки`);
  }
  // Признак дальше 2 КБ, но в пределах 16 КБ — распознаётся.
  assert(A.isAnubisPage(" ".repeat(10000) + page), "признак на 10-м КБ распознаётся");

  const ch = safe(() => A.parseChallenge(page)) || {};
  assert(ch.id === "01a24f63-31be-77ff-9d5b-27e03f26f5e6", `id задачи: ${ch.id}`);
  assert(ch.difficulty === 5, `сложность: ${ch.difficulty}`);
  assert(/^[0-9a-f]{128}$/.test(ch.randomData), "randomData извлечён целиком");
  assert(ch.basePrefix === "", `basePrefix: ${JSON.stringify(ch.basePrefix)}`);

  // Реальная задача: ответ сверен с эталонным хешированием (python hashlib).
  const sol = safe(() => A.solveChallenge(ch)) || {};
  assert(sol.nonce === 1866295, `nonce реальной задачи: ${sol.nonce}`);
  assert(sol.hash === sha(ch.randomData + sol.nonce) && sol.hash.startsWith("00000"), "хеш реальной задачи верен");

  // Каждая сложность, включая нечётные (полубайт в середине байта), и
  // найденный nonce — первый подходящий, как у браузерного решателя.
  // 54 и 64+54: с однозначным nonce хвост сообщения ровно 55 байт — последняя
  // длина, при которой padding умещается в один блок.
  for (const d of [0, 1, 2, 3, 4]) {
    for (const rd of ["ab", "q".repeat(54), "x".repeat(63), "y".repeat(64), "w".repeat(118), ch.randomData, ch.randomData + "zz"]) {
      const r = safe(() => A.solveChallenge({ randomData: rd, difficulty: d })) || {};
      const okHash = r.hash === sha(rd + r.nonce) && r.hash.startsWith("0".repeat(d));
      let first = true;
      for (let n = 0; n < r.nonce; n++) if (sha(rd + n).startsWith("0".repeat(d))) { first = false; break; }
      assert(okHash && first, `решение сложности ${d} для randomData длины ${rd.length}: nonce ${r.nonce}`);
    }
  }

  // Подбор конечен.
  assert(throwsAnubis(() => A.solveChallenge({ randomData: "ab", difficulty: 6 }, { maxIterations: 1000 })) !== null,
    "подбор останавливается по лимиту итераций");
  assert(throwsAnubis(() => A.solveChallenge({ randomData: "ab", difficulty: 6 }, { timeLimitMs: 0 })) !== null,
    "подбор останавливается по лимиту времени");
  assert(throwsAnubis(() => A.solveChallenge({ randomData: "ab", difficulty: 0 }, { deadline: Date.now() - 1 })) !== null,
    "истёкший общий срок — отказ сразу, даже для лёгкой задачи");
  const big = Date.now() + 60000;
  assert(safe(() => A.solveChallenge({ randomData: "ab", difficulty: 1 }, { timeLimitMs: 0, deadline: big }))?.hash?.startsWith("0"),
    "общий срок важнее лимита на одну попытку");
  // Только ASCII: байт = код символа, иначе хеш не совпал бы с браузерным.
  assert(throwsAnubis(() => A.solveChallenge({ randomData: "абв", difficulty: 0 })) !== null, "кириллица в randomData — отказ");
  assert(throwsAnubis(() => A.solveChallenge({ randomData: "ab\u00e9", difficulty: 0 })) !== null, "символ \\u00e9 в randomData — отказ");
  assert(throwsAnubis(() => A.solveChallenge({ randomData: "ab\u007f", difficulty: 0 })) === null, "символ 0x7f допустим");

  // Отказы разбора.
  const withRules = (rules) => page.replace('{"algorithm":"fast","difficulty":5}', JSON.stringify(rules));
  assert(withRules({ algorithm: "fast", difficulty: 5 }) === page, "САМОПРОВЕРКА: подмена rules в фикстуре ложится");
  assert(safe(() => A.parseChallenge(withRules({ algorithm: "slow", difficulty: 4 })))?.difficulty === 4, "algorithm slow поддержан");
  assert(/нового типа/.test(throwsAnubis(() => A.parseChallenge(withRules({ algorithm: "preact", difficulty: 1 }))) || ""),
    "неизвестный algorithm — понятная ошибка");
  assert(/слишком сложную/.test(throwsAnubis(() => A.parseChallenge(withRules({ algorithm: "fast", difficulty: 7 }))) || ""),
    "сложность выше предела — отказ");
  assert(safe(() => A.parseChallenge(withRules({ algorithm: "fast", difficulty: A.MAX_DIFFICULTY })))?.difficulty === A.MAX_DIFFICULTY,
    "сложность ровно на пределе принимается");
  assert(safe(() => A.parseChallenge(withRules({ algorithm: "fast", difficulty: 0 })))?.difficulty === 0, "сложность 0 принимается");
  for (const bad of [-1, 2.5, "abc", null]) {
    assert(throwsAnubis(() => A.parseChallenge(withRules({ algorithm: "fast", difficulty: bad }))) !== null,
      `сложность ${JSON.stringify(bad)} — отказ`);
  }
  assert(throwsAnubis(() => A.parseChallenge("<html></html>")) !== null, "страница без задачи — ошибка");
  assert(throwsAnubis(() => A.parseChallenge('<script id="anubis_challenge" type="application/json">{oops</script>')) !== null,
    "битый JSON задачи — AnubisError, а не SyntaxError");
  assert(throwsAnubis(() => A.parseChallenge(page.replace(ch.randomData, ""))) !== null, "пустой randomData — ошибка");
  assert(page.includes(`"id":"${ch.id}"`), "САМОПРОВЕРКА: id задачи в фикстуре находится");
  assert(throwsAnubis(() => A.parseChallenge(page.replace(`"id":"${ch.id}"`, '"id":""'))) !== null, "пустой id задачи — ошибка");
  assert(throwsAnubis(() => A.parseChallenge(page.replace(`"id":"${ch.id}",`, ""))) !== null, "нет id задачи — ошибка");
  const noPrefix = page.replace(/<script id="anubis_base_prefix"[^<]*<\/script>/, "");
  assert(noPrefix !== page, "САМОПРОВЕРКА: anubis_base_prefix из фикстуры вырезается");
  assert(safe(() => A.parseChallenge(noPrefix))?.basePrefix === "", "нет anubis_base_prefix — пустой префикс, не undefined");
  const numPrefix = page.replace(/(<script id="anubis_base_prefix"[^>]*>)[^<]*/, "$142");
  assert(safe(() => A.parseChallenge(numPrefix))?.basePrefix === "", "anubis_base_prefix не строкой — пустой префикс");

  // Адрес ответа: хост и redir — адрес страницы проверки.
  const feed = "https://zakupki.gov.ru/epz/order/extendedsearch/rss.html?searchString=%D0%BE%D1%85%D1%80%D0%B0%D0%BD%D0%B0&fz44=on";
  const pass = new URL(safe(() => A.buildPassUrl(feed, ch, sol, 1234.6)) || "about:blank");
  assert(pass.origin === "https://zakupki.gov.ru", `хост ответа: ${pass.origin}`);
  assert(pass.pathname === "/.within.website/x/cmd/anubis/api/pass-challenge", `путь ответа: ${pass.pathname}`);
  const q = pass.searchParams;
  assert(q.get("id") === ch.id && q.get("response") === sol.hash && q.get("nonce") === "1866295", "параметры ответа");
  assert(q.get("redir") === feed, `redir: ${q.get("redir")}`);
  assert(q.get("elapsedTime") === "1235", `elapsedTime: ${q.get("elapsedTime")}`);
  assert(new URL(safe(() => A.buildPassUrl(feed, ch, sol, -5)) || "about:blank").searchParams.get("elapsedTime") === "0",
    "отрицательное время (часы сдвинулись) — 0");
  assert((safe(() => A.buildPassUrl(feed, { ...ch, basePrefix: "/sub" }, sol, 0)) || "").includes("/sub/.within.website/"),
    "basePrefix учитывается");
  // Ответ уходит туда, откуда пришла задача, а не на хост из настроек.
  const other = "https://www.zakupki.gov.ru/epz/rss.html";
  assert(new URL(safe(() => A.buildPassUrl(other, ch, sol, 0)) || "about:blank").origin === "https://www.zakupki.gov.ru",
    "ответ — на хост страницы проверки");
  for (const bp of ["//evil.example", "https://evil.example", "https://www.zakupki.gov.ru", "\\\\evil.example", "/x?", "/x#"]) {
    assert(/другой адрес/.test(throwsAnubis(() => A.buildPassUrl(feed, { ...ch, basePrefix: bp }, sol, 0)) || ""),
      `basePrefix ${JSON.stringify(bp)}, уводящий с хоста страницы, — отказ`);
  }

  // Если страница всё-таки дошла до парсера — честное сообщение, а не «проверьте ссылку».
  let msg = "";
  try { parseFeed(page, feed); } catch (e) { msg = e.message; }
  assert(/антибот-проверку/.test(msg) && !/Проверьте ссылку/.test(msg), `сообщение парсера: ${msg}`);
}

// ---- 19. Порядок запросов при антибот-проверке (anubis-flow.js) ---------
// fetcher подменён: каждый вызов записывает адрес и credentials/redirect.
{
  const F = await import(join(here, "..", "extension", "anubis-flow.js"));
  const A = await import(join(here, "..", "extension", "anubis.js"));
  const page = fixture("anubis-challenge.html");
  const rss = fixture("real-eis-rss.xml");
  const feed = "https://zakupki.gov.ru/epz/order/extendedsearch/rss.html?searchString=x&fz44=on";
  const httpErr = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

  // Сценарий — список ответов по порядку: строка (тело), null (переход при
  // redirect "manual") или ошибка (бросается). Лишний вызов — ошибка теста.
  async function run(script, opts = {}) {
    const calls = [];
    const solves = [];
    const fetcher = async (url, o) => {
      calls.push({ url, credentials: o.credentials, redirect: o.redirect });
      if (!script.length) throw new Error("лишний запрос");
      const r = script.shift();
      if (r instanceof Error) throw r;
      return { text: r, url };
    };
    const solve = (ch, o) => { solves.push(o); return { nonce: 7, hash: "00ff" }; };
    let result, error;
    try { result = await F.fetchWithAnubis(feed, fetcher, { solve, ...opts }); } catch (e) { error = e; }
    return { result, error, calls, solves, left: script.length };
  }
  const creds = (calls) => calls.map((c) => c.credentials + "/" + c.redirect).join(" ");
  const isPass = (c) => c.url.includes("/api/pass-challenge");

  {
    const r = await run([rss]);
    assert(r.result === rss && r.calls.length === 1 && creds(r.calls) === "omit/follow",
      `лента без проверки — один анонимный запрос: ${creds(r.calls)}`);
  }
  {
    const r = await run([page, rss]);
    assert(r.result === rss && creds(r.calls) === "omit/follow include/follow" && r.solves.length === 0,
      `допуск ещё действует — лента со второго запроса, без подбора: ${creds(r.calls)}`);
  }
  {
    const r = await run([page, page, null, rss]);
    assert(r.result === rss, `проверка пройдена — лента получена (${r.error && r.error.message})`);
    assert(creds(r.calls) === "omit/follow include/follow include/manual include/follow",
      `порядок и credentials при проверке: ${creds(r.calls)}`);
    assert(isPass(r.calls[2]) && !isPass(r.calls[3]) && r.calls[3].url === feed, "ответ на задачу, затем снова лента");
    assert(r.calls[0].credentials === "omit", "первый запрос всегда анонимный");
  }
  {
    // Ответ принят, а портал снова показывает проверку — повтор бесполезен.
    const r = await run([page, page, null, page]);
    assert(r.error instanceof A.AnubisError && /не принял/.test(r.error.message) && r.left === 0 && r.calls.length === 4,
      `после ответа снова проверка — «не принял», без повтора: ${r.error && r.error.message}, запросов ${r.calls.length}`);
  }
  {
    // Ответ вернул страницу проверки (без перехода) — тоже «не принял».
    const r = await run([page, page, page]);
    assert(r.error instanceof A.AnubisError && /не принял/.test(r.error.message) && r.calls.length === 3,
      `ответ отвергнут страницей проверки — «не принял»: ${r.error && r.error.message}`);
  }
  {
    // 500 на ответ каждый раз — ровно ANUBIS_ATTEMPTS кругов, потом «сбой».
    const script = [page];
    for (let i = 0; i < F.ANUBIS_ATTEMPTS; i++) script.push(page, httpErr(500));
    script.push(rss); // не должен понадобиться
    const r = await run(script);
    const passes = r.calls.filter(isPass).length;
    assert(r.error instanceof A.AnubisError && /дала сбой/.test(r.error.message),
      `500 на ответ ${F.ANUBIS_ATTEMPTS} раза — «дала сбой»: ${r.error && r.error.message}`);
    assert(passes === F.ANUBIS_ATTEMPTS && r.left === 1, `кругов: ${passes}, ожидалось ${F.ANUBIS_ATTEMPTS}`);
    assert(F.ANUBIS_ATTEMPTS === 4, "число попыток — 4");
    assert(r.solves.length === F.ANUBIS_ATTEMPTS && r.solves.every((o) => o.deadline === r.solves[0].deadline),
      "срок подбора общий на все попытки");
  }
  {
    // 500 один раз — новый круг с новой задачей, затем успех.
    const r = await run([page, page, httpErr(502), page, null, rss]);
    assert(r.result === rss && r.calls.filter(isPass).length === 2, `после 502 — новый круг и успех: ${creds(r.calls)}`);
  }
  {
    // 4xx на ответ — не повторяем, пробрасываем как есть.
    const e403 = httpErr(403);
    const r = await run([page, page, e403, rss]);
    assert(r.error === e403 && r.calls.filter(isPass).length === 1, `403 на ответ — без повтора: ${r.error && r.error.message}`);
    const e499 = httpErr(499);
    const r2 = await run([page, page, e499, rss]);
    assert(r2.error === e499, "499 — не серверная ошибка, без повтора");
  }
  {
    // Срок общий: отсчитывается от момента, когда пришла проверка.
    let t = 1000;
    const r = await run([page, page, null, rss], { now: () => t, timeBudgetMs: 5000 });
    assert(r.solves[0] && r.solves[0].deadline === 6000, `срок подбора: ${r.solves[0] && r.solves[0].deadline}`);
  }
  {
    // Задача пришла с другого хоста портала — ответ туда же.
    const calls = [];
    const fetcher = async (url, o) => {
      calls.push(url);
      if (calls.length <= 2) return { text: page, url: "https://www.zakupki.gov.ru/epz/rss.html" };
      if (calls.length === 3) return { text: null, url };
      return { text: rss, url };
    };
    const res = await F.fetchWithAnubis(feed, fetcher, { solve: () => ({ nonce: 1, hash: "0" }) });
    assert(res === rss && calls[2].startsWith("https://www.zakupki.gov.ru/.within.website/"),
      `ответ — на хост страницы проверки: ${calls[2]}`);
  }
}

// ---- 20. Раскладка ошибок -------------------------------------------------
{
  const E = await import(join(here, "..", "extension", "errors.js"));
  const A = await import(join(here, "..", "extension", "anubis.js"));
  assert(E.describeError(new A.AnubisError("x")).kind === "antibot", "AnubisError — kind antibot");
  assert(E.describeError(new E.HttpError(500, "")).kind === "http", "HttpError — kind http");
  assert(E.describeError(new E.NetworkError("x")).kind === "network", "NetworkError — kind network");
  assert(E.describeError(new E.ForbiddenUrlError("https://x")).kind === "url", "ForbiddenUrlError — kind url");
}

// ---- 21. Подсказка при наведении: поля закупки из description (issue #24) --
{
  const P = await import(join(here, "..", "extension", "preview.js"));
  const feed = parseFeed(fixture("real-eis-rss.xml"));
  const first = P.extractPreview(feed.items[0].description);
  assert(first && first.customer && first.customer.startsWith("ГОСУДАРСТВЕННОЕ БЮДЖЕТНОЕ УЧРЕЖДЕНИЕ ЗДРАВООХРАНЕНИЯ"),
    `preview: заказчик из реальной ленты (span подсветки не рвёт слово): ${first && first.customer}`);
  assert(first && first.customer.endsWith('ЕВГРАФОВА"'), `preview: заказчик обрезан по следующей подписи: ${first && first.customer}`);
  assert(first && first.price === "506000.00 Российский рубль", `preview: цена с валютой: ${first && first.price}`);
  assert(first && first.published === "29.07.2026", `preview: дата размещения: ${first && first.published}`);
  assert(first && first.stage === "Подача заявок", `preview: этап: ${first && first.stage}`);
  assert(first && !("subject" in first), `preview: «null» в объекте закупки не показываем: ${first && first.subject}`);
  // У всех записей реальной ленты есть заказчик и цена — граница по подписям
  // работает не только на первой.
  const all = feed.items.map((i) => P.extractPreview(i.description));
  assert(all.every((p) => p && p.customer && p.price && p.stage), "preview: все записи реальной ленты разобраны");
  assert(all.every((p) => !/Параметры поиска|Искомое слово|Идентификационный код/.test(JSON.stringify(p))),
    "preview: параметры поиска и ИКЗ в поля не протекают");

  // Склейка без пробелов (<br/> между значением и подписью) и фильтр поиска
  // «Заказчик:» до «Найденный результат:» не путают поля.
  const glued = "Параметры поиска: Заказчик: ФИЛЬТР Найденный результат: Наименование объекта закупки: Поставка бумаги" +
    "Размещение выполняется по: 44-ФЗ Наименование Заказчика: ООО Ромашка Начальная цена контракта: 10.00 Этап размещения: Работа комиссии";
  const g = P.extractPreview(glued);
  assert(g && g.customer === "ООО Ромашка", `preview: заказчик не из параметров поиска: ${g && g.customer}`);
  assert(g && g.price === "10.00", `preview: цена без валюты: ${g && g.price}`);
  assert(g && g.stage === "Работа комиссии", `preview: этап в конце строки: ${g && g.stage}`);
  assert(g && g.subject === "Поставка бумагиРазмещение выполняется по: 44-ФЗ",
    `preview: подпись, приклеенная к кириллице, не считается подписью: ${g && g.subject}`);
  assert(P.extractPreview("Параметры поиска: Заказчик: ООО Фильтр Искомое слово (словосочетание): охрана") === null,
    "preview: описание обрезано внутри параметров поиска — фильтр не выдаётся за заказчика");
  assert(P.extractPreview("") === null && P.extractPreview(null) === null && P.extractPreview("просто текст") === null,
    "preview: пустое/без подписей → null");
  const long = P.extractPreview("Наименование Заказчика: " + "А".repeat(500));
  assert(long && long.customer.length === P.PREVIEW_FIELD_MAX && long.customer.endsWith("…"), "preview: поле режется до лимита");

  // stripHtml: <br/> между значением и подписью даёт пробел — иначе подписи
  // не нашлись бы.
  const brFeed = parseFeed(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>x</title><guid>g</guid>` +
    `<description>&lt;strong&gt;Этап размещения: &lt;/strong&gt;Подача заявок&lt;br/&gt;&lt;strong&gt;Размещено: &lt;/strong&gt;01.12.2026</description></item></channel></rss>`);
  assert(brFeed.items[0].description === "Этап размещения: Подача заявок Размещено: 01.12.2026",
    `stripHtml: <br/> → пробел: ${brFeed.items[0].description}`);

  const tip = P.previewTooltip({ title: "Закупка №1", feedTitle: "Лента", preview: { customer: "ООО", price: "1.00" } });
  assert(tip === "Закупка №1\nЗаказчик: ООО\nНачальная цена: 1.00\nЛента: Лента", `tooltip: ${JSON.stringify(tip)}`);
  assert(P.previewTooltip({ title: "Старая запись" }) === "Старая запись", "tooltip: запись без preview — только заголовок");
}

// ---- 22. «Недавние»: лимит по ленте, скрытые записи (issue #24) ------------
{
  const S = await import(join(here, "..", "extension", "storage.js"));
  const mk = (feedId, n, extra = {}) => ({ feedId, id: `${feedId}-${n}`, link: `https://zakupki.gov.ru/${feedId}/${n}`, title: `t${n}`, ...extra });

  // 17 лент по 10 записей (первый запуск): все 17 должны остаться в списке.
  let recent = [];
  for (let f = 1; f <= 17; f++) {
    recent = S.mergeRecent(Array.from({ length: 10 }, (_, i) => mk(`f${f}`, i)), recent, { perFeed: 20, total: 500 });
  }
  assert(new Set(recent.map((e) => e.feedId)).size === 17, `17 лент в recent, а не 5–7: ${new Set(recent.map((e) => e.feedId)).size}`);
  assert(recent.length === 170, `recent = 170: ${recent.length}`);

  // Лимит на ленту: новые вытесняют старые той же ленты, не чужие.
  const capped = S.mergeRecent(Array.from({ length: 25 }, (_, i) => mk("f1", 100 + i, { read: true })), recent.map((e) => ({ ...e, read: true })), { perFeed: 20, total: 500 });
  const f1 = capped.filter((e) => e.feedId === "f1");
  assert(f1.length === 20 && f1[0].id === "f1-100" && f1[19].id === "f1-119", `лимит 20 на ленту, свежие впереди: ${f1.length}`);
  assert(capped.filter((e) => e.feedId === "f2").length === 10, "чужая лента не вытеснена");
  // Граница: ровно perFeed проходит, perFeed+1 — нет.
  assert(S.mergeRecent(Array.from({ length: 3 }, (_, i) => mk("x", i)), [], { perFeed: 3 }).length === 3, "perFeed: ровно лимит проходит");
  assert(S.mergeRecent(Array.from({ length: 4 }, (_, i) => mk("x", i, { read: true })), [], { perFeed: 3 }).length === 3, "perFeed: прочитанные сверх лимита режутся");
  // Непрочитанные сверх лимита не теряются, но чужие ленты не вытесняют.
  const backlog = Array.from({ length: 130 }, (_, i) => mk("f1", 1000 + i));
  const after = S.mergeRecent(backlog, recent, { perFeed: 20, total: 500 });
  assert(after.filter((e) => e.feedId === "f1").length === 100, "непрочитанных до 100 с ленты");
  assert(after[0].id === "f1-1000" && after[99].id === "f1-1099", "порядок: свежие впереди");
  assert(S.mergeRecent([mk("f1", 1)], after, {}).filter((e) => e.feedId === "f1").length === 100, "следующая проверка их не срезает");
  const partRead = after.map((e, i) => (i < 10 ? { ...e, read: true } : e));
  assert(S.mergeRecent(Array.from({ length: 10 }, (_, i) => mk("f1", 2000 + i)), partRead, {}).filter((e) => e.feedId === "f1" && !e.read).length === 100,
    "прочитанные не занимают места непрочитанных");
  const tight = S.mergeRecent(backlog, recent, { perFeed: 20, total: 180 });
  assert(tight.length === 180 && new Set(tight.map((e) => e.feedId)).size === 17, "при тесном total остаются все 17 лент");
  // Общий потолок.
  assert(S.mergeRecent(recent, [], { perFeed: 20, total: 50 }).length === 50, "общий потолок recentLimit");
  // Полный список: прочитанные уходят раньше непрочитанных, даже более старых.
  const batch = (feed, n, extra) => Array.from({ length: n }, (_, i) => mk(feed, i, extra));
  const perFeedCount = (list) => list.reduce((m, e) => ({ ...m, [e.feedId]: (m[e.feedId] || 0) + 1 }), {});
  const readFeeds = Array.from({ length: 20 }, (_, f) => batch(`r${f}`, 20, { read: true })).flat();
  const full = S.mergeRecent(batch("new", 100), [...readFeeds, ...batch("old", 90)], {});
  const fullCount = perFeedCount(full);
  assert(full.length === 500 && fullCount.new === 100 && fullCount.old === 90,
    `полный список: все непрочитанные на месте, ушли прочитанные: new=${fullCount.new} old=${fullCount.old}`);
  // Непрочитанных больше, чем мест: маленькая лента цела, остальные — поровну,
  // в каждой остались свежие, порядок прежний.
  const five = ["b", "c", "d", "e", "f"].flatMap((f) => batch(f, 100));
  const shared = S.mergeRecent(batch("a", 100), [...five, ...batch("small", 50)], {});
  const sharedCount = perFeedCount(shared);
  assert(JSON.stringify(sharedCount) === '{"a":75,"b":75,"c":75,"d":75,"e":75,"f":75,"small":50}',
    `непрочитанные делят место поровну: ${JSON.stringify(sharedCount)}`);
  assert(shared[0].id === "a-0" && shared[74].id === "a-74" && shared[75].id === "b-0",
    "после деления остались свежие записи в прежнем порядке");
  // Дедупликация осталась.
  assert(S.mergeRecent([mk("a", 1)], [mk("a", 1)], {}).length === 1, "дубль по feedId+id отброшен");
  assert(S.mergeRecent([mk("a", 1)], [mk("b", 1, { id: "a-1", link: "https://zakupki.gov.ru/a/1" })], {}).length === 2,
    "та же закупка в другой ленте не дубль");

  // Скрытые не попадают в список.
  const hiddenOut = S.mergeRecent([mk("a", 1), mk("a", 2)], [], { hidden: ["https://zakupki.gov.ru/a/1"] });
  assert(hiddenOut.length === 1 && hiddenOut[0].id === "a-2", "скрытая по link не возвращается");
  const noLink = { feedId: "a", id: "guid-7", title: "x" };
  assert(S.mergeRecent([noLink], [], { hidden: ["guid-7"] }).length === 0, "скрытая по id (без link) не возвращается");
  assert(S.hiddenKey(mk("a", 1)) === "https://zakupki.gov.ru/a/1" && S.hiddenKey(noLink) === "guid-7" && S.hiddenKey({ title: "t" }) === "",
    "hiddenKey: link, иначе id, иначе пусто");
  assert(S.hiddenKey({ id: "Поставка бумаги", title: "Поставка бумаги" }) === "",
    "hiddenKey: id = заголовок (нет guid и link) — не ключ, иначе скрылись бы чужие закупки");

  // withoutHidden: фильтр в checkFeed до уведомлений и среза первого запуска.
  const raw = [mk("a", 1), mk("a", 2), { id: "T", title: "T" }];
  const vis = S.withoutHidden(raw, ["https://zakupki.gov.ru/a/1", "T"]);
  assert(vis.length === 2 && vis[0].id === "a-2" && vis[1].id === "T", `withoutHidden: ${vis.map((e) => e.id)}`);
  assert(S.withoutHidden(raw, []) === raw && S.withoutHidden(raw, undefined) === raw, "withoutHidden: без скрытых — тот же массив");

  // Повторная находка прочитанной записи (после «Сбросить») остаётся прочитанной.
  const reread = S.mergeRecent([mk("a", 1), mk("a", 2)], [mk("a", 1, { read: true })], {});
  assert(reread.length === 2 && reread[0].read === true && !reread[1].read, `прочитанность переносится на свежую копию: ${JSON.stringify(reread.map((e) => e.read))}`);

  // addHiddenKeys: FIFO с потолком, пустые ключи пропускаются, повтор освежает.
  let h = S.addHiddenKeys([], ["k1", "", "k2", "k3"], 3);
  assert(JSON.stringify(h) === '["k1","k2","k3"]', `addHiddenKeys: ${JSON.stringify(h)}`);
  h = S.addHiddenKeys(h, ["k1"], 3);
  assert(JSON.stringify(h) === '["k2","k3","k1"]', `addHiddenKeys: повтор в конец: ${JSON.stringify(h)}`);
  h = S.addHiddenKeys(h, ["k4"], 3);
  assert(JSON.stringify(h) === '["k3","k1","k4"]', `addHiddenKeys: потолок вытесняет старейший: ${JSON.stringify(h)}`);
  assert(S.addHiddenKeys([], Array.from({ length: S.HIDDEN_LIMIT + 5 }, (_, i) => `k${i}`)).length === S.HIDDEN_LIMIT,
    "addHiddenKeys: потолок по умолчанию HIDDEN_LIMIT");

  // applyHide: убирает запись из всех лент (та же закупка в пересекающемся
  // поиске), остальное не трогает; ключ запоминается.
  const list = [mk("a", 1), mk("b", 1, { id: "b-1", link: "https://zakupki.gov.ru/a/1" }), mk("a", 2)];
  const r1 = S.applyHide(list, ["old"], mk("a", 1));
  assert(r1.recent.length === 1 && r1.recent[0].id === "a-2", `applyHide убирает закупку во всех лентах: ${r1.recent.map((e) => e.id)}`);
  assert(JSON.stringify(r1.hiddenIds) === '["old","https://zakupki.gov.ru/a/1"]', `applyHide запоминает ключ: ${JSON.stringify(r1.hiddenIds)}`);
  // Старая запись без id и link: убирается из списка, ключ не появляется.
  const legacy = { feedId: "a", title: "t", foundAt: "2026-01-01" };
  const r2 = S.applyHide([legacy, mk("a", 3)], [], { ...legacy });
  assert(r2.recent.length === 1 && r2.hiddenIds.length === 0, "applyHide: запись без ключа убрана, hiddenIds пуст");

  // Сквозной сценарий через хранилище: скрыл → следующая проверка (pushRecent
  // той же записи, например после «Сбросить» ленты) её не возвращает.
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys === null) return structuredClone(store);
          const ks = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
        },
        async set(obj) { Object.assign(store, structuredClone(obj)); },
      },
    },
  };
  const clearAll = () => S.clearRecent(store.recent, store.droppedTotal);
  const droppedUnread = async () => (await S.getState()).droppedUnread;
  await S.pushRecent([mk("a", 1), mk("a", 2)]);
  await S.hideRecent(mk("a", 1));
  assert(store.recent.length === 1 && store.recent[0].id === "a-2", "hideRecent: запись убрана из хранилища");
  assert(store.hiddenIds.includes("https://zakupki.gov.ru/a/1"), "hideRecent: ключ сохранён в hiddenIds");
  await S.pushRecent([mk("a", 1), mk("a", 4)]);
  assert(store.recent.map((e) => e.id).join(",") === "a-4,a-2", `pushRecent не возвращает скрытую: ${store.recent.map((e) => e.id)}`);
  await clearAll();
  assert(store.hiddenIds.length === 1, "«Очистить» не забывает скрытые");
  // Старый ключ maxRecent в сохранённых настройках больше не режет список до 50.
  store.settings = { maxRecent: 5 };
  await S.pushRecent(Array.from({ length: 8 }, (_, i) => mk("z", i)));
  assert(store.recent.length === 8, `сохранённый maxRecent игнорируется: ${store.recent.length}`);

  // Непоместившиеся непрочитанные считаются: каждая один раз, прочитанные и
  // скрытые не в счёт. Счётчик живёт до «Понятно» или «Очистить».
  await clearAll();
  store.hiddenIds = [mk("o0", 0).link];
  await S.pushRecent(batch("o0", 111)); // 1 скрыта, 10 сверх лимита ленты
  for (let f = 1; f < 5; f++) await S.pushRecent(batch(`o${f}`, 100));
  assert((await droppedUnread()) === 10, `сверх лимита ленты не поместились 10: ${await droppedUnread()}`);
  await S.pushRecent(batch("o5", 7));
  await S.pushRecent(batch("o6", 30, { read: true }));
  assert(store.recent.length === 500 && (await droppedUnread()) === 17, `сверх общего лимита — ещё 7: ${await droppedUnread()}`);
  await S.dismissDropped(10);
  await S.dismissDropped(3); // запоздавшее нажатие со старым числом
  assert((await droppedUnread()) === 7, `повторное «Понятно» не убирает лишнего и не возвращает закрытое: ${await droppedUnread()}`);
  await clearAll();
  assert(store.recent.length === 0 && (await droppedUnread()) === 0, "«Очистить» сбрасывает счётчик");

  // Один адрес двумя строками: включённая вторая не должна теряться молча.
  const rss = "https://zakupki.gov.ru/rss?a=1";
  await S.setFeeds([{ id: "1", url: rss, enabled: false }, { id: "2", url: rss + "#x", enabled: true }]);
  assert(store.feeds.length === 1 && store.feeds[0].enabled === true, "дубль адреса: лента остаётся включённой");
  await S.setFeeds([{ id: "1", url: rss, enabled: false }, { id: "2", url: rss, enabled: false }]);
  assert(store.feeds.length === 1 && store.feeds[0].enabled === false, "дубль адреса: выключенные не включаются");

  // markRecentReadBatch: помечаются только ПЕРЕДАННЫЕ записи — те, что
  // пользователь видел непрочитанными в момент клика. Сценарий: в recent
  // лежат A и B, затем фоновая проверка (pushRecent) добавила C, и только
  // потом пакет отметок дошёл до исполнения. C должен остаться непрочитанным.
  // (Фид «m»: у записей фида «a» часть link'ов уже скрыта выше по сценарию.)
  await clearAll();
  await S.pushRecent([mk("m", 1), mk("m", 2)]);
  await S.pushRecent([mk("m", 3)]);
  await S.markRecentReadBatch([mk("m", 1), mk("m", 2)]);
  const byId = Object.fromEntries(store.recent.map((e) => [e.id, e]));
  assert(byId["m-1"].read === true && byId["m-2"].read === true,
    "markRecentReadBatch: переданные записи прочитаны");
  assert(byId["m-3"].read !== true,
    "markRecentReadBatch: добавленная после клика запись осталась непрочитанной");
  // Пустой или не-массив items ничего не меняет.
  await clearAll();
  await S.pushRecent([mk("b", 1)]);
  await S.markRecentReadBatch([]);
  await S.markRecentReadBatch(undefined);
  await S.markRecentReadBatch("не массив");
  assert(store.recent.length === 1 && store.recent[0].read !== true,
    "markRecentReadBatch: пустой/не-массив items — без изменений");
  // Старая запись без id сопоставляется по link.
  await clearAll();
  await S.pushRecent([{ feedId: "l", link: "https://zakupki.gov.ru/l/1", title: "старая" }]);
  await S.markRecentReadBatch([{ feedId: "l", link: "https://zakupki.gov.ru/l/1", title: "другой заголовок" }]);
  assert(store.recent.length === 1 && store.recent[0].read === true,
    "markRecentReadBatch: запись без id сопоставляется по link");
  delete globalThis.chrome;
}

// ---- 23. Service worker целиком: проверка ленты через подменные chrome и fetch
{
  const store = {};
  let quota = Infinity;
  let notified = 0;
  let onMessage;
  let xml = "";
  let gate = Promise.resolve();
  const size = (o) => Buffer.byteLength(JSON.stringify(o));
  const event = { addListener() {} };
  globalThis.chrome = {
    runtime: {
      onInstalled: event,
      onStartup: event,
      onMessage: { addListener: (fn) => { onMessage = fn; } },
      getURL: (p) => p,
      getContexts: async () => [{}],
      sendMessage: async (m) => ({ ok: true, result: parseFeed(m.xml, m.baseUrl) }),
    },
    alarms: { onAlarm: event },
    notifications: { onClicked: event, create: async () => { notified++; } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    storage: {
      local: {
        async get(keys) {
          const ks = keys === null ? Object.keys(store) : [].concat(keys);
          return structuredClone(Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, store[k]])));
        },
        // Как в Chrome: не хватает квоты — не записывается ни один ключ.
        async set(obj) {
          if (size({ ...store, ...obj }) > quota) throw new Error("Resource::kQuotaBytes quota exceeded");
          Object.assign(store, structuredClone(obj));
        },
      },
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { await gate; return new Response(xml); };
  const S = await import(join(here, "..", "extension", "storage.js"));
  await import(join(here, "..", "extension", "background.js"));
  const send = (msg) => new Promise((resolve) => onMessage(msg, {}, resolve));
  const feedXml = (from, n) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${Array.from({ length: n }, (_, i) =>
    `<item><title>${"Поставка ".repeat(40)}</title><guid>g${from + i}</guid></item>`).join("")}</channel></rss>`;
  store.feeds = [{ id: "a", url: "https://zakupki.gov.ru/rss?q=1", enabled: true }];

  // Места хватает на отметки о виденных, но не на список: закупки не должны
  // пропасть. Первый запуск — без уведомлений и после сбоя тоже.
  // В список первого запуска идут 10 из 12, но виденными становятся все: повторная
  // проверка ничего не добавляет.
  for (const [name, from, n, total, notes] of [["первый запуск", 0, 12, 10, 0], ["новые закупки", 100, 5, 15, 4]]) {
    xml = feedXml(from, n);
    quota = size(store) + 2000;
    const failed = await send({ type: "checkNow" });
    assert(failed.errors.length === 1, `квота, ${name}: сбой виден как ошибка ленты`);
    quota = Infinity;
    await send({ type: "checkNow" });
    await send({ type: "checkNow" });
    assert((store.recent || []).length === total && notified === notes,
      `квота, ${name}: после сбоя закупки найдены снова: ${(store.recent || []).length}, уведомлений ${notified}`);
  }

  // Скрытая закупка в список не идёт, но виденной становится.
  store.hiddenIds = ["g500"];
  xml = feedXml(500, 1);
  await send({ type: "checkNow" });
  assert(Object.values(store.seenIds || {}).flat().includes("g500"), "скрытая закупка помечена виденной");
  store.hiddenIds = [];

  // «Очистить» нажато во время проверки: показанное убрано, найденное после — нет.
  const shown = structuredClone(store.recent || []);
  const shownTotal = store.droppedTotal;
  xml = feedXml(1000, 107);
  let open;
  gate = new Promise((r) => { open = r; });
  const checking = send({ type: "checkNow" });
  const clearing = send({ type: "clearRecent", items: shown, droppedTotal: shownTotal });
  open();
  await checking;
  await clearing;
  const after = await S.getState();
  assert(after.recent.length === 100 && after.recent.every((e) => Number(e.id.slice(1)) >= 1000),
    `«Очистить» во время проверки не стирает новые закупки: ${after.recent.length}`);
  // 7 новых сверх 100 и 15 показанных: проверка вытеснила их раньше очистки.
  // Лишнее предупреждение безопаснее пропущенного.
  assert(after.droppedUnread === 22, `«Очистить» во время проверки не стирает новые потери: ${after.droppedUnread}`);
  globalThis.fetch = realFetch;
  delete globalThis.chrome;
}

console.log(`\nPassed: ${pass}`);
console.log(`Failed: ${fail}`);
if (fail > 0) {
  console.log("\nFailures:");
  for (const f of fails) console.log("  - " + f);
  process.exit(1);
}
