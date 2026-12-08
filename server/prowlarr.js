import { getSetting, setSetting } from './db.js';

const KEY = { url: 'prowlarr_url', key: 'prowlarr_key' };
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
