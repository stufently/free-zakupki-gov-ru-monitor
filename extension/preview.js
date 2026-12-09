// Краткое содержимое закупки для подсказки при наведении в popup.
// Берётся из description записи RSS — сети не трогает, DOM не нужен
// (вызывается из service worker'а и тестируется в Node).
//
// description ленты zakupki.gov.ru после stripHtml — одна строка вида
//   «Параметры поиска: … Найденный результат: … Наименование объекта закупки: X
//    Размещение выполняется по: 44-ФЗ Наименование Заказчика: Y
//    Начальная цена контракта: 506000.00 Валюта: Российский рубль
//    Размещено: 29.07.2026 Обновлено: … Этап размещения: Подача заявок …»
// Сохраняем только эти несколько полей, а не весь текст описания.

// Все известные подписи — границы значений. Порядок не важен: значение поля
// заканчивается там, где начинается ближайшая следующая подпись.
const LABELS = [
  "Параметры поиска",
  "Искомое слово (словосочетание)",
  "Закупки по",
  "Найденный результат",
  "Наименование объекта закупки",
  "Наименование закупки",
  "Объект закупки",
  "Размещение выполняется по",
  "Наименование Заказчика",
  "Заказчик",
  "Начальная цена контракта",
  "Начальная (максимальная) цена контракта",
  "Начальная цена договора",
  "Начальная (максимальная) цена договора",
  "Валюта",
  "Размещено",
  "Обновлено",
  "Этап размещения",
  "Этап закупки",
  "Идентификационный код закупки (ИКЗ)",
];

const FIELDS = {
  subject: ["Наименование объекта закупки", "Наименование закупки", "Объект закупки"],
  customer: ["Наименование Заказчика", "Заказчик"],
  price: [
    "Начальная цена контракта",
    "Начальная (максимальная) цена контракта",
    "Начальная цена договора",
    "Начальная (максимальная) цена договора",
  ],
  currency: ["Валюта"],
  published: ["Размещено"],
  stage: ["Этап размещения", "Этап закупки"],
};

export const PREVIEW_FIELD_MAX = 200;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Подпись засчитывается только с двоеточием и не посреди слова (перед ней не
// кириллическая буква). «Заказчик» внутри «Наименование Заказчика:» не должен
// совпасть сам по себе — поэтому длинные подписи идут в альтернации первыми.
const LABEL_RE = new RegExp(
  "(?<![А-Яа-яЁё])(" +
    [...LABELS].sort((a, b) => b.length - a.length).map(escapeRe).join("|") +
    "):\\s*",
  "g"
);

function clip(s) {
  const t = s.replace(/\s+/g, " ").trim();
  if (!t || t.toLowerCase() === "null") return "";
  return t.length > PREVIEW_FIELD_MAX ? t.slice(0, PREVIEW_FIELD_MAX - 1) + "…" : t;
}

// Возвращает {subject, customer, price, published, stage} — только непустые
// поля — или null, если ничего не нашлось.
export function extractPreview(description) {
  if (!description || typeof description !== "string") return null;
  let text = description;
  // Параметры поиска пользователя к закупке не относятся; подписи в них
  // («Заказчик» как фильтр поиска) путали бы поля самой закупки.
  const found = text.indexOf("Найденный результат:");
  if (found !== -1) text = text.slice(found);
  // Параметры поиска есть, а результата нет — описание обрезано внутри
  // параметров (stripHtml режет по 2000 символов). Всё, что осталось, —
  // фильтры поиска, а не поля закупки.
  else if (text.includes("Параметры поиска:")) return null;

  const marks = [];
  LABEL_RE.lastIndex = 0;
  let m;
  while ((m = LABEL_RE.exec(text)) !== null) {
    marks.push({ label: m[1], start: m.index, valueStart: m.index + m[0].length });
  }
  const values = {};
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length;
    const v = clip(text.slice(marks[i].valueStart, end));
    // Первое вхождение подписи выигрывает.
    if (v && !(marks[i].label in values)) values[marks[i].label] = v;
  }
  const pick = (names) => {
    for (const n of names) if (values[n]) return values[n];
    return "";
  };

  const out = {};
  const subject = pick(FIELDS.subject);
  const customer = pick(FIELDS.customer);
  let price = pick(FIELDS.price);
  const currency = pick(FIELDS.currency);
  if (price && currency) price = clip(`${price} ${currency}`);
  const published = pick(FIELDS.published);
  const stage = pick(FIELDS.stage);
  if (subject) out.subject = subject;
  if (customer) out.customer = customer;
  if (price) out.price = price;
  if (published) out.published = published;
  if (stage) out.stage = stage;
  return Object.keys(out).length ? out : null;
}

// Текст подсказки (атрибут title) для записи «Недавних».
export function previewTooltip(item) {
  if (!item) return "";
  const lines = [item.title || ""];
  const p = item.preview || {};
  if (p.subject) lines.push(`Объект: ${p.subject}`);
  if (p.customer) lines.push(`Заказчик: ${p.customer}`);
  if (p.price) lines.push(`Начальная цена: ${p.price}`);
  if (p.stage) lines.push(`Этап: ${p.stage}`);
  if (p.published) lines.push(`Размещено: ${p.published}`);
  if (item.feedTitle) lines.push(`Лента: ${item.feedTitle}`);
  return lines.filter(Boolean).join("\n");
}
