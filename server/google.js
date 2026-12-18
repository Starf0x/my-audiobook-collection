import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeTag } from './tagpool.js';
import { db, googleKey, googleCountry, DATA_DIR } from './db.js';
import { coverFile, storedCover } from './safepath.js';
import { picture } from './outbound.js';
import { pictureKind } from './covers.js';

// Google Books answers 503 when it will not serve a request, and on some keys it
// does that to three requests out of four, at random, whatever the spacing. Short
// tries, many of them, beat three long waits: measured on such a key, one request
// in four or five comes through, so eight goes get an answer nine times in ten —
// and the whole ladder is under half a minute, which a dialog can sit through.
const RETRY_AFTER = [700, 1000, 1500, 2000, 3000, 4000, 6000, 8000];

const explain = (status, detail) => ({
  400: 'Google rejected the request. The API key looks invalid — check it in the container template or in Settings.',
  401: 'Google did not accept the API key. Check it in the container template or in Settings.',
  403: 'Google refused the key. Open Google Cloud Console and make sure the "Books API" is enabled for this key, and that no IP/website restriction blocks your server.',
  404: 'The Google Books service could not be found. Check the server\'s internet connection.',
  429: 'Too many requests: the Google Books daily quota or rate limit has been reached. Try again later.',
  503: 'Google Books refused this request eight times over half a minute, waiting as long as Google itself asked for. Some keys are refused three times out of four at random; pressing Search again often works.',
}[status] || `Google Books replied with an unexpected error (HTTP ${status}).`) + (detail ? ` Google says: "${detail}"` : '');

export const lookupProgress = { running: false, attempt: 0, attempts: RETRY_AFTER.length + 1, retryUntil: 0 };

// Why a request never got an answer at all. Node keeps the reason in `cause`, and
// it is the whole diagnosis: a container with no DNS, one that cannot route out,
// and one behind something that intercepts HTTPS all fail here, and each is put
// right somewhere else. Saying "no internet" for all three sends the owner looking
// in the wrong place — which it did.
export const unreachable = (e, at = 'www.googleapis.com') => {
  const code = String(e?.cause?.code || e?.code || '');
  if (e?.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return `No answer from ${at} within fifteen seconds. The name resolves, so `
      + 'something between this container and the internet is dropping outbound HTTPS.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `This container cannot look up ${at} (${code}): it has no working DNS. `
      + 'A container inherits its resolver from the host, so read /etc/resolv.conf on the '
      + 'server: 100.100.100.100 there means Tailscale has taken DNS over on the host, and '
      + 'a container cannot reach that address — tailscale set --accept-dns=false on the '
      + 'host gives every container a working resolver again. If the host resolves names '
      + 'fine, a container on a custom network (br0, br0.x) needs a DNS server of its own.';
  }
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES'].includes(code)) {
    return `The connection to ${at} was refused or dropped (${code}). Something between `
      + 'this container and the internet is blocking outbound HTTPS.';
  }
  if (code.startsWith('CERT_') || code.includes('SSL') || code.includes('TLS') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return `The secure connection to ${at} could not be made (${code}). Something is `
      + 'intercepting HTTPS — a proxy or a filter — and its certificate is not trusted here.';
  }
  return `Could not reach ${at}${code ? ` (${code})` : ''}: ${e?.message || 'no reason given'}.`;
};

// The catalogues Google Books answers from. Series data belongs to one country's
// Play catalogue, so which one is asked decides how much of it comes back — and
// asking for a catalogue that does not match the server's own address is answered
// often enough with "service temporarily unavailable". The empty one is Google
// deciding for itself, which is what leaving the parameter off means.
export const GOOGLE_COUNTRIES = [
  { code: '', name: 'Let Google decide, from the server’s own address' },
  { code: 'US', name: 'United States — the largest catalogue, most series data' },
  { code: 'GB', name: 'United Kingdom' }, { code: 'NL', name: 'Netherlands' },
  { code: 'BE', name: 'Belgium' }, { code: 'DE', name: 'Germany' },
  { code: 'FR', name: 'France' }, { code: 'ES', name: 'Spain' },
  { code: 'IT', name: 'Italy' }, { code: 'PT', name: 'Portugal' },
  { code: 'IE', name: 'Ireland' }, { code: 'DK', name: 'Denmark' },
  { code: 'SE', name: 'Sweden' }, { code: 'NO', name: 'Norway' },
  { code: 'FI', name: 'Finland' }, { code: 'PL', name: 'Poland' },
  { code: 'AT', name: 'Austria' }, { code: 'CH', name: 'Switzerland' },
  { code: 'CA', name: 'Canada' }, { code: 'AU', name: 'Australia' },
  { code: 'NZ', name: 'New Zealand' }, { code: 'ZA', name: 'South Africa' },
  { code: 'IN', name: 'India' }, { code: 'JP', name: 'Japan' },
  { code: 'BR', name: 'Brazil' }, { code: 'MX', name: 'Mexico' },
];

