import { getState, feedKey } from "./storage.js";
import { previewTooltip } from "./preview.js";

const $ = (sel) => document.querySelector(sel);

// Тот же popup.html, открытый во вкладке (кнопка ⤢): окно popup нельзя
// растянуть, а вкладка — во всю ширину и высоту браузера.
if (new URLSearchParams(location.search).has("tab")) {
  document.documentElement.classList.add("tab");
  $("#open-tab").hidden = true;
}

document.addEventListener("DOMContentLoaded", () => scheduleRender());

// Список во вкладке живёт долго: фоновая проверка, скрытие или «Очистить»
// в popup должны сразу отражаться и в нём.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if ("recent" in changes || "droppedTotal" in changes || "droppedDismissed" in changes || "feeds" in changes || "status" in changes || "settings" in changes) scheduleRender();
});

// render() асинхронный и очищает список перед заполнением: два параллельных
// вызова перемешали бы строки. Перерисовки идут по одной, лишние схлопываются.
let rendering = null;
let renderAgain = false;
function scheduleRender() {
  if (rendering) {
    renderAgain = true;
    return rendering;
  }
  rendering = (async () => {
    try {
      do {
        renderAgain = false;
        await render();
      } while (renderAgain);
    } finally {
      rendering = null;
    }
  })();
  return rendering;
}

$("#open-tab").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("popup.html?tab=1") });
  window.close();
});

$("#check-now").addEventListener("click", async () => {
  setStatus("Проверяю…");
  const res = await chrome.runtime.sendMessage({ type: "checkNow" });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  setStatus(res.totalNew > 0 ? `Новых: ${res.totalNew}` : "Новых нет");
  await scheduleRender();
});

$("#open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());

$("#clear").addEventListener("click", async () => {
  // Через service worker: recent пишут и фоновые проверки (pushRecent), и
  // отметки прочитанности — очистка должна встать в ту же очередь. Badge
  // пересчитывает сам worker (там видны сломанные ленты).
  const res = await chrome.runtime.sendMessage({
    type: "clearRecent",
    items: renderedRecent,
    droppedTotal: renderedDroppedTotal,
  });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  await scheduleRender();
});

// Что показано в последней отрисовке. «Очистить» и «Понятно» относятся только к
// этому: найденное фоновой проверкой после нажатия должно остаться.
let renderedRecent = [];
let renderedDroppedTotal = 0;

// Снимок непрочитанных записей последней отрисовки. «Отметить всё прочитанным»
// отправляет именно его, а не свежий getState(): pushRecent мог добавить новые
// закупки, пока перерисовка после storage.onChanged ещё не закончилась, —
// их пользователь ещё не видел, помечать нельзя.
let renderedUnread = [];

$("#read-all").addEventListener("click", async () => {
  // Через service worker: recent пишут и фоновые проверки, запись должна
  // сериализоваться с ними.
  const res = await chrome.runtime.sendMessage({ type: "markReadBatch", items: renderedUnread });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  await scheduleRender();
});

$("#dropped-ok").addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "dismissDropped", droppedTotal: renderedDroppedTotal });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  await scheduleRender();
});

// Перерисовка сохраняет раскрытые группы и прокрутку: иначе скрытие записи
// в середине длинного списка сворачивало бы всё и уводило наверх.
// Восстанавливаем и клавиатурный фокус: list.innerHTML = "" сбрасывает его
// на body, и следующий Tab начинал бы обход с начала.
let focusFeedId = null;
function rememberGroupFocus() {
  const list = $("#recent");
  const active = document.activeElement;
  focusFeedId = null;
  if (active && list.contains(active)) {
    const d = active.closest("details[data-feed-id]");
    if (d) focusFeedId = d.dataset.feedId;
  }
}

function restoreGroupFocus() {
  if (!focusFeedId) return;
  const el = $("#recent").querySelector(
    `details[data-feed-id="${CSS.escape(focusFeedId)}"] > summary`
  );
  // preventScroll: focus() по умолчанию прокручивает элемент в поле зрения.
  // Во вкладке (?tab) прокручивается окно (у #recent overflow: visible), и
  // возврат фокуса на summary группы уводил бы пользователя от скрытой
  // записи в глубине длинной раскрытой группы.
  if (el) el.focus({ preventScroll: true });
}

