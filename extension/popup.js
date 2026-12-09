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
  if ("recent" in changes || "feeds" in changes || "status" in changes) scheduleRender();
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
  const res = await chrome.runtime.sendMessage({ type: "clearRecent" });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  await scheduleRender();
});

$("#read-all").addEventListener("click", async () => {
  // Через service worker: recent пишут и фоновые проверки, запись должна
  // сериализоваться с ними.
  const res = await chrome.runtime.sendMessage({ type: "markAllRead" });
  if (!res || !res.ok) {
    setStatus("Ошибка: " + (res?.error || "неизвестно"));
    return;
  }
  await scheduleRender();
});

// Перерисовка сохраняет раскрытые группы и прокрутку: иначе скрытие записи
// в середине длинного списка сворачивало бы всё и уводило наверх.
async function render() {
  const list = $("#recent");
  const hadGroups = list.querySelector("li.group") !== null;
  const openGroups = new Set(
    Array.from(list.querySelectorAll("li.group > details[open]")).map((d) => d.dataset.feedId)
  );
  const scrollTop = list.scrollTop;
  const state = await getState();
  list.innerHTML = "";

  if (state.feeds.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Нет настроенных лент. Откройте настройки и добавьте RSS-ссылку с zakupki.gov.ru.";
    list.appendChild(li);
    $("#count").textContent = "";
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

    let first = true;
    for (const [feedId, items] of groups) {
      // details/summary вместо div + JS-тогглер: сворачивание работает
      // и с клавиатуры (Tab + Enter/Space) без единой строки JS.
      const details = document.createElement("details");
      details.dataset.feedId = feedId;
      // Первую (самую свежую) группу раскрываем сразу — иначе список до
      // первого клика выглядит пустым. Остальные свёрнуты: старые записи
      // не мешают видеть свежие. При перерисовке — как было у пользователя.
      details.open = hadGroups ? openGroups.has(feedId) : first;
      first = false;

      // Метка группы — актуальное название ленты из настроек; для записей
      // от удалённой/переименованной ленты — сохранённое в записи.
      const feed = state.feeds.find((f) => f.id === feedId);
      const label = (feed && feed.title) || items[0].feedTitle || "Без названия";

      const header = document.createElement("summary");
      header.className = "group-header";
      header.innerHTML = `<span class="group-title"></span><span class="group-count"></span>`;
      header.querySelector(".group-title").textContent = label;
      header.querySelector(".group-count").textContent = items.length;

      const sublist = document.createElement("ul");
      sublist.className = "group-items";

      for (const item of items) {
        const li = document.createElement("li");
        li.innerHTML = `
          <div class="title"></div>
          <div class="meta"><span class="date"></span><button type="button" class="hide" title="Скрыть закупку: убрать из списка, при следующих проверках она не вернётся">Скрыть</button></div>
        `;
        const title = li.querySelector(".title");
        title.textContent = item.title;
        // Подсказка при наведении: объект, заказчик, цена, этап — из уже
        // сохранённых полей записи, без запросов к порталу.
        li.title = previewTooltip(item);
        li.querySelector(".hide").addEventListener("click", (event) => {
          event.stopPropagation();
          hideItem(item);
        });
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
