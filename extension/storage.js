// Обёртка над chrome.storage.local.
// Хранит:
//   feeds[]              — пользовательский список лент с UI-id
//   seenIds{urlKey: [..]} — ID известных записей, ключ = canonical URL ленты
//                          (не feed.id!), чтобы при правке URL автоматически считать
//                          ленту новой и не спамить старыми guid'ами.
//   recent[]             — последние найденные записи (для popup)
//   droppedTotal         — сколько непрочитанных за всё время не поместилось в recent
//   droppedDismissed     — про сколько из них пользователь уже знает (нажал
//                          «Понятно» или «Очистить»); разница — предупреждение
//   hiddenIds[]          — ключи записей, скрытых пользователем в popup
//                          (link || id), чтобы они не возвращались
//   status{urlKey: {..}} — диагностика последней проверки каждой ленты
//   settings             — расписание и параметры уведомлений

const DEFAULTS = {
  feeds: [],
  seenIds: {},
  initialized: {}, // {urlKey: true} — флаг "первый запуск завершён"
  recent: [],
  droppedTotal: 0,
  droppedDismissed: 0,
  hiddenIds: [],
  // {urlKey: {lastAttemptAt, lastSuccessAt, lastItemCount, lastError:{kind,message,at}}}
  // Без этого фоновые сбои были невидимы: пользователь видел «новых нет»
  // и при упавшем парсере, и при недоверенном TLS-сертификате.
  status: {},
  settings: {
    intervalMinutes: 10, // default — каждые 10 минут (минимум Chrome alarms = 1 мин)
    // «Недавние» ограничены по каждой ленте, а не общим числом: при общем
    // лимите 50 и 17 лентах (первый запуск кладёт до 10 записей с ленты)
    // в popup доживали записи только 5–7 лент (issue #24). Прежний ключ
    // maxRecent (50) мог остаться в сохранённых настройках — он больше не
    // читается.
    recentPerFeed: 20,
    recentLimit: 500,
    notifyMaxAtOnce: 3,
    seenLimit: 5000,
    // Кнопка «Скрыть» при наведении на запись в popup. Некоторым она не
    // нужна (случайные клики, визуальный шум) — отключается в настройках.
    // Отключение только прячет кнопку: уже скрытые записи остаются скрытыми.
    showHideButton: true,
  },
};

export function feedKey(feed) {
  // Ключ хранилища seenIds — нормализованный URL.
  // Нормализуем: lowercase только host (path/query case-sensitive), убираем trailing slash в path.
  // При смене URL ключ меняется → лента автоматически считается новой (first-run).
  if (!feed || !feed.url) return "";
  const raw = feed.url.trim();
  try {
    const u = new URL(raw);
    u.hostname = u.hostname.toLowerCase();
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    // Якорь на сервер не уходит и ленту не меняет: с ним один и тот же адрес
    // дал бы два ключа, то есть две «разные» ленты с одинаковым содержимым и
    // сдвоенными уведомлениями.
    u.hash = "";
    return u.toString();
  } catch {
    return raw;
  }
}

// Ленты разрешены только с портала закупок. host_permissions сами по себе
// чужой домен не блокируют: fetch на него всё равно уйдёт, просто ответ
// закроет CORS — то есть произвольный адрес из настроек превратился бы в
// сетевой запрос на сторонний сайт. Проверка здесь делает границу настоящей,
// а не декларативной, и даёт понятную ошибку вместо невнятного сетевого сбоя.
export const FEED_HOST = "zakupki.gov.ru";

