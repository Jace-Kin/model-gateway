'use strict';

// Small synchronous, line-oriented file logger with size-based rotation.
const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP = 3;

function asPositiveInteger(value, fallback, name) {
  if (value == null) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new TypeError(`${name} 必须是正整数`);
  return number;
}

function stringifyArgument(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (_) {
    return String(value);
  }
}

function toStream(value) {
  if (value === false || value == null) return null;
  return value === true ? process.stdout : value;
}

function writeStream(stream, text) {
  if (!stream || typeof stream.write !== 'function') return;
  try { stream.write(text); } catch (_) { /* logging must not throw */ }
}

function createLogger(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('logger options 必须是对象');
  const logPath = path.resolve(options.logPath || path.join(__dirname, '..', 'gateway.log'));
  const maxBytes = asPositiveInteger(options.maxBytes, DEFAULT_MAX_BYTES, 'maxBytes');
  const keep = asPositiveInteger(options.keep, DEFAULT_KEEP, 'keep');
  const stdout = toStream(options.stdout);
  const stderr = toStream(options.stderr);
  const timestamp = typeof options.timestamp === 'function' ? options.timestamp : () => new Date().toISOString();
  let closed = false;
  let warned = false;
  let rotations = 0;
  let writeErrors = 0;
  let lastError = null;
  let lastErrorAt = null;

  function currentSize() {
    try { return fs.statSync(logPath).size; } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  }

  function snapshot(extra = {}) {
    let size = 0;
    try { size = currentSize(); } catch (_) {}
    return {
      ok: lastError == null,
      healthy: !closed && lastError == null,
      closed,
      path: logPath,
      maxBytes,
      keep,
      size,
      rotations,
      writeErrors,
      warned,
      lastError,
      lastErrorAt,
      ...extra,
    };
  }

  function reportFailure(error) {
    if (warned) return;
    warned = true;
    lastError = error instanceof Error ? error.message : String(error);
    lastErrorAt = new Date().toISOString();
    writeErrors += 1;
    writeStream(stderr, `[${timestamp()}] [logger] 日志写入失败: ${lastError}\n`);
  }

  function rotateIfNeeded(sizeBefore) {
    if (sizeBefore === 0 || sizeBefore + 0 <= maxBytes) return false;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const oldest = `${logPath}.${keep}`;
    try { fs.unlinkSync(oldest); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (let index = keep - 1; index >= 1; index -= 1) {
      const from = `${logPath}.${index}`;
      const to = `${logPath}.${index + 1}`;
      try { fs.renameSync(from, to); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    fs.renameSync(logPath, `${logPath}.1`);
    rotations += 1;
    return true;
  }

  function writeLine(level, args) {
    if (closed) return false;
    const body = args.map(stringifyArgument).join(' ');
    const line = `[${timestamp()}] [${level}] ${body}\n`;
    const payload = Buffer.from(line, 'utf8');
    try {
      const sizeBefore = currentSize();
      if (sizeBefore > 0 && sizeBefore + payload.length > maxBytes) rotateIfNeeded(sizeBefore);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, payload);
      if (level === 'error' || level === 'warn') writeStream(stderr, line);
      else writeStream(stdout, line);
      return true;
    } catch (error) {
      reportFailure(error);
      return false;
    }
  }

  function log(...args) { return writeLine('info', args); }
  const logger = {
    path: logPath,
    log,
    info: (...args) => writeLine('info', args),
    warn: (...args) => writeLine('warn', args),
    error: (...args) => writeLine('error', args),
    debug: (...args) => writeLine('debug', args),
    health: () => snapshot(),
    getHealth: () => snapshot(),
    close: () => {
      closed = true;
      return snapshot();
    },
  };
  return logger;
}

module.exports = {
  createLogger,
  DEFAULT_MAX_BYTES,
  DEFAULT_KEEP,
};