// One address for every request, so the catalogue goes on all of them — unless
// there is none to name, and then the parameter is left off altogether.
const books = (tail, key) => {
  const country = googleCountry();
  return `https://www.googleapis.com/books/v1/${tail}`
    + `${tail.includes('?') ? '&' : '?'}${country ? `country=${country}&` : ''}key=${key}`;
};

export async function lookup(book, search, trace = null, deep = false) {
  const key = googleKey();
  if (!key) throw new Error('No Google Books API key. Set GOOGLE_API_KEY on the container (the Unraid template has a field for it) and restart.');
  Object.assign(lookupProgress, { running: true, attempt: 0, retryUntil: 0 });
  try {
    return await search_(book, search, key, trace, deep);
  } finally {
    lookupProgress.running = false;
  }
}

// "Service temporarily unavailable" is what Google says when it will not serve a
// key — the same words it uses when it is genuinely busy, which sent one owner
// hunting through his network for days. The difference is measurable: ask the
// same thing once more with no key at all. A refusal that follows the key and not
// the server says so; anything else, and this says nothing rather than guessing.
export async function whoseFault(status, url) {
  if (status !== 503) return '';
  let without;
  try {
    without = await fetch(url.replace(/[?&]key=[^&]*/, ''), { redirect: 'error', signal: AbortSignal.timeout(8000) });
  } catch {
    return '';
  }
  if (without.status === 503) {
    return ' The same request without a key is refused too, so this is Google, not your key.';
  }
  return ` The same request without a key is answered (HTTP ${without.status}), so this follows the key `
    + 'rather than your server: check, for the project that key belongs to, that the Books API is enabled, '
    + 'that the key is not restricted to other APIs, and that its daily quota is not zero — or make a new key.';
}

async function search_(book, search, key, trace = null, deep = false) {
  const q = search || `intitle:${book.title}` + (book.author ? ` inauthor:${book.author}` : '');
  const url = books(`volumes?q=${encodeURIComponent(q)}&maxResults=5`, key);

  let res;
  for (let attempt = 0; ; attempt++) {
    lookupProgress.attempt = attempt + 1;
    lookupProgress.retryUntil = 0;
    try {
      // every other outbound call in this app has a timeout; without one a network
      // that drops packets leaves the dialog waiting on the operating system
      res = await paced(() => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) }));
    } catch (e) {
      throw new Error(unreachable(e));
    }
    // busy, or too fast — and Google's own figure beats this ladder when it sends one
    const again = waitBefore(res.status, res.headers, attempt, RETRY_AFTER);
    if (again === null) break;
    lookupProgress.retryUntil = Date.now() + again;
    await sleep(again);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(explain(res.status, body.error?.message) + await whoseFault(res.status, url));
  }
  const data = await res.json();
  const items = await Promise.all((data.items || []).map(async (it, i) => {
    // every result is traced, so each can say why it offers no series; the probe
    // reports on the match, which is the first
    const own = {};
    const series = await seriesFor(it, key, own, deep);
    if (i === 0 && trace) Object.assign(trace, own);
    return { it, series, own };
  }));

  // Google keeps series data per record, not per book: of five editions of one
  // novel, one may be in a series and the rest in nothing. A search also answers
  // with other books entirely, so a series may only pass between results that are
  // the same book by title. Within that, the edition that has it lends it — telling
  // someone their book has no series while another line of the same answer names it
  // is worse than saying where it came from.
  const SAID = { edition: 'another edition', ebook: 'the ebook edition', record: 'another record' };
  const lend = (to, from, where) => {
    Object.assign(to.series, {
      series: from.series, seriesNo: from.seriesNo, fromEdition: where, why: '',
    });
    Object.assign(to.own, { from: SAID[where], series: from.series, seriesNo: from.seriesNo, why: '' });
  };
  for (const r of items) {
    if (r.series.series) continue;
    const sibling = items.find((o) => o.series.series && sameBook(o.series.title, r.series.title));
    if (sibling) lend(r, sibling.series, 'edition');
  }

  // Nothing anywhere in the answer for the book that was asked about. Series data
  // belongs to the Play catalogue, and a print record often carries none where the
  // ebook of the same book does, so the ebooks are asked once — the last place
  // there is to look.
  const primary = items[0];
  if (deep && primary && !primary.series.series) {
    const expect = primary.series.title;
    if (trace) trace.asked.push('ebook search');
    let found = await ebookSeries(q, expect, key);
    let where = 'ebook';
    if (!found) {
      // the other records of the same book, of which Google keeps many
      if (trace) trace.asked.push('all records');
      found = await moreRecords(q, expect, key);
      where = 'record';
    }
    for (const r of items) {
      if (r.series.series || !sameBook(r.series.title, expect)) continue;
      if (found) lend(r, found, where);
      else if (r.series.why) {
        r.series.why += ' Neither have its ebook editions, nor any of the other records '
          + 'Google keeps of it — type the series into Edit metadata and it stays.';
        r.own.why = r.series.why;
      }
    }
  }
  if (trace && primary) Object.assign(trace, primary.own);
  return items.map(({ it, series }) => ({
    ...series,
    author: (it.volumeInfo.authors || []).join(', '),
    // kept apart as well: a book two people wrote is a choice, not a string
    authors: it.volumeInfo.authors || [],
    year: (it.volumeInfo.publishedDate || '').slice(0, 4),
    // Google answers with categories like "Fiction / Fantasy / Epic": each part
    // is a genre worth offering, so the admin picks which one this book is filed as
    genres: [...new Set((it.volumeInfo.categories || [])
      .flatMap((c) => c.split(/[/,]/))
      .map((c) => c.trim())
      .filter(Boolean))].slice(0, 6),
    description: it.volumeInfo.description || '',
    thumbnail: (it.volumeInfo.imageLinks || {}).thumbnail || '',
  }));
}