export function isAllowedFeedUrl(url) {
  let u;
  try {
    u = new URL(String(url || "").trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  // Логин/пароль в адресе ленте не нужны, а выглядят ровно как приём маскировки
  // чужого хоста под нужный. Нестандартный порт — тоже не адрес RSS портала.
  if (u.username || u.password) return false;
  if (u.port && u.port !== "443") return false;
  const h = u.hostname.toLowerCase();
  return h === FEED_HOST || h.endsWith("." + FEED_HOST);
}

export async function getState() {
  const all = await chrome.storage.local.get(null);
  const droppedTotal = all.droppedTotal || DEFAULTS.droppedTotal;
  const droppedDismissed = all.droppedDismissed || DEFAULTS.droppedDismissed;
  return {
    feeds: all.feeds || DEFAULTS.feeds,
    seenIds: all.seenIds || DEFAULTS.seenIds,
    initialized: all.initialized || DEFAULTS.initialized,
    recent: all.recent || DEFAULTS.recent,
    droppedTotal,
    droppedDismissed,
    droppedUnread: droppedTotal - droppedDismissed,
    hiddenIds: all.hiddenIds || DEFAULTS.hiddenIds,
    status: all.status || DEFAULTS.status,
    settings: { ...DEFAULTS.settings, ...(all.settings || {}) },
  };
}

// Мержит патч в диагностику ленты. Читаем-пишем весь объект status целиком:
// проверки лент сериализованы через inFlight в background.js, гонки нет.
export async function setFeedStatus(urlKey, patch) {
  if (!urlKey) return;
  const all = await chrome.storage.local.get("status");
  const status = all.status || {};
  status[urlKey] = { ...(status[urlKey] || {}), ...patch };
  await chrome.storage.local.set({ status });
}

export async function setFeeds(feeds) {
  // Дедуплицируем feeds по canonical URL (feedKey): если две UI-записи нормализуются
  // к одному URL — оставляем первую, чтобы не насчитать дубли уведомлений. Включена
  // хоть одна — включаем и её: иначе лента молча не проверялась бы.
  const byKey = new Map();
  const deduped = [];
  for (const f of feeds) {
    const k = feedKey(f);
    if (!k) continue;
    const first = byKey.get(k);
    if (first !== undefined) {
      if (deduped[first].enabled === false && f.enabled !== false) {
        deduped[first] = { ...deduped[first], enabled: true };
      }
      continue;
    }
    byKey.set(k, deduped.length);
    deduped.push(f);
  }
  // Подчищаем seenIds + initialized + status от ключей, которых больше нет среди лент.
  const all = await chrome.storage.local.get(["seenIds", "initialized", "status"]);
  const seen = all.seenIds || {};
  const init = all.initialized || {};
  const status = all.status || {};
  const liveKeys = new Set(deduped.map(feedKey).filter(Boolean));
  const cleanedSeen = {};
  const cleanedInit = {};
  const cleanedStatus = {};
  for (const k of Object.keys(seen)) if (liveKeys.has(k)) cleanedSeen[k] = seen[k];
  for (const k of Object.keys(init)) if (liveKeys.has(k)) cleanedInit[k] = init[k];
  for (const k of Object.keys(status)) if (liveKeys.has(k)) cleanedStatus[k] = status[k];
  await chrome.storage.local.set({
    feeds: deduped,
    seenIds: cleanedSeen,
    initialized: cleanedInit,
    status: cleanedStatus,
  });
}

export async function setSettings(settings) {
  const cur = await getState();
  await chrome.storage.local.set({ settings: { ...cur.settings, ...settings } });
}

export async function markInitialized(urlKey) {
  if (!urlKey) return;
  const all = await chrome.storage.local.get("initialized");
  const init = all.initialized || {};
  if (init[urlKey]) return;
  init[urlKey] = true;
  await chrome.storage.local.set({ initialized: init });
}

// Возвращает seenIds с добавленными ID ленты. Записывает их pushRecent.
function withSeen(seen, urlKey, ids, limit) {
  const cur = new Set(seen[urlKey] || []);
  ids.forEach((i) => i && cur.add(i));
  const arr = Array.from(cur);
  // Усекаем только если реально превысили — для типичных RSS (десятки записей) не сработает.
  // FIFO по порядку добавления (Set сохраняет порядок вставки).
  const cap = Math.max(500, Number(limit) || 5000);
  return { ...seen, [urlKey]: arr.length > cap ? arr.slice(-cap) : arr };
}

// Ключ записи для скрытия: ссылка на закупку, иначе id. Скрытие сквозное
// по всем лентам: закупка, которая не интересна, не интересна и в соседнем
// пересекающемся поиске. Записи без link и id скрыть навсегда нельзя (ключа
// нет), их убирает только сам вызов hideRecent.
export function hiddenKey(entry) {
  if (!entry) return "";
  if (entry.link) return entry.link;
  // id, совпадающий с заголовком, — запасной id записи без guid и link
  // (rss.js). Заголовки у разных закупок повторяются, поэтому такой ключ
  // скрыл бы чужие закупки — не запоминаем.
  if (entry.id && entry.id !== entry.title) return entry.id;
  return "";
}

export const HIDDEN_LIMIT = 3000;

// Записи ленты без скрытых пользователем — для уведомлений и «Недавних».
export function withoutHidden(items, hiddenIds) {
  const hidden = new Set(hiddenIds || []);
  if (hidden.size === 0) return items;
  return items.filter((it) => !hidden.has(hiddenKey(it)));
}

// Добавляет ключи в список скрытых. FIFO с потолком: самые старые скрытия
// забываются первыми — к этому времени закупка давно ушла из ленты и в seenIds,
// так что вернуться ей неоткуда, кроме ручного «Сбросить».
export function addHiddenKeys(hidden, keys, limit = HIDDEN_LIMIT) {
  const set = new Set(hidden || []);
  for (const k of keys) {
    if (!k) continue;
    set.delete(k); // повторное скрытие освежает позицию
    set.add(k);
  }
  const arr = Array.from(set);
  return arr.length > limit ? arr.slice(-limit) : arr;
}

// Собирает итоговый recent: новые записи впереди, затем старые. Чистая
// функция — её проверяют тесты, pushRecent только читает и пишет хранилище.
//   - дедупликация по feedId + (id || link);
//   - скрытые пользователем записи не попадают в список;
//   - не больше perFeed записей с одной ленты и total всего;
//   - непрочитанные сверх perFeed (сводка после выходных) остаются, но не больше
//     UNREAD_PER_FEED с ленты;
//   - не хватает total — сначала уходят прочитанные, затем непрочитанные лент,
//     у которых их больше всего (самые старые). Места делятся поровну.
// total не растёт вместе с числом непрочитанных: квота chrome.storage.local —
// 10 МБ на всё, запись занимает около 1 КБ, а seenIds — до 0,5 МБ на ленту.
// Превышение квоты сорвало бы запись всего списка. Непоместившиеся уже помечены
// виденными и сами не вернутся, поэтому их число (dropped) видит пользователь.
export const UNREAD_PER_FEED = 100;

export function mergeRecent(entries, current, options) {
  return selectRecent(entries, current, options).recent;
}

// То же, но вместе с числом непрочитанных, которым не хватило места.
export function selectRecent(entries, current, { perFeed = 20, total = 500, hidden = [] } = {}) {
  const hiddenSet = hidden instanceof Set ? hidden : new Set(hidden);
  const perFeedCap = Math.max(1, Number(perFeed) || 20);
  const totalCap = Math.max(perFeedCap, Number(total) || 500);
  // Дедупликация: одна и та же запись не должна занимать два слота recent.
  // Ключ = feedId + идентификатор записи. Идентификатор — тот же id, которым
  // withSeen помечает запись виденной (guid || link || title):
  //   - feedId в ключе не даёт записи с одинаковым link из двух лент
  //     (пересекающиеся поиски) выкидывать запись из первой группы;
  //   - id вместо link различает записи без link, но с разными guid.
  // Записи, сохранённые до появления id (старые версии), НЕ дедуплицируем:
  // надёжного ключа для них нет (link нет, title может совпадать у разных
  // тендеров), и выбросить живую запись хуже, чем оставить потенциальный дубль.
  // Прочитанность переносится на свежую копию той же записи (повторная
  // находка после «Сбросить»): иначе прочитанная закупка снова стала бы
  // непрочитанной и подняла бы badge.
  const readKeys = new Set();
  for (const e of current) {
    if (e.read && (e.id || e.link)) readKeys.add(`${e.feedId}:${e.id || e.link}`);
  }
  const seen = new Set();
  const counts = new Map();
  const unreadCounts = new Map();
  const candidates = [];
  let dropped = 0;
  for (let entry of [...entries, ...current]) {
    const hk = hiddenKey(entry);
    if (hk && hiddenSet.has(hk)) continue;
    if (entry.id || entry.link) {
      const key = `${entry.feedId}:${entry.id || entry.link}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!entry.read && readKeys.has(key)) entry = { ...entry, read: true };
    }
    const feedCount = counts.get(entry.feedId) || 0;
    const unread = unreadCounts.get(entry.feedId) || 0;
    if (feedCount >= perFeedCap && (entry.read || unread >= UNREAD_PER_FEED)) {
      if (!entry.read) dropped++;
      continue;
    }
    counts.set(entry.feedId, feedCount + 1);
    if (!entry.read) unreadCounts.set(entry.feedId, unread + 1);
    // rank — какая это по свежести запись своей ленты среди таких же
    // (прочитанных или нет). Отбор по rank и есть деление поровну: сначала
    // первая запись каждой ленты, потом вторая каждой и так далее.
    const rank = entry.read ? feedCount - unread : unread;
    candidates.push({ entry, rank, order: candidates.length });
  }
  const byPriority = candidates.sort(
    (a, b) => !!a.entry.read - !!b.entry.read || a.rank - b.rank || a.order - b.order
  );
  dropped += byPriority.slice(totalCap).filter((x) => !x.entry.read).length;
  const recent = byPriority
    .slice(0, totalCap)
    .sort((a, b) => a.order - b.order)
    .map((x) => x.entry);
  return { recent, dropped };
}

// found = { urlKey, ids } — какие записи ленты пометить виденными. Пишем одним
// set вместе со списком: при нехватке места не сохранится ничего, и следующая
// проверка найдёт закупки снова. По отдельности виденными они стали бы, а в
// список не попали. По той же причине здесь же и initialized: иначе после сбоя
// первого запуска вся лента пришла бы уведомлениями.
export async function pushRecent(entries, found) {
  const cur = await getState();
  const { recent, dropped } = selectRecent(entries, cur.recent, {
    perFeed: cur.settings.recentPerFeed,
    total: cur.settings.recentLimit,
    hidden: cur.hiddenIds,
  });
  const patch = { recent, droppedTotal: cur.droppedTotal + dropped };
  if (found) {
    patch.seenIds = withSeen(cur.seenIds, found.urlKey, found.ids, cur.settings.seenLimit);
    patch.initialized = { ...cur.initialized, [found.urlKey]: true };
  }
  await chrome.storage.local.set(patch);
}

// shownTotal — droppedTotal, который видел пользователь. Запоминаем отметку, а
// не вычитаем число: повторное нажатие ничего не меняет, а потери, добавленные
// фоновой проверкой после показа, остаются в предупреждении.
function dismissedUpTo(cur, shownTotal) {
  return Math.max(cur.droppedDismissed, Math.min(Number(shownTotal) || 0, cur.droppedTotal));
}

// Пользователь закрыл предупреждение о непоместившихся.
// Вызывать через сообщение "dismissDropped" в background.js.
export async function dismissDropped(shownTotal) {
  const cur = await getState();
  await chrome.storage.local.set({ droppedDismissed: dismissedUpTo(cur, shownTotal) });
}

// Убирает запись из recent и запоминает её ключ, чтобы следующие проверки
// не вернули её (в том числе после «Сбросить» ленты). Вызывать через сообщение
// "hideRecent" в background.js — сериализуется с pushRecent.
export function applyHide(recent, hiddenIds, item, limit = HIDDEN_LIMIT) {
  const key = hiddenKey(item);
  const nextRecent = recent.filter(
    (e) => !sameRecentEntry(e, item) && !(key && hiddenKey(e) === key)
  );
  const nextHidden = key ? addHiddenKeys(hiddenIds, [key], limit) : hiddenIds || [];
  return { recent: nextRecent, hiddenIds: nextHidden };
}

export async function hideRecent(item) {
  if (!item) return;
  const cur = await getState();
  const next = applyHide(cur.recent, cur.hiddenIds, item);
  await chrome.storage.local.set(next);
}

// «Очистить»: убирает только то, что было показано в момент нажатия. Найденное
// проверкой, пока операция ждала в очереди, остаётся — пользователь его не видел.
export async function clearRecent(items, shownTotal) {
  const shown = Array.isArray(items) ? items : [];
  const cur = await getState();
  await chrome.storage.local.set({
    recent: cur.recent.filter((e) => !shown.some((it) => sameRecentEntry(e, it))),
    droppedDismissed: dismissedUpTo(cur, shownTotal),
  });
}

// Помечает запись прочитанной. Идентификация — та же, что в дедупликации
// pushRecent: feedId + id, с фолбэком на link для старых записей без id.
// Вызывать через сообщение "markRead" в background.js — запись в recent
// сериализуется с pushRecent (иначе гонка read-modify-write).
export async function markRecentRead(item) {
  if (!item) return;
  const cur = await getState();
  const recent = cur.recent.map((e) =>
    sameRecentEntry(e, item) ? { ...e, read: true } : e
  );
  await chrome.storage.local.set({ recent });
}

// Отмечает прочитанными КОНКРЕТНЫЙ список записей — те, что пользователь видел
// непрочитанными в момент клика (popup передаёт их при каждом массовом действии:
// «Отметить всё прочитанным» и клик по счётчику группы). Записи, добавленные
// фоновой проверкой после клика, но до выполнения операции в очереди,
// ни с одним переданным ключом не совпадут и останутся непрочитанными —
// пользователь их не пропустит.
// Вызывать через сообщение "markReadBatch" в background.js — сериализуется
// с pushRecent и остальными записями в recent.
export async function markRecentReadBatch(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  const cur = await getState();
  const recent = cur.recent.map((e) => {
    if (e.read) return e;
    return items.some((it) => sameRecentEntry(e, it)) ? { ...e, read: true } : e;
  });
  await chrome.storage.local.set({ recent });
}

export function sameRecentEntry(a, b) {
  if (a.feedId !== b.feedId) return false;
  // Записи с id сопоставляем по id; старые записи без id (до появления поля) —
  // по link. Совпадения title недостаточно: у разных тендеров он может
  // повторяться.
  if (a.id || b.id) return !!a.id && a.id === b.id;
  if (a.link || b.link) return a.link === b.link;
  // Совсем старые записи — без id и без link: сопоставляем по title + foundAt
  // (метка времени обнаружения). Не идеально для одновременных дублей, но
  // лучше, чем не сопоставлять вовсе: иначе отметка прочитанного терялась бы
  // при каждом открытии попапа.
  return a.title === b.title && a.foundAt === b.foundAt;
}

// Сброс состояния ленты: забываем seenIds и флаг initialized, но НЕ трогаем
// саму ленту и «Недавние». Следующая проверка посчитает текущие записи ленты
// новыми — попадут в список, но уведомлений не будет (сработает first-run).
// Возвращает true, если что-то реально было сброшено.
// ВНИМАНИЕ: вызывать только через сообщение "resetFeed" в background.js —
// сброс сериализуется с фоновыми проверками (см. runSerialized там). Прямой
// вызов из UI гонится с checkFeed: он держит снапшот state в памяти и запишет
// только что забытые ID обратно.
export async function resetFeed(urlKey) {
  if (!urlKey) return false;
  const all = await chrome.storage.local.get(["seenIds", "initialized"]);
  const seen = all.seenIds || {};
  const init = all.initialized || {};
  if (!(urlKey in seen) && !(urlKey in init)) return false;
  delete seen[urlKey];
  delete init[urlKey];
  await chrome.storage.local.set({ seenIds: seen, initialized: init });
  return true;
}

export async function resetAllFeeds() {
  await chrome.storage.local.set({ seenIds: {}, initialized: {} });
}
