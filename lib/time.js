'use strict';

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MINUTE_MS = 60 * 1000;

function isValidDateKey(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_KEY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isValidIanaTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
  if (/^[+-]/.test(timeZone.trim()) || /^\d/.test(timeZone.trim())) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    return true;
  } catch (_) {
    return false;
  }
}

function assertIanaTimeZone(timeZone) {
  if (!isValidIanaTimeZone(timeZone)) throw new RangeError(`无效的 IANA 时区: ${String(timeZone)}`);
  return timeZone;
}

function toValidDate(value, label = '时间') {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError(`${label}无效`);
  return date;
}

function getDateKey(value = new Date(), timeZone = 'UTC') {
  assertIanaTimeZone(timeZone);
  const date = toValidDate(value, '日期');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function getEpochMinute(value = new Date()) {
  const date = toValidDate(value, '时间');
  return Math.floor(date.getTime() / MINUTE_MS) * MINUTE_MS;
}

function isValidInstant(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (value instanceof Date) return Number.isFinite(value.getTime());
  return false;
}

module.exports = {
  DATE_KEY_RE,
  MINUTE_MS,
  isValidDateKey,
  isValidIanaTimeZone,
  assertIanaTimeZone,
  getDateKey,
  getEpochMinute,
  isValidInstant,
};
