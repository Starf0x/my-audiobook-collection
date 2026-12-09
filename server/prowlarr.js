import { db, getSetting, setSetting } from './db.js';

const KEY = { url: 'prowlarr_url', key: 'prowlarr_key' };
const SCHED = {
  enabled:    'prowlarr_sched_enabled',
  intervalH:  'prowlarr_sched_interval_h',
  indexerId:  'prowlarr_sched_indexer_id',
  languages:  'prowlarr_sched_languages',
  lastRun:    'prowlarr_sched_last_run',
  lastResult: 'prowlarr_sched_last_result',
};
const TIMEOUT = 10_000;

// Torznab category for audiobooks; searching without a category filter is also
// useful for indexers that keep everything under their own numbering.
export const AUDIOBOOK_CATS = [3030];

export const prowlarrSettings = () => ({
  url: getSetting(KEY.url),
  hasKey: !!getSetting(KEY.key),
  configured: !!(getSetting(KEY.url) && getSetting(KEY.key)),
});

function asProwlarrAddress(said) {
  const raw = String(said || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  let at;
  try {
    at = new URL(raw);
  } catch {
    throw new Error(`That is not an address: ${raw}. It looks like http://192.168.2.200:9696`);
  }
  if (at.protocol !== 'http:' && at.protocol !== 'https:') {
    throw new Error('A Prowlarr address is http:// or https://.');
  }
  if (!at.hostname) throw new Error('That address has no host in it.');
  return `${at.protocol}//${at.host}`;
}

export function saveProwlarrSettings(body = {}) {
  if (body.url !== undefined) {
    const now = asProwlarrAddress(body.url);
    // Changing the address invalidates the old key: it belongs to the old host.
    if (now !== getSetting(KEY.url) && !body.key) setSetting(KEY.key, '');
    setSetting(KEY.url, now);
  }
  // empty string leaves the existing key; '-' forgets it
  if (body.key !== undefined) setSetting(KEY.key, body.key === '-' ? '' : String(body.key).trim());
  return prowlarrSettings();
}

async function prowlarrFetch(urlPath, params = {}) {
  const base = getSetting(KEY.url);
  const key = getSetting(KEY.key);
  if (!base || !key) {
    throw Object.assign(new Error('Prowlarr is not configured.'), { status: 503 });
  }
  const qs = new URLSearchParams(params).toString();
  const full = `${base}${urlPath}${qs ? '?' + qs : ''}`;

  let res;
  try {
    res = await fetch(full, {
      headers: { 'X-Api-Key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? 'timed out' : e.message;
    throw Object.assign(new Error(`Prowlarr did not answer (${reason}).`), { status: 503 });
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const hint = res.status === 401 ? ' Check the API key.' : '';
    throw Object.assign(
      new Error(`Prowlarr answered ${res.status}${body ? ': ' + body.slice(0, 200) : ''}${hint}`),
      { status: res.status },
    );
  }
  return res.json();
}

// Returns the list of configured indexers; also used as a ping.
export async function prowlarrIndexers() {
  return prowlarrFetch('/api/v1/indexer');
}

export async function prowlarrSearch(query, { allCategories = false, indexerId = null } = {}) {
  const params = { query };
  if (!allCategories) {
    AUDIOBOOK_CATS.forEach((c, i) => { params[`categories[${i}]`] = c; });
  }
  if (indexerId) params['indexerIds[0]'] = indexerId;
  const results = await prowlarrFetch('/api/v1/search', params);
  return Array.isArray(results) ? results : [];
}

// Search once per selected language and merge deduplicated results.
export async function prowlarrSearchWithLanguages(query, opts = {}, languages = []) {
  if (!languages.length) return prowlarrSearch(query, opts);
  const seen = new Set();
  const all = [];
  for (const lang of languages) {
    const results = await prowlarrSearch(`${query} ${lang}`, opts).catch(() => []);
    for (const r of results) {
      const key = r.downloadUrl || r.title;
      if (!seen.has(key)) { seen.add(key); all.push(r); }
    }
  }
  return all;
}

// --- schedule settings -------------------------------------------------------

function parseLanguages(raw) {
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}

export const scheduleSettings = () => {
  const lastRaw = getSetting(SCHED.lastResult);
  let lastResult = null;
  try { lastResult = lastRaw ? JSON.parse(lastRaw) : null; } catch {}
  const intervalH = Math.max(1, parseInt(getSetting(SCHED.intervalH) || '12', 10));
  const lastRun = getSetting(SCHED.lastRun) || null;
  let nextRun = null;
  if (lastRun && getSetting(SCHED.enabled) === 'true') {
    nextRun = new Date(new Date(lastRun).getTime() + intervalH * 3_600_000).toISOString();
  }
  return {
    enabled:      getSetting(SCHED.enabled) === 'true',
    intervalH,
    indexerId:    getSetting(SCHED.indexerId) || '',
    languages:    parseLanguages(getSetting(SCHED.languages)),
    lastRun,
    nextRun,
    lastResult,
  };
};

export function saveScheduleSettings(body = {}) {
  if (body.enabled !== undefined) setSetting(SCHED.enabled, body.enabled ? 'true' : 'false');
  if (body.intervalH !== undefined) {
    const h = Math.max(1, Math.min(168, parseInt(body.intervalH, 10) || 12));
    setSetting(SCHED.intervalH, String(h));
  }
  if (body.indexerId !== undefined) setSetting(SCHED.indexerId, String(body.indexerId));
  if (body.languages !== undefined) {
    const langs = Array.isArray(body.languages)
      ? body.languages.filter(l => typeof l === 'string' && l.trim())
      : [];
    setSetting(SCHED.languages, JSON.stringify(langs));
  }
  restartScheduler();
  return scheduleSettings();
}

// --- missing series parts -----------------------------------------------------

function getOpenRequests() {
  return db.prepare(`
    SELECT title, author FROM requests
    WHERE state = 'open'
    ORDER BY asked_at DESC
  `).all();
}

export { getOpenRequests };

function getMissingSeriesParts() {
  const rows = db.prepare(`
    SELECT series, CAST(TRIM(series_no) AS REAL) AS sno
    FROM books
    WHERE series IS NOT NULL AND TRIM(series) != ''
      AND series_no IS NOT NULL AND TRIM(series_no) != ''
    ORDER BY series, CAST(TRIM(series_no) AS REAL)
  `).all();

  const seriesMap = new Map();
  for (const { series, sno } of rows) {
    const n = Math.round(sno);
    if (!n || n <= 0 || n > 200) continue;
    if (!seriesMap.has(series)) seriesMap.set(series, new Set());
    seriesMap.get(series).add(n);
  }

  const missing = [];
  for (const [series, parts] of seriesMap) {
    if (parts.size < 2) continue; // only search series with ≥2 parts already present
    const max = Math.max(...parts);
    for (let i = 1; i <= max; i++) {
      if (!parts.has(i)) missing.push({ series, part: i });
    }
  }
  return missing;
}

// --- scheduled search execution -----------------------------------------------

export async function runScheduledSearch() {
  setSetting(SCHED.lastRun, new Date().toISOString());

  const missing = getMissingSeriesParts();
  const openReqs = getOpenRequests();
  const languages = parseLanguages(getSetting(SCHED.languages));
  const indexerIdRaw = getSetting(SCHED.indexerId);
  const indexerId = indexerIdRaw ? Number(indexerIdRaw) : null;
  const opts = { indexerId };

  const all = [];
  for (const { series, part } of missing.slice(0, 15)) {
    try {
      const results = await prowlarrSearchWithLanguages(`${series} ${part}`, opts, languages);
      for (const r of results.slice(0, 5)) all.push({ series, part, ...r });
    } catch { /* skip errors per query */ }
  }

  const reqAll = [];
  for (const { title, author } of openReqs.slice(0, 10)) {
    try {
      const q = author ? `${title} ${author}` : title;
      const results = await prowlarrSearchWithLanguages(q, opts, languages);
      for (const r of results.slice(0, 5)) reqAll.push({ reqTitle: title, reqAuthor: author || '', ...r });
    } catch { /* skip errors per query */ }
  }

  const summary = {
    ran:        new Date().toISOString(),
    found:      all.length + reqAll.length,
    queries:    missing.length,
    results:    all,
    reqQueries: openReqs.length,
    reqResults: reqAll,
  };
  setSetting(SCHED.lastResult,
    openRequests: getOpenRequests(), JSON.stringify(summary));
  return summary;
}

// --- scheduler timer ----------------------------------------------------------

let _timer = null;

export function restartScheduler() {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  if (getSetting(SCHED.enabled) !== 'true') return;

  const intervalH = Math.max(1, parseInt(getSetting(SCHED.intervalH) || '12', 10));
  const lastRun = getSetting(SCHED.lastRun);
  const elapsed = lastRun ? Date.now() - new Date(lastRun).getTime() : Infinity;
  const delay = Math.max(0, intervalH * 3_600_000 - elapsed);

  _timer = setTimeout(async () => {
    _timer = null;
    try { await runScheduledSearch(); } catch {}
    restartScheduler();
  }, delay);
}