// How Google keeps series, and what that costs to read.
//
// A volume carries `volumeInfo.seriesInfo`, and it holds no series NAME: only
// `volumeSeries[].seriesId` with `orderNumber` (the real sequence),
// `bookDisplayNumber` (for display only — it can read "2.5") and
// `shortSeriesBookTitle`, which is the *book's* title in the context of the
// series and so is sometimes the book's own name. The name lives behind
// `series/get?series_id=`. And `seriesInfo` is usually missing from a
// `volumes?q=` answer altogether, being on the volume rather than the result.
//
// So the series of one book can cost three requests. It is asked for in that
// order, stopping at the first answer, and nothing is asked at all where the
// title or subtitle already said it:
//
//   1. the text of the result            — free
//   2. GET volumes/<id> → seriesInfo     — one request, for the ids
//   3. GET series/get   → the name       — one request, cached by seriesId
//
// Every one of these may fail. None of them may take the lookup down with it: a
// series that cannot be read is a tick the dialog does not offer, with a line
// saying why. The status comes back as well as the body, because "Google refused
// this" and "Google answered, and had nothing" are different answers, and the
// difference is the whole diagnosis.
// How long to wait before asking again, or null when asking again is pointless.
// 503 is "busy" and 429 is "you asked too fast"; both mean wait, and Google often
// says for how long. Its own figure wins over any ladder of ours.
export function waitBefore(status, headers, attempt, ladder = PROBE_AGAIN) {
  if (status !== 503 && status !== 429) return null;
  if (attempt >= ladder.length) return null;
  const said = Number(headers?.get?.('retry-after'));
  // seconds, and only believed within reason: a header saying an hour is not a
  // wait to sit through, it is a refusal, and the dialog says so sooner
  if (said > 60) return null;
  if (said > 0) return said * 1000;
  return ladder[attempt];
}

const PROBE_AGAIN = [700, 1200, 2000, 3000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request at a time, a breath apart. A lookup used to fire the search and
// then five volume probes at once, and a burst is what makes Google answer 503 —
// the app was asking for the busy signal it then complained about. Spacing costs
// a fraction of a second per book and takes the bursts out altogether.
const GAP = 150;
let nextSlot = 0;
const paced = async (run) => {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP;
  if (at > now) await sleep(at - now);
  return run();
};

// Answers are worth keeping for a few minutes: the same book gets looked up twice
// while its metadata is being sorted out, and a series page is asked for by every
// book in that series.
const KEEP_FOR = 5 * 60 * 1000;
const answered = new Map();
// a container runs for months: what is past its time goes, rather than growing
const forget = () => {
  if (answered.size < 500) return;
  const now = Date.now();
  for (const [url, kept] of answered) if (kept.until <= now) answered.delete(url);
};

const ask = async (url) => {
  const fresh = answered.get(url);
  if (fresh && fresh.until > Date.now()) return fresh.answer;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await paced(() => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) }));
    } catch (e) {
      return { status: 0, body: null, failed: e.name === 'TimeoutError' ? 'timed out' : 'could not be reached' };
    }
    const again = waitBefore(res.status, res.headers, attempt);
    if (again === null) {
      let body = null;
      try {
        if (res.ok) body = await res.json();
      } catch { /* non-JSON response treated as empty */ }
      const answer = { status: res.status, body };
      // only an answer worth keeping: a refusal may be over in a moment
      if (res.ok) {
        forget();
        answered.set(url, { answer, until: Date.now() + KEEP_FOR });
      }
      return answer;
    }
    await sleep(again);
  }
};

