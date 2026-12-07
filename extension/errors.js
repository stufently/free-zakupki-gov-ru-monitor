// Классы ошибок проверки ленты и их раскладка для popup/options.
// Отдельный модуль, чтобы describeError проверялся тестами без chrome.*.

import { FEED_HOST } from "./storage.js";
import { AnubisError } from "./anubis.js";

// Один зависший fetch не должен блокировать очередь остальных лент.
export const FETCH_TIMEOUT_MS = 30000;

export class HttpError extends Error {
  constructor(status, statusText) {
    super(`HTTP ${status}${statusText ? " " + statusText : ""}`);
    this.status = status;
  }
}

// Сбой на транспортном уровне: DNS, offline, блокировка, недоверенный TLS.
// Различить их из расширения нельзя — fetch отдаёт одинаковый TypeError.
export class NetworkError extends Error {}

// Адрес вне портала закупок. Запрос не отправляется вообще.
export class ForbiddenUrlError extends Error {
  constructor(url) {
    super(`Адрес не с ${FEED_HOST}: ${url}`);
  }
}

// Раскладывает исключение на машинно-читаемый kind + человеческий текст.
// Специально НЕ утверждаем, что это сертификат: fetch отдаёт неотличимый
// TypeError на DNS, offline, firewall и на недоверенный TLS. Формулировка
// вероятностная, решение оставляем пользователю.
export function describeError(e) {
  const raw = String((e && e.message) || e);

  if (e && e.name === "AbortError") {
    return { kind: "timeout", message: `Превышено время ожидания (${FETCH_TIMEOUT_MS / 1000} с)` };
  }
  if (e instanceof ForbiddenUrlError) {
    return {
      kind: "url",
      message: `Ссылка должна вести на https://${FEED_HOST} — запрос не отправлен`,
    };
  }
  if (e instanceof HttpError || /^HTTP \d/.test(raw)) {
    return { kind: "http", message: raw };
  }
  if (e instanceof AnubisError) {
    return { kind: "antibot", message: raw };
  }
  if (e instanceof NetworkError) {
    return {
      kind: "network",
      message: "Не удалось соединиться с сервером (сеть, DNS или TLS)",
      hint: "cert",
    };
  }
  // Сбой моста в offscreen — это наша внутренняя проблема, а не кривой фид.
  // Иначе такая ошибка выглядела бы для пользователя как «плохой RSS».
  if (/establish connection|offscreen|receiving end/i.test(raw)) {
    return { kind: "internal", message: "Не удалось запустить парсер: " + raw };
  }
  return { kind: "parse", message: raw };
}
