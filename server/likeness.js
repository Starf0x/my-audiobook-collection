// How much an incoming book looks like one the library already has, as a
// percentage. Pure: no database, no disk, so a test can feed it plain objects.
//
// The title counts most, then the author, then the series number. Two books of
// one series with the same author and titles that differ by a number ("Book 1",
// "Book 2") are different books, so a series number that disagrees halves it.

const STRIP = /\((?:un)?abridged\)|\[[^\]]*\]|\b(?:unabridged|abridged|audiobook|mp3|m4b|flac)\b/gi;

export const words = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(STRIP, ' ').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

const bigrams = (w) => {
  const s = w.join(' ');
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
};

// 0..1: shared letter pairs, raised to 0.9 when every word of the shorter one is
// in the longer one ("Mistborn" against "Mistborn: The Final Empire").
export function similar(a, b) {
  const wa = Array.isArray(a) ? a : words(a);
  const wb = Array.isArray(b) ? b : words(b);
  if (!wa.length || !wb.length) return 0;
  if (wa.join(' ') === wb.join(' ')) return 1;
  const ga = bigrams(wa);
  const gb = bigrams(wb);
  let both = 0;
  let total = 0;
  for (const [g, n] of ga) { total += n; both += Math.min(n, gb.get(g) || 0); }
  for (const n of gb.values()) total += n;
  const dice = total ? (2 * both) / total : 0;
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  const contained = short.join('').length >= 4 && short.every((w) => long.includes(w));
  return contained ? Math.max(dice, 0.9) : dice;
}

// A folder name often carries a number in front: "01 - The Way of Kings".
export const titleOf = (c) => String(c.album || c.name || '').replace(/^\s*\d{1,3}\s*[-._)]\s*/, '');

// `c` is an import candidate, `b` a row of the books table.
export function likeness(c, b) {
  const title = similar(c._t || titleOf(c), b._t || b.title);
  if (title < 0.4) return 0; // nothing alike enough to be worth a number
  const hint = c.artist || c.where || '';
  let author = b.author ? similar(c.artist || '', b._a || b.author) : 0;
  // no author tag: the author's name in one of the folders around it still counts
  if (author < 0.9 && b.author && words(b.author).every((w) => words(hint).includes(w))) author = 0.9;
  const sa = Number(c.seriesNo) || 0;
  const sb = Number(b.series_no) || 0;
  const series = sa && sb ? (sa === sb ? 1 : 0) : title;
  let pct = 100 * (0.65 * title + 0.25 * author + 0.10 * series);
  if (sa && sb && sa !== sb) pct /= 2;
  return Math.round(pct);
}

// The library book the candidate most looks like, or null under `floor`.
export function bestMatch(c, books, floor = 50) {
  let best = null;
  for (const b of books) {
    const pct = likeness(c, b);
    if (pct >= floor && (!best || pct > best.pct)) best = { pct, book: b };
  }
  return best;
}