// The ebook catalogue, asked once when nothing else in the answer has a series.
// The results it gives usually carry seriesInfo in the search answer itself, so
// this is one request; the volume of a matching result is asked only if none does.
// A different book that happens to match the words must not lend its series, so
// the title has to be the same book.
// The same book, whatever a cataloguer did to the words: one record is called
// "A Kiss of Shadows", the next "Kiss of Shadows: A Novel". Word for word, without
// the articles and without the publisher's tail.
const sameBook = (a, b) => {
  const bare = (t) => String(t || '').toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/:\s*(?:a|an|the)?\s*(?:novel|book|story|romance|mystery|thriller)\b.*$/i, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w && !['the', 'a', 'an'].includes(w))
    .sort()
    .join(' ');
  return !!bare(a) && bare(a) === bare(b);
};

// Google holds dozens of records per book and a lookup reads five. When none of
// those five knows the series, the rest are worth reading: the record somebody
// entered as "Mistral's Kiss (Merry Gentry Book 5)" names it in its title even
// when the one Google matched does not. One request, forty records, and only the
// ones that are this same book count — a sibling in the series must not lend its
// own volume number, and another book by the author must not lend anything.
async function moreRecords(q, expect, key) {
  const r = await ask(books(`volumes?q=${encodeURIComponent(q)}&maxResults=40&projection=full`, key));
  const mine = (r.body?.items || []).filter((it) => sameBook(seriesOf(it.volumeInfo).title, expect));
  for (const it of mine) {
    const text = seriesOf(it.volumeInfo);
    if (text.series) return { series: text.series, seriesNo: text.seriesNo };
  }
  // and any series data that came with the answer, which costs nothing to read
  for (const it of mine) {
    if (!it.volumeInfo?.seriesInfo) continue;
    const got = await seriesFor(it, key, {});
    if (got.series) return { series: got.series, seriesNo: got.seriesNo };
  }
  return null;
}

async function ebookSeries(q, expect, key) {
  const r = await ask(books(`volumes?q=${encodeURIComponent(q)}&filter=ebooks&maxResults=3`, key));
  const items = (r.body?.items || []).filter((it) => sameBook(seriesOf(it.volumeInfo).title, expect));
  // the free reading first: text, and any seriesInfo that came with the answer
  for (const it of items) {
    const text = seriesOf(it.volumeInfo);
    if (text.series) return { series: text.series, seriesNo: text.seriesNo };
    const info = it.volumeInfo?.seriesInfo;
    if (!info) continue;
    const got = await seriesFor(it, key, {});
    if (got.series) return { series: got.series, seriesNo: got.seriesNo };
  }
  // then one that has to be asked for
  for (const it of items.slice(0, 1)) {
    const got = await seriesFor(it, key, {});
    if (got.series) return { series: got.series, seriesNo: got.seriesNo };
  }
  return null;
}

// seriesId -> name, for the life of the process. A collection's books share a
// handful of series, so this is what keeps a shelf's worth of lookups cheap.
const seriesNames = new Map();

async function seriesName(id, key) {
  if (!id) return { name: '', status: 0 };
  if (seriesNames.has(id)) return { name: seriesNames.get(id), status: 0, cached: true };
  const r = await ask(books(`series/get?series_id=${encodeURIComponent(id)}`, key));
  const name = (r.body?.series || []).find((s) => s.title)?.title || '';
  // remembered even when empty: a series Google will not name twice is still one
  // request per book otherwise
  seriesNames.set(id, name);
  return { name, status: r.status, failed: r.failed };
}

// A whole number, or none: series_no is an integer, and a novella numbered "2.5"
// filed as 2 would sit on top of book 2 rather than beside it.
const whole = (raw) => {
  const s = String(raw ?? '').trim();
  return /^\d{1,3}$/.test(s) ? Number(s) : 0;
};

const numberIn = (info) => {
  const first = (info.volumeSeries || [])[0] || {};
  // orderNumber is the sequence; bookDisplayNumber is what Google prints
  return whole(first.orderNumber) || whole(info.bookDisplayNumber);
};