async function render() {
  const list = $("#recent");
  const hadGroups = list.querySelector("li.group") !== null;
  const openGroups = new Set(
    Array.from(list.querySelectorAll("li.group > details[open]")).map((d) => d.dataset.feedId)
  );
  const scrollTop = list.scrollTop;
  // Считаем непрочитанные: от них зависят раскрытие групп по умолчанию
  // и видимость кнопки «Отметить всё прочитанным». Снимок запоминаем —
  // кнопка помечает только отрисованное, а не свежий getState().
  let totalUnread = 0;
  const state = await getState();
  renderedRecent = state.recent;
  renderedDroppedTotal = state.droppedTotal;
  $("#dropped").hidden = state.droppedUnread === 0;
  $("#dropped-text").textContent =
    `Не поместились в список непрочитанные закупки: ${state.droppedUnread}. Сами они не вернутся: проверьте поиск на портале.`;
  renderedUnread = [];
  for (const item of state.recent) {
    if (!item.read) {
      totalUnread++;
      renderedUnread.push(item);
    }
  }
  // Фокус запоминаем ПОСЛЕ await: если за время чтения состояния
  // пользователь ушёл Tab'ом в другую группу, вернуть нужно в новую.
  rememberGroupFocus();
  list.innerHTML = "";

  if (state.feeds.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Нет настроенных лент. Откройте настройки и добавьте RSS-ссылку с zakupki.gov.ru.";
    list.appendChild(li);
    $("#count").textContent = "";
    // Лент нет, но в recent могли остаться непрочитанные записи удалённых
    // лент (badge их ещё считает) — кнопка должна их пометить.
    $("#read-all").hidden = totalUnread === 0;
    restoreGroupFocus();
    return;
  }

  // Сломанные ленты показываем ПЕРЕД списком. Раньше отказ фида был неотличим
  // от «ничего нового»: ошибки копились только в консоли service worker'а.
  const broken = state.feeds.filter((f) => {
    if (!f.url || f.enabled === false) return false;
    const st = state.status[feedKey(f)];
    return st && st.lastError;
  });

  for (const feed of broken) {
    const st = state.status[feedKey(feed)];
    const li = document.createElement("li");
    li.className = "problem";
    li.innerHTML = `<div class="title"></div><div class="meta"><span class="feed"></span></div>`;
    li.querySelector(".title").textContent = `⚠ ${feed.title || feed.url}`;
    li.querySelector(".feed").textContent = st.lastError.message;
    li.addEventListener("click", () => chrome.runtime.openOptionsPage());
    list.appendChild(li);
  }

  if (state.recent.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = broken.length
      ? "Новых записей нет. Разберитесь с ошибками выше — возможно, ленты не читаются."
      : "Пока нет новых записей. Расширение проверит ленты по расписанию.";
    list.appendChild(li);
  } else {
    // Группируем «Недавние» по ленте: при нескольких лентах плоский список
    // перемешивал закупки из разных поисков, и найти нужную было трудно.
    // Ключ — feedId, а НЕ название: у двух лент может совпасть custom title
    // или channelTitle, и тогда они слились бы в одну группу.
    const groups = new Map();
    for (const item of state.recent) {
      const key = item.feedId || "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }

    let openedDefault = false;
    for (const [feedId, items] of groups) {
      const unread = items.filter((i) => !i.read).length;

      // details/summary вместо div + JS-тогглер: сворачивание работает
      // и с клавиатуры (Tab + Enter/Space) без единой строки JS.
      const details = document.createElement("details");
      details.dataset.feedId = feedId;
      // При первичной отрисовке раскрываем ПЕРВУЮ группу с непрочитанными:
      // непрочитанное — то, ради чего открывают список. Если непрочитанных
      // нет нигде, все группы свёрнуты — разворачивать прочитанное незачем.
      // При перерисовке — как было у пользователя (сохранённый набор open).
      details.open = hadGroups ? openGroups.has(feedId) : !openedDefault && unread > 0;
      if (details.open) openedDefault = true;

      // Метка группы — актуальное название ленты из настроек; для записей
      // от удалённой/переименованной ленты — сохранённое в записи.
      const feed = state.feeds.find((f) => f.id === feedId);
      const label = (feed && feed.title) || items[0].feedTitle || "Без названия";

      const header = document.createElement("summary");
      header.className = "group-header";
      // Счётчик — число НЕПРОЧИТАННЫХ записей; клик по нему отмечает
      // прочитанными все записи ленты. Это button: клик не должен
      // сворачивать/разворачивать группу (preventDefault) и должен быть
      // доступен с клавиатуры.
      header.innerHTML = `<span class="group-title"></span><button type="button" class="group-count" title="Отметить все записи ленты прочитанными"></button>`;
      header.querySelector(".group-title").textContent = label;
      const countBtn = header.querySelector(".group-count");
      if (unread > 0) {
        countBtn.textContent = unread;
      } else {
        countBtn.hidden = true;
      }
      countBtn.addEventListener("click", async (event) => {
        // Клик по счётчику — не клик по summary: не переключаем свёрнутость.
        event.preventDefault();
        event.stopPropagation();
        // Отмечаем только записи, видимые непрочитанными в момент клика:
        // добавленные фоновой проверкой, пока операция ждёт в очереди,
        // останутся непрочитанными (markRecentReadBatch).
        const unread = items.filter((i) => !i.read);
        const res = await chrome.runtime.sendMessage({ type: "markReadBatch", items: unread });
        if (!res || !res.ok) {
          setStatus("Ошибка: " + (res?.error || "неизвестно"));
          return;
        }
        await scheduleRender();
      });

      const sublist = document.createElement("ul");
      sublist.className = "group-items";

      for (const item of items) {
        const li = document.createElement("li");
        li.innerHTML = `
          <div class="title"></div>
          <div class="meta"><span class="date"></span>${state.settings.showHideButton === false ? "" : `<button type="button" class="hide" title="Скрыть закупку: убрать из списка, при следующих проверках она не вернётся">Скрыть</button>`}</div>
        `;
        const title = li.querySelector(".title");
        title.textContent = item.title;
        // Подсказка при наведении: объект, заказчик, цена, этап — из уже
        // сохранённых полей записи, без запросов к порталу.
        li.title = previewTooltip(item);
        const hideBtn = li.querySelector(".hide");
        if (hideBtn) {
          hideBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            hideItem(item);
          });
        }
        // Непрочитанные — жирным: новая запись сразу выделяется в списке.
        if (!item.read) title.classList.add("unread");
        li.querySelector(".date").textContent = formatDate(item.pubDate || item.foundAt);
        li.addEventListener("click", () => {
          if (item.link) chrome.tabs.create({ url: item.link });
          // Клик = «посмотрел»: снимаем жирный сразу, без перерисовки
          // (перерисовка свернула бы раскрытые группы). Хранилище обновляет
          // service worker — сериализовано с pushRecent.
          if (!item.read) {
            item.read = true;
            title.classList.remove("unread");
            // fire-and-forget: если worker недоступен, запись останется
            // непрочитанной в хранилище — не страшно, следующий клик повторит.
            chrome.runtime.sendMessage({ type: "markRead", item }).catch(() => {});
          }
        });
        sublist.appendChild(li);
      }

      const wrapper = document.createElement("li");
      wrapper.className = "group";
      details.appendChild(header);
      details.appendChild(sublist);
      wrapper.appendChild(details);
      list.appendChild(wrapper);
    }
  }

  $("#count").textContent = `Лент: ${state.feeds.length}, в списке: ${state.recent.length}`;
  // «Отметить всё прочитанным» имеет смысл только при непрочитанных:
  // без них кнопку прячем (снимаем и с навигации табом).
  $("#read-all").hidden = totalUnread === 0;
  restoreGroupFocus();
  list.scrollTop = scrollTop;
}

async function hideItem(item) {
  // Через service worker: recent пишут и фоновые проверки (pushRecent).
  const res = await chrome.runtime.sendMessage({ type: "hideRecent", item });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  await scheduleRender();
}

function setStatus(text) {
  $("#status").textContent = text;
}

function formatDate(s) {
  if (!s) return "";
  const d = new Date(s);
  if (isNaN(d.getTime())) return s;
  return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
