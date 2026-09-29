'use strict';

const TRUSTED_STATUSES = new Set(['verified', 'user-specified']);

function parseReleaseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ts = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === value ? value : null;
}

function makeReleaseMeta({ date, basis, sourceURL = null, status = 'verified', precision = 'day', note = null } = {}) {
  const releasedAt = parseReleaseDate(date);
  if (!releasedAt || !basis) return null;
  return {
    releasedAt,
    releasedAtStatus: TRUSTED_STATUSES.has(status) ? status : 'verified',
    releasedAtSource: basis,
    releasedAtURL: typeof sourceURL === 'string' && sourceURL ? sourceURL : null,
    datePrecision: precision || 'day',
    dateNote: typeof note === 'string' && note ? note : null,
  };
}

function releaseMetaFromFeed(entry = {}) {
  return makeReleaseMeta({
    date: entry.launchedAt?.slice(0, 10) || (entry.ts != null ? new Date(entry.ts).toISOString().slice(0, 10) : null),
    basis: entry.dateBasis || 'supplier_publish_time',
    sourceURL: entry.sourceURL,
    status: entry.dateStatus || (entry.dateBasis === 'user_specified' ? 'user-specified' : 'verified'),
    precision: entry.datePrecision || 'day',
    note: entry.dateNote,
  });
}

function applyReleaseMeta(model, meta, { overwrite = false } = {}) {
  if (!model || !meta?.releasedAt) return false;
  const currentTrusted = TRUSTED_STATUSES.has(model.releasedAtStatus) && model.releasedAt;
  if (!overwrite && currentTrusted) return false;
  Object.assign(model, meta);
  delete model.unverifiedReleasedAt;
  return true;
}

function normalizeReleaseMetadata(model) {
  if (!model || typeof model !== 'object') return model;
  const date = parseReleaseDate(model.releasedAt);
  const trusted = date && TRUSTED_STATUSES.has(model.releasedAtStatus);
  if (trusted) {
    delete model.unverifiedReleasedAt;
  } else {
    if (date) {
      model.unverifiedReleasedAt = model.unverifiedReleasedAt || model.releasedAt;
      delete model.releasedAt;
      model.releasedAtStatus = 'unknown';
      model.releasedAtSource = 'legacy-unverified';
      model.releasedAtURL = null;
      model.datePrecision = null;
      model.dateNote = null;
    } else {
      delete model.releasedAt;
      if (model.releasedAtStatus || model.releasedAtSource || model.releasedAtURL) {
        model.releasedAtStatus = 'unknown';
      }
    }
  }
  return model;
}

function releaseBasisLabel(basis) {
  return ({
    supplier_publish_time: '供应商发布时间',
    availability_announcement_date: '官方可用性公告',
    supplier_directory_created: '供应商目录 created',
    user_specified: '用户指定',
    'legacy-unverified': '历史未核实值',
  })[basis] || basis || '来源不明';
}

module.exports = {
  TRUSTED_STATUSES,
  parseReleaseDate,
  makeReleaseMeta,
  releaseMetaFromFeed,
  applyReleaseMeta,
  normalizeReleaseMetadata,
  releaseBasisLabel,
};