// Why this book got no series, in a sentence the dialog can show. Guessing at this
// from outside is what cost two releases: the answers come from a key the owner
// holds, on their server, so the app has to say what it saw.
function whyNone(t) {
  if (t.volumeFailed) return `Google ${t.volumeFailed} when asked for this book's series data.`;
  if (t.volumeStatus && t.volumeStatus !== 200) {
    return `Google answered ${t.volumeStatus} when asked for this book's series data`
      + (t.volumeStatus === 403 ? ', which usually means the key may not read it.' : '.');
  }
  if (t.from === 'the book itself') {
    return `Google's series line for this edition is the book's own title (“${t.shortSeriesBookTitle}”), `
      + 'so there is no series in it.';
  }
  if (t.seriesId) {
    return `Google files this edition in series ${t.seriesId} but would not say what that series is called`
      + (t.nameFailed ? ` (it ${t.nameFailed})` : t.nameStatus && t.nameStatus !== 200 ? ` (HTTP ${t.nameStatus})` : '')
      + '.';
  }
  if (t.asked?.includes('volume')) {
    return 'Google keeps no series data for this edition — nothing in its title or subtitle either.';
  }
  return 'Nothing in the title, the subtitle or Google\'s series data names a series.';
}

// `trace` is filled in with what Google actually sent and what was made of it: the
// dialog shows one line of it, and the report in Settings shows all of it.
async function seriesFor(it, key, trace = {}, deep = false) {
  const text = seriesOf(it.volumeInfo);
  const here = it.volumeInfo?.seriesInfo || null;
  Object.assign(trace, {
    googleTitle: it.volumeInfo?.title || '', subtitle: it.volumeInfo?.subtitle || '',
    inSearch: !!here, asked: [],
  });
  // the words named it: nothing to ask for, though a number Google already sent
  // fills in one the words left out
  if (text.series) {
    const no = text.seriesNo || (here ? numberIn(here) : 0);
    Object.assign(trace, { from: text.from, series: text.series, seriesNo: no });
    return { ...text, seriesNo: no, why: '' };
  }
  let info = here;
  if (!info && !deep) {
    // the search answer had no series line for this edition, and asking about the
    // volume is another request: that is what "Look harder" is for
    Object.assign(trace, { from: 'nothing', series: '', seriesNo: 0 });
    trace.why = 'No series in the search answer. Look harder for the series to ask Google about '
      + 'this edition, its ebook and its other records — a few more requests.';
    return { ...text, why: trace.why };
  }
  if (!info) {
    trace.asked.push('volume');
    const got = await ask(books(`volumes/${encodeURIComponent(it.id || '')}`, key));
    Object.assign(trace, { volumeStatus: got.status, volumeFailed: got.failed || '' });
    info = got.body?.volumeInfo?.seriesInfo || null;
  }
  if (!info) {
    Object.assign(trace, { from: 'nothing', series: '', seriesNo: 0 });
    trace.why = whyNone(trace);
    return { ...text, why: trace.why };
  }
  const first = (info.volumeSeries || [])[0] || {};
  const no = numberIn(info);
  Object.assign(trace, {
    seriesId: first.seriesId || '', orderNumber: first.orderNumber ?? '',
    bookDisplayNumber: info.bookDisplayNumber || '', shortSeriesBookTitle: info.shortSeriesBookTitle || '',
    bookType: first.seriesBookType || '',
  });
  if (first.seriesId && !seriesNames.has(first.seriesId)) trace.asked.push('series name');
  const canonical = await seriesName(first.seriesId, key);
  Object.assign(trace, { nameStatus: canonical.status, nameFailed: canonical.failed || '' });
  const named = [canonical.name
    // last resort, and the reason it is last: this field is a book title as often
    // as it is a series name
    || (info.shortSeriesBookTitle
      ? seriesIn(info.shortSeriesBookTitle, [VOLUME_ON_THE_END])?.series || info.shortSeriesBookTitle.trim()
      : '')]
    // and a number is not a name, wherever it came from: `seriesIn` already
    // refused one, and the plain fallback beside it took it anyway (2.14.80)
    .map((n) => (/^[\d\s.#-]*$/.test(n || '') ? '' : n))[0];
  const same = named.toLowerCase() === text.title.toLowerCase();
  const out = { title: text.title, series: same ? '' : named, seriesNo: same || !named ? 0 : no };
  Object.assign(trace, {
    from: out.series ? (canonical.name ? 'series name' : 'short title') : (named ? 'the book itself' : 'nothing'),
    series: out.series, seriesNo: out.seriesNo,
  });
  trace.why = out.series ? '' : whyNone(trace);
  return { ...out, why: trace.why };
}

// A search answer names the series in the title's brackets ("The Final Empire
// (Mistborn, #1)") or in the subtitle ("The Stormlight Archive, Book 2"), and
// where it names neither, Google's own seriesInfo does. All three are read here,
// and the brackets come off the title so the album tag does not carry them.
const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
const numberOf = (raw) => {
  const s = (raw || '').trim().toLowerCase();
  if (/^\d{1,3}$/.test(s)) return Number(s);
  return WORDS[s] || ROMAN[s] || 0;
};
// A numeral in words or Roman letters is a word of its own, or "Asterix" read as
// series "Asteri" volume 10 and "Someone" as series "Some" volume 1.
const NO = '\\d{1,3}|\\b(?:[ivx]{1,4}|one|two|three|four|five|six|seven|eight|nine|ten)';
const LABEL = 'book|bk\\.?|vol\\.?|volume|part|no\\.?|nr\\.?|deel';
// Only these shapes count as a series. Anything else in brackets — "(Unabridged)",
// "(Penguin Classics)" — is not one, and guessing there would be worse than silence.
const VOLUME_ON_THE_END = {
  // Mistborn, #1 · The Stormlight Archive, Book 2 · The Expanse #1 · Discworld 8
  // · The Dark Tower V. The number has to be there; what announces it need not be.
  re: new RegExp(`^(.+?)[,:]?\\s*(?:#\\s*|(?:${LABEL})\\s*#?\\s*)?(${NO})$`, 'i'),
  numberFirst: false,
};
const SHAPES = [
  VOLUME_ON_THE_END,
  // Book 3 of The Expanse · Volume Two in the Wheel of Time Series
  { re: new RegExp(`^(?:${LABEL})\\s*(${NO})\\s+(?:of|in)\\s+(.+)$`, 'i'), numberFirst: true },
  // A Mistborn Novel · An Expanse Story
  { re: /^an?\s+(.+?)\s+(?:novel|novella|story|mystery|thriller|adventure|book)$/i, numberFirst: false },
  // The Wheel of Time Series
  { re: /^(.+?)\s+(?:series|saga|cycle)$/i, numberFirst: false },
];
const seriesIn = (chunk, shapes = SHAPES) => {
  const text = (chunk || '').replace(/\s+/g, ' ').trim();
  for (const { re, numberFirst } of shapes) {
    const m = text.match(re);
    if (!m) continue;
    const name = (numberFirst ? m[2] : m[1])
      .replace(/[\s,:]+$/, '')
      // "Series" describes; "Saga" and "Cycle" are part of names like The Twilight Saga
      .replace(/\s+series$/i, '')
      // "in the Wheel of Time" is a sentence around the name; "of The Expanse"
      // hands over a name that begins with its own article, so the capital stays
      .replace(/^the\s+/, '')
      .trim();
    const no = numberOf(numberFirst ? m[1] : m[2]);
    // "Book 1 of 3" is not a series called "Book 1 of", and a number is not a name
    const empty = !name || /^\d+$/.test(name) || new RegExp(`^(?:${LABEL}|#)\\b`, 'i').test(name);
    if (!empty && name.length <= 60) return { series: name, seriesNo: no };
  }
  return null;
};
// What the words of a result say, on their own: no request, no Google series data.
export function seriesOf(info = {}) {
  const title = info.title || '';
  // the brackets at the end of a title, if that is what they hold
  const bracket = title.match(/^(.*\S)\s*[([]([^()[\]]+)[)\]]\s*$/);
  const inBracket = bracket ? seriesIn(bracket[2]) : null;
  const clean = inBracket ? bracket[1] : title;
  const found = inBracket || seriesIn(info.subtitle);
  return {
    title: clean,
    series: found ? found.series : '',
    seriesNo: found ? found.seriesNo : 0,
    from: found ? (inBracket ? 'title' : 'subtitle') : '',
  };
}

// One book, asked about and reported on: what Google sent, what was read from it,
// and how many requests it took. For the report in Settings — Google can only be
// asked with the owner's key, from the owner's server.
export async function probeSeries(books) {
  const out = [];
  for (const b of books) {
    const trace = { title: b.title, author: b.author, has: b.series || b.tag_series || '' };
    try {
      const results = await lookup(b, '', trace);
      if (!results.length) trace.from = 'no result';
    } catch (e) {
      trace.error = e.message;
    }
    out.push(trace);
  }
  return out;
}

// What one tag write reports, for the bar that follows it. Every write has its
// own: two writers sharing one count is what made a bar read "193 / 157".
export const newTagProgress = () => ({ running: false, done: 0, total: 0, current: '', written: 0, error: '' });
const IDLE = newTagProgress();

// One writer per book, not one per server: two books — two series — can be
// written at the same time, since each write only ever touches its own files. The
// same book twice would be two writers on one file, which is worse than a wait.
const writers = new Map(); // book id -> the progress of the write running on it

export const writeProgress = (id) => writers.get(Number(id)) || IDLE;
export const anyWriting = () => writers.size > 0;

export async function applyMetadata(book, pick, writeTags, sink = null) {
  if (writeTags && writers.has(book.id)) {
    throw new Error('That book is already being written. Wait for it to finish.');
  }
  const progress = sink || newTagProgress();
  // registered before the first await, so a poll right after the request sees it
  if (writeTags) {
    Object.assign(progress, { running: true, done: 0, total: 0, current: '', written: 0, error: '' });
    writers.set(book.id, progress);
  }
  try {
    return await apply_(book, pick, writeTags, progress);
  } finally {
    // whatever failed, the bar must stop spinning
    progress.running = false;
    if (writeTags) writers.delete(book.id);
  }
}

async function apply_(book, pick, writeTags, progress) {
  let cover = book.cover;
  // A cover pasted into the dialog is a decision already taken; a thumbnail is
  // only what a lookup offered. So the paste wins, and it wins silently: the
  // owner who pastes art over a looked-up result means the art they pasted.
  //
  // Only a name `POST /api/cover` handed out, though. This is the one place a
  // cover can be named from outside, and what it writes is read back by a route
  // that asks for no password — so a pick of `../../etc/passwd` would have made
  // an admin's save into a file the whole network could fetch.
  if (pick.cover) {
    if (!storedCover(pick.cover)) throw new Error('That is not a cover this app stored.');
    cover = pick.cover;
  } else if (pick.thumbnail) {
    // A cover that will not download must not stop the metadata being applied —
    // and the address came in a request, so it is fetched the careful way
    // (`outbound.js`): https only, nothing on this network, no redirects, a
    // timeout and a ceiling. This was the one outbound call in the app with no
    // timeout at all.
    const got = await picture(pick.thumbnail.replace('http://', 'https://'));
    // Named for what the bytes are, not for what came with them. This read the
    // Content-Type and called everything that was not `image/png` a `.jpg`, so a
    // WebP — which is what a thumbnail is increasingly served as, and which
    // `picture()` accepts along with every other `image/*` — was written into
    // covers/ under a name that lied about it twice over: Express types that
    // route's answer from the extension, and the tidy-up keeps `.jpg` and
    // `.png` and would have swept it up as neither.
    //
    // The same test the paste route uses, so the two ways a cover can arrive are
    // answered alike: JPEG or PNG, decided by the magic bytes, and anything else
    // is not kept. A picture that cannot be used is the case the line below already
    // covers — the metadata is worth saving without it.
    const kind = got.bytes ? pictureKind(got.bytes) : null;
    if (kind && kind.ext) {
      cover = crypto.createHash('md5').update(got.bytes).digest('hex') + kind.ext;
      fs.writeFileSync(path.join(DATA_DIR, 'covers', cover), got.bytes);
    }
    // `got.error` is not raised: the metadata is worth saving without the picture
  }

  // author and genre stay as the folder tree named them: they are the navigation
  // keys, and a scan derives them from the folders anyway. Only the tag gets pick.
  // The series is the tag kind, not the folder kind: it names the series without
  // moving the book. Moving it is Edit metadata's Series field, which is a folder.
  //
  // An empty `series` means "nothing to say": a lookup whose series was
  // unticked sends one, and that must leave the book's series alone. Taking a
  // series *off* is `clearSeries`, which only the edit dialog sends, when its
  // field held one and was emptied. Without it there was no way to remove a
  // series that lived only in the tags — the owner's "Series · 123" (2.14.80).
  const clearing = pick.clearSeries === true;
  const series = clearing ? '' : (pick.series || book.tag_series || '');
  // one number, and the series the book is shown under has first claim on it: a
  // book living in a series folder must not be reordered inside it by a number
  // that belongs to another series entirely
  const numbers = pick.series && (!book.series || book.series.toLowerCase() === pick.series.toLowerCase());
  db.prepare(`UPDATE books SET title = ?, narrator = ?, year = ?, description = ?, cover = ?,
              tag_series = ?, series_no = ? WHERE id = ?`)
    .run(pick.title || book.title, pick.narrator || book.narrator,
         pick.year || book.year, pick.description || book.description, cover,
         series, clearing ? 0 : (numbers ? (pick.seriesNo || 0) : book.series_no || 0), book.id);

  if (!writeTags) return { written: 0 };

  {
    // A cover is either a file this app keeps or a picture beside the audio
    // (cover.jpg and its kind). Both go into the files: the Needs tags list
    // counts what the FILES carry, so skipping the second kind left a book asking
    // for a cover it already had, for ever. Resolved by the same rule that serves
    // it, so a path this app would not show is not one it writes into MP3s.
    const artPath = coverFile(cover) || null;
    const artBuf = artPath ? fs.readFileSync(artPath) : null;
    const artKind = artBuf ? pictureKind(artBuf) : null;
    const art = artBuf && artKind?.ext
      ? { imageBuffer: artBuf, mime: 'image/' + artKind.what.toLowerCase(), type: { id: 3 }, description: '' }
      : null;
    const author = pick.author || book.author;
    const description = pick.description || book.description || '';
    const tags = {
      album: pick.title || book.title,
      // every file of a book carries the book title, not "018 of 132"; the track
      // number orders them and the player numbers the list itself
      title: pick.title || book.title,
      artist: author,
      performerInfo: author, // TPE2, the album artist
      year: pick.year || book.year,
      // the genre folder is what this library is organised by, and a Google
      // category only becomes one once the admin picks it and the book moves there
      genre: book.genre,
      composer: pick.narrator || book.narrator || '',
      // the grouping frame is where the series lives, with its number on the end
      // the way the app reads one back: without this the next scan, which trusts
      // the files, would drop the series again
      ...(series ? { contentGroup: series + (pick.seriesNo ? ` ${pick.seriesNo}` : '') } : {}),
      ...(description ? { comment: { language: 'eng', text: description } } : {}),
      ...(art ? { APIC: art } : {}),
    };
    // an empty value would write an empty frame, which reads back as "present"
    for (const [k, v] of Object.entries(tags)) if (!v) delete tags[k];
    // A series taken off comes out of the files too, or the next scan — which
    // trusts the files — reads it straight back. An empty grouping is how
    // node-id3 removes that frame (measured: the frame is gone afterwards), and
    // an empty SERIES text is one the scan skips.
    if (clearing) {
      tags.contentGroup = '';
      tags.userDefinedText = [{ description: 'series', value: '' }];
    }
    const files = db.prepare('SELECT path FROM tracks WHERE book_id = ? ORDER BY idx').all(book.id)
      .map((t) => t.path).filter((p) => p.toLowerCase().endsWith('.mp3'));
    progress.total = files.length;
    const unwritten = [];
    // renumber in the order the tracks already play, zero padded to at least two digits
    const width = Math.max(2, String(files.length).length);
    const total = String(files.length).padStart(width, '0');
    try {
      // handed to worker threads: the queue in tagpool decides how many run at
      // once, so this may ask for every file of the book at the same time
      await Promise.all(files.map(async (file, i) => {
        const trackNumber = `${String(i + 1).padStart(width, '0')}/${total}`;
        progress.current = path.basename(file);
        if (await writeTag(file, { ...tags, trackNumber })) progress.written++;
        else unwritten.push(path.basename(file));
        progress.done++;
      }));
    } catch (e) {
      progress.error = e.message;
    }
    // A file that would not be written is a failure, and it used to be silence:
    // `writeTag` answers false for an unwritable file, nobody counted the falses,
    // and a book where every single write failed came back as `written: 0` with
    // no error at all — which the whole-collection run then counted as a book
    // done. "Finished: 0 file(s) tagged in 200 book(s)" was a true sentence
    // nobody could act on.
    if (unwritten.length && !progress.error) {
      progress.error = `${unwritten.length} of ${files.length} file(s) could not be written`
        + ` — the first is ${unwritten[0]}`;
    }
    // and the row may only claim what the files really carry: it is what Needs
    // tags counts, so a part-written book that claims everything leaves that list
    // for good while its files are still missing the tags
    if (progress.written && !unwritten.length) {
      const present = [
        ['album', tags.album], ['title', tags.title], ['artist', tags.artist], ['album artist', tags.performerInfo],
        ['narrator', tags.composer], ['genre', tags.genre], ['year', tags.year],
        ['description', tags.comment?.text], ['cover', tags.APIC], ['track no', true],
      ].filter(([, v]) => v).map(([k]) => k).join(',');
      db.prepare('UPDATE books SET tagged = ? WHERE id = ?').run(present, book.id);
    }
  }
  return { written: progress.written, failed: progress.error ? 1 : 0, why: progress.error || '' };
}
