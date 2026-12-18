import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFile, parseStream } from 'music-metadata';
import { db, getLibraries, DATA_DIR } from './db.js';
import { lane, pool } from './pool.js';
import { id3Skip } from './id3.js';
import { pictureKind } from './covers.js';

const AUDIO = /\.(mp3|m4a|m4b|ogg|flac|opus)$/i;
const COVER = /^(cover|folder|front)\.(jpg|jpeg|png)$/i;
export const DISC = /^(disc|disk|cd|part|tape)[\s._-]*\d+$/i;

// A dot hides a folder from the app (the trash uses that), and so do the two
// names an import gives a copy it set aside: neither is a book to list.
export const NOT_IMPORTED = 'Not Imported - ';
export const REPLACED = 'Replaced - ';
const setAside = (name) => name.startsWith(NOT_IMPORTED) || name.startsWith(REPLACED);

export const dirs = (p) => fs.readdirSync(p, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !setAside(e.name))
  .map((e) => path.join(p, e.name));

export const audioFiles = (p) => fs.readdirSync(p, { withFileTypes: true })
  .filter((e) => e.isFile() && AUDIO.test(e.name))
  .map((e) => path.join(p, e.name))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

// One listing of a folder, and everything the walk wants to know about it: the
// folders to go into, the ones set aside by an import, its audio, and the kinds
// of file it holds that this app does not read. One readdir instead of the two
// that dirs() and audioFiles() used to make of every folder — and it is what lets
// a scan say why a folder was not counted, instead of the number being short with
// no reason given.
function listing(p) {
  let entries = [];
  try {
    entries = fs.readdirSync(p, { withFileTypes: true });
  } catch (e) {
    return { dirs: [], aside: [], audio: [], others: [], error: e.message };
  }
  const out = { dirs: [], aside: [], audio: [], others: [], error: '' };
  for (const e of entries) {
    const full = path.join(p, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith('.')) continue; // the trash and its kind: never a book
      if (setAside(e.name)) out.aside.push(full);
      else out.dirs.push(full);
    } else if (e.isFile()) {
      if (AUDIO.test(e.name)) out.audio.push(full);
      else if (!e.name.startsWith('.')) {
        const ext = path.extname(e.name).toLowerCase();
        if (ext && !out.others.includes(ext)) out.others.push(ext);
      }
    }
  }
  out.audio.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return out;
}

// iTunes normalisation data ends up in the ID3v1 comment field as hex groups.
const descriptionOf = (c) => {
  const comment = c.comment?.[0];
  const text = ((typeof comment === 'string' ? comment : comment?.text) || '').trim();
  return /^[0-9a-f]{6,8}( +[0-9a-f]{6,8})+$/i.test(text) ? '' : text;
};

// which tags the files themselves carry, so the interface can tell file
// metadata apart from what only lives in the database
const taggedFields = (c) => [
  ['album', c.album], ['title', c.title], ['artist', c.artist], ['album artist', c.albumartist],
  ['narrator', c.composer?.[0]], ['genre', c.genre?.[0]], ['year', c.year],
  ['description', descriptionOf(c)], ['cover', c.picture?.[0]], ['track no', c.track?.no],
].filter(([, v]) => v).map(([k]) => k).join(',');

const NOTHING = {
  title: '', narrator: '', year: '', description: '',
  tagged: '', tagSeries: '', seriesNo: 0, cover: null,
};

// Everything a book's first file says about the book itself. A full read and the
// shortcut for a book that has not changed take the same fields from the same
// parse — only the running time and the track list need every file.
function firstFileMeta(tags) {
  const c = tags.common || {};
  const s = seriesFromTags(tags);
  const meta = {
    title: c.album || c.title || '',
    // the composer frame is where a narrator is kept, and nowhere else: the
    // artist of an audiobook is its author, so falling back to it filled the
    // narrator with the author's name for every file without a composer tag
    narrator: c.composer?.[0] || '',
    year: c.year ? String(c.year) : '',
    description: descriptionOf(c),
    tagged: taggedFields(c),
    tagSeries: s.name,
    seriesNo: s.no,
    cover: null,
  };
  const pic = c.picture?.[0];
  if (pic) {
    const bytes = Buffer.from(pic.data);
    const kind = pictureKind(bytes);
    if (kind && kind.ext) {
      // named after the image itself: the same art keeps its name, new art gets
      // a new one, so a browser may keep it for a long time
      const name = crypto.createHash('md5').update(bytes).digest('hex') + kind.ext;
      // Several books can carry the same art, and with several books being read
      // at once two of them could write this file at the same moment. The name is
      // the hash of the bytes, so whoever wrote it first wrote the right thing.
      const target = path.join(DATA_DIR, 'covers', name);
      try {
        if (!fs.existsSync(target)) fs.writeFileSync(target, bytes);
      } catch { /* another book is writing the same art right now */ }
      meta.cover = name;
    }
  }
  return meta;
}

// cover.jpg, folder.png and their kind, beside the audio
// The last catch in this file that threw its reason away. A folder that cannot
// be listed is not "a book with no cover": it is a share that has gone, or
// permissions that changed, and the scan has somewhere to say so.
// A cover the row already names, unless it is a picture beside the audio that
// has gone: moved, renamed or deleted by hand.
const keptPicture = (cover) => !!cover
  && (!String(cover).startsWith('file:') || fs.existsSync(String(cover).slice(5)));

const localCover = (bookPath) => {
  try {
    const local = fs.readdirSync(bookPath).find((n) => COVER.test(n));
    return local ? 'file:' + path.join(bookPath, local) : null;
  } catch (e) {
    console.log(`Could not look for a cover in ${bookPath}: ${e.code || e.message}`);
    return null;
  }
};

const NOT_AUDIO = 'nothing in it that a reader recognises as audio';

// Reading one file's tags, with one second chance.
//
// The reader starts at the first byte, and a tagger meant for MP3 may have put
// an ID3 tag there on a file that is not one. It will not look past it: no
// container, no length, no tags — which this app reads as a file with no audio
// in it, and which left four of the owner's `.ogg` books showing a length of 0 for
// weeks. `convert.js` learned to step over that tag in 2.3.40 and said so in a
// comment — "and so it does from the scan, which is why such a book shows no
// length either" — and the scan was never taught the same thing. It is here now.
//
// Only ever a second attempt: a file that reads normally is never opened twice,
// and a tag at the front of an MP3 belongs there (`id3Skip` returns 0 for one).
async function tagsOf(file) {
  const tags = await lane(() => parseFile(file));
  if (tags.format?.container) return tags;
  const skip = id3Skip(file);
  if (!skip) return tags;
  try {
    const past = await lane(() => parseStream(
      fs.createReadStream(file, { start: skip }),
      { mimeType: kindOfFile(file) },
    ));
    return past.format?.container ? past : tags;
  } catch {
    // the first answer is the honest one: this file is unreadable, and the
    // caller says so in the words the first attempt gave it
    return tags;
  }
}

// What to tell the reader the stream is, when it can no longer see the name.
const KINDS = {
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.mp3': 'audio/mpeg',
};
const kindOfFile = (file) => KINDS[path.extname(file).toLowerCase()] || 'audio/ogg';

async function firstFileTells(file) {
  try {
    const tags = await tagsOf(file);
    // a rescan takes this path for every book whose files have not changed, so
    // swallowing it here is what kept an unreadable book quiet for ever
    return { ...firstFileMeta(tags), unreadable: tags.format?.container ? '' : NOT_AUDIO };
  } catch (e) {
    return { ...NOTHING, unreadable: e.message || String(e) };
  }
}

// A volume number on the end of a name: "The Dark Tower V" is the fifth book of
// The Dark Tower, whether that name came from a folder or from a tag. Splitting
// it off is what keeps one series from becoming five. A Roman numeral has to be a
// word of its own: without the \b, "Asterix" read as series "Aster", book 9.
const VOLUME = /^(.*?)[\s,._-]*(?:(?:book|vol|volume|part|deel|boek)[\s.]*)?(\d{1,3}|\b[ivxlcdm]{1,7})$/i;
const ROMAN = {
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
  xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16, xvii: 17, xviii: 18, xix: 19, xx: 20,
};

// Whether something can be a series' name. Digits alone cannot: "123" is a
// number some tagger or catalogue put where a name goes, and shown as a series
// it is a heading nobody can explain. The same rule a lookup already applies to
// Google's words ("a number is not a name"), here for what the files say.
export const seriesName = (name) => {
  const s = String(name || '').trim();
  return s && !/^[\d\s.#-]+$/.test(s) ? s : '';
};

const splitVolume = (raw) => {
  const name = (raw || '').trim();
  const m = VOLUME.exec(name);
  if (!m) return { name, no: 0 };
  const prefix = m[1].trim().replace(/[,\-–:._]+$/, '').trim();
  const token = m[2].toLowerCase();
  const no = /^\d+$/.test(token) ? Number(token) : (ROMAN[token] || 0);
  return prefix.length >= 3 && no ? { name: prefix, no } : { name, no: 0 };
};

// A book filed straight under its author has no series folder, but its files
// often say which series it belongs to: iTunes and most audiobook taggers put it
// in the movement name, others in the grouping or a SERIES text frame.
export const seriesFromTags = (tags) => {
  const c = tags.common || {};
  // music-metadata names a TXXX frame by its description — `TXXX:series` — and
  // hands over the text itself. This looked for a bare `TXXX` with the text
  // inside, a shape the reader never produces, so a SERIES frame was never read.
  const txxx = (tags.native?.['ID3v2.4'] || tags.native?.['ID3v2.3'] || [])
    .find((f) => /^TXXX:(series|album series)$/i.test(f.id || ''));
  const said = [c.movement, c.grouping, typeof txxx?.value === 'string' ? txxx.value : txxx?.value?.text]
    .map((v) => (v || '').trim())
    .find((v) => v && v !== c.album && v !== c.title) || '';
  // some taggers put the volume there rather than the series: "The Dark Tower V"
  const v = splitVolume(said);
  // and a number on its own is not a name: a frame holding "123" made a book
  // read as Series · 123, with nothing to say where it came from (2.14.80)
  if (!seriesName(v.name)) return { name: '', no: 0 };
  return { name: v.name, no: Number(c.movementIndex?.no) || v.no };
};

async function readMeta(files, bookPath) {
  const meta = { ...NOTHING, duration: 0, tracks: [], unreadable: [] };
  for (const [i, file] of files.entries()) {
    let tags = {};
    // No { duration: true }: that scans every frame of every file (~4s per MP3).
    // Duration is only used for a badge, so take it when the header offers it for free.
    try {
      tags = await tagsOf(file);
      // The reader does not throw on a file it makes nothing of — it answers with
      // an empty result — so "did it throw" was never the question. A container is
      // what says it read audio, which is the same test the disk check uses.
      if (!tags.format?.container) meta.unreadable.push({ file, why: NOT_AUDIO });
    } catch (e) {
      // and when it does throw, its own words are worth more than any of mine
      meta.unreadable.push({ file, why: e.message || String(e) });
    }
    const c = tags.common || {}, f = tags.format || {};
    meta.duration += f.duration || 0;
    meta.tracks.push({ tagTitle: c.title || '', duration: f.duration || 0 });
    if (i === 0) Object.assign(meta, firstFileMeta(tags));
  }
  if (!meta.cover) meta.cover = localCover(bookPath);
  meta.tracks = namedTracks(meta.tracks, files);
  return meta;
}

// What a track is called. Its title tag only when the tags tell the tracks
// apart: a book whose every file says the same title is a book whose files carry
// the *book's* name, or somebody else's — the owner's "Journey to the Center of the
// Earth" played its thirteen right files under "Jurassic World", a name none of
// them has on disk (2.14.104). This app's own tag write puts the book title in
// every file too, so after one of those every track read as the book. Then the
// file names are what tells them apart, and what the owner sees in his folder.
export function namedTracks(tracks, files) {
  const said = tracks.map((t, i) => (t.tagTitle || '').trim()
    && t.tagTitle.trim() !== path.basename(files[i], path.extname(files[i])) ? t.tagTitle.trim() : '');
  const distinct = new Set(said.filter(Boolean)).size;
  const tagsTellApart = said.every(Boolean) && distinct === said.length && said.length > 1;
  return tracks.map((t, i) => ({
    ...t,
    title: tagsTellApart ? said[i] : path.basename(files[i], path.extname(files[i])),
  }));
}

// Prepared once and reused. Preparing inside the per-book loop held a native
// statement handle for every book and track, which showed up as growing RSS
// across repeated scans of a large library.
const q = {
  bookByPath: db.prepare(`SELECT id, duration, narrator, year, description, cover,
                          tag_series, series_no FROM books WHERE path = ?`),
  trackPaths: db.prepare('SELECT path FROM tracks WHERE book_id = ? ORDER BY idx'),
  touchBook: db.prepare(`UPDATE books SET genre = ?, author = ?, series = ?, parent_series = ?, tagged = ?,
      tag_series = ?, series_no = ?, narrator = ?, year = ?, description = ?, cover = ?
      WHERE id = ?`),
  upsertBook: db.prepare(`INSERT INTO books
      (path, genre, author, series, parent_series, title, narrator, year, description, cover, duration, tagged, tag_series, series_no)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET genre = excluded.genre, author = excluded.author, series = excluded.series,
      parent_series = excluded.parent_series,
      title = excluded.title, narrator = excluded.narrator, year = excluded.year,
      description = excluded.description, cover = excluded.cover, duration = excluded.duration,
      tagged = excluded.tagged, tag_series = excluded.tag_series, series_no = excluded.series_no`),
  idByPath: db.prepare('SELECT id FROM books WHERE path = ?'),
  dropTracks: db.prepare('DELETE FROM tracks WHERE book_id = ?'),
  addTrack: db.prepare('INSERT INTO tracks (book_id, idx, path, title, duration) VALUES (?, ?, ?, ?, ?)'),
  storedTracks: db.prepare('SELECT id, path, title FROM tracks WHERE book_id = ? ORDER BY idx'),
  renameTrack: db.prepare('UPDATE tracks SET title = ? WHERE id = ?'),
  allBookPaths: db.prepare('SELECT id, path FROM books'),
  dropBook: db.prepare('DELETE FROM books WHERE id = ?'),
  // Files a scan could not read go on the same list a disk check writes, since
  // that is where the owner looks for "what is wrong with this book". Only the
  // scan's own verdict is cleared again here: a `gone` or `damaged` from the disk
  // check says more than "its tags read fine now", and must not be wiped by a scan.
  markUnreadable: db.prepare(`INSERT INTO broken (book_id, reason, detail, checked_at)
    VALUES (?, 'unreadable', ?, ?)
    ON CONFLICT(book_id) DO UPDATE SET reason = excluded.reason,
      detail = excluded.detail, checked_at = excluded.checked_at
      WHERE broken.reason = 'unreadable'`),
  clearUnreadable: db.prepare("DELETE FROM broken WHERE book_id = ? AND reason = 'unreadable'"),
};

async function addBook(genre, author, series, bookPath, files = null, force = false, guess = null,
  parentSeries = '') {
  files = files || audioFiles(bookPath);
  if (!files.length) return 0;
  const folderTitle = path.basename(bookPath);
  const existing = q.bookByPath.get(bookPath);
  const known = existing
    ? q.trackPaths.all(existing.id).map((t) => t.path)
    : [];
  // A replaced book keeps every file name, so "same paths" would read as "same
  // book" and the old duration and cover would survive the new copy.
  const unchanged = !force && existing && known.length === files.length && known.every((p, i) => p === files[i]);

  if (unchanged) {
    // One parse of the first file is cheap, and the book takes from it everything
    // it says: the "in MP3" state stays truthful after tags were written outside
    // the app, and so do the values — narrator, year, description, cover — which
    // is where a full read gets them from as well. What the file does not say is
    // left alone, so a title or a description filled in here is not blanked by a
    // scan. The series goes the same way: a book already in the library picks up
    // what a newer version of this app can work out, without its folders changing.
    const told = await firstFileTells(files[0]);
    q.touchBook.run(genre, author, series, parentSeries || '', told.tagged,
      // the files first, then what the folders suggest, then what the book already
      // says: a series filled in from a lookup without writing the files must not
      // be blanked by the next scan either
      // — and a number kept from before that rule is not kept again
      told.tagSeries || (guess ? guess.name : '') || seriesName(existing.tag_series),
      told.seriesNo || (guess ? guess.no : 0) || existing.series_no,
      told.narrator || existing.narrator, told.year || existing.year,
      told.description || existing.description,
      // a picture inside the files wins; then whatever the book already had, so a
      // cover chosen here is not thrown away; then art that has appeared beside
      // the audio since the last scan. A picture beside the audio that is no
      // longer there is not kept (2.15.183): it held its place for ever, and the
      // art beside the audio now was never looked for.
      told.cover || (keptPicture(existing.cover) ? existing.cover : null) || localCover(bookPath),
      existing.id);
    // The names its tracks were given, judged again by the rule that names them
    // now — from what is stored, without reading a file. A book scanned before
    // 2.14.104 kept the one title all its files shared for every track.
    const stored = q.storedTracks.all(existing.id);
    namedTracks(stored.map((t) => ({ tagTitle: t.title })), stored.map((t) => t.path))
      .forEach((t, i) => { if (t.title !== stored[i].title) q.renameTrack.run(t.title, stored[i].id); });
    noteUnreadable(existing.id, files.length,
      told.unreadable ? [{ file: files[0], why: told.unreadable }] : [], true);
    return 1;
  }

  const m = await readMeta(files, bookPath);
  q.upsertBook
    // Folder name wins over the album tag: album tags repeat across a series
    // ("The Belgariad" for all ten books) while folder names identify the book.
    .run(bookPath, genre, author, series, parentSeries || '', folderTitle || m.title, m.narrator, m.year, m.description,
         m.cover, m.duration, m.tagged || '',
         m.tagSeries || (guess ? guess.name : ''),
         m.seriesNo || (guess ? guess.no : 0));

  const id = q.idByPath.get(bookPath).id;
  q.dropTracks.run(id);
  files.forEach((f, i) => q.addTrack.run(id, i, f, m.tracks[i].title, m.tracks[i].duration));
  noteUnreadable(id, files.length, m.unreadable);
  return 1;
}

// What a scan found it could not read, in words, on the list that exists for it.
function noteUnreadable(id, total, bad, onlyFirst = false) {
  // Nothing wrong with what was read — but the shortcut read one file of a book
  // that may be forty, so it clears nothing: only a full read knows enough to
  // take a book off the list.
  if (!bad.length) return onlyFirst ? undefined : q.clearUnreadable.run(id);
  progress.unreadable += bad.length;
  const first = bad[0];
  // a rescan of an unchanged book reads one file, so it may only say that much
  const how = onlyFirst
    ? `The first of ${total} file(s) could not be read`
    : `${bad.length} of ${total} file(s) could not be read`;
  q.markUnreadable.run(id, `${how}. ${path.basename(first.file)}: ${first.why}`,
    new Date().toISOString());
  return undefined;
}

// A folder whose sub-folders are all disc markers is one book split over discs,
// wherever it sits: directly under an author, or under a series folder as well.
// Returns its files in disc order, or null when it is not such a folder.
export function discFiles(dir) {
  if (audioFiles(dir).length) return null;
  const inner = dirs(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (inner.length < 2 || !inner.every((d) => DISC.test(path.basename(d)))) return null;
  return inner.flatMap(audioFiles);
}

// Add one known book straight away, so an import or a restore turns up in the
// library at once instead of after a full scan of everything else.
export async function addOne({ genre, author, series, dir, force }) {
  return addBook(genre, author, series || null, dir, discFiles(dir), !!force);
}

// A library root holds genre folders, so its books sit three levels down. When
// they sit two levels down the root is a genre folder and every author would be
// filed as a genre, which is the easiest mistake to make when picking a folder.
function looksTooDeep(root) {
  for (const child of dirs(root).slice(0, 3)) {
    for (const grand of dirs(child).slice(0, 3)) {
      if (audioFiles(grand).length) return true;
    }
  }
  return false;
}

export const progress = { running: false, done: 0, total: 0, current: '', books: 0, error: '',
  warning: '', skipped: 0, unreadable: 0 };

// What the last scan walked past, and why. In memory: it is a diagnostic for the
// scan that just ran, not a record to keep.
let skippedLast = [];
export const lastSkipped = () => skippedLast;

// A folder that has been filed as a book is no longer walked past, so it goes off
// the list at once rather than waiting for the next scan to agree.
export const forgetSkipped = (dir) => {
  const gone = path.resolve(dir);
  skippedLast = skippedLast.filter((s) => path.resolve(s.path) !== gone);
};

export async function scan(only = '') {
  // running must be true before walking the tree: on a large library that walk
  // takes tens of seconds, and the UI would otherwise read the scan as finished.
  Object.assign(progress, { running: true, done: 0, total: 0, current: '', books: 0, error: '',
    warning: '', skipped: 0, unreadable: 0 });
  skippedLast = [];
  try {
    await walkAndScan(only);
  } catch (e) {
    // an unreadable folder must not escape: the caller does not await scan(),
    // so an unhandled rejection would take the process down
    progress.error = e.message;
  } finally {
    progress.running = false;
  }
  return { books: progress.books };
}

// "The Dark Tower I", "The Dark Tower II", "The Dark Tower III" — one series,
// split over folders that differ only by a volume number. Two of them are enough
// to say so; one on its own is just a title that happens to end in a numeral.
export function seriesFromSiblings(names) {
  const groups = new Map();
  for (const name of names) {
    if (DISC.test(name)) continue; // a disc marker is not a volume of a series
    const { name: prefix, no } = splitVolume(name);
    if (!no) continue;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push({ name, no });
  }
  const out = new Map();
  for (const [prefix, members] of groups) {
    if (members.length < 2) continue;
    for (const m of members) out.set(m.name, { name: prefix, no: m.no });
    // a first volume is often just the series name, with no number at all
    const bare = names.find((n) => n.trim() === prefix);
    if (bare && !out.has(bare)) out.set(bare, { name: prefix, no: 1 });
  }
  return out;
}

// Why a folder the walk went past holds no book it could read. Called only for
// folders that turned out to have nothing, so the extra looking is rare.
// The books inside a folder, when every folder in it is one — audio of its own,
// or discs — and null otherwise. Every one of them, because a folder that is not
// a book means this is something else, and the reader is better served by the
// "deeper than the layout reads" note than by a series with a hole in it.
//
// Whether a folder of books is really a *part* is not decided here: one book
// inside one folder reads equally well as a book nested a level too deep, and
// what settles it is the siblings. The caller asks that.
function parted(dir, seen) {
  if (!seen.dirs.length) return null;
  const parts = [];
  for (const inner of seen.dirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    const below = listing(inner);
    const files = below.audio.length ? below.audio : discFiles(inner);
    if (!files || !files.length) return null;
    parts.push({ dir: inner, files });
  }
  return parts;
}

function whyNothing(dir, seen) {
  if (seen.error) return { reason: 'unreadable', detail: seen.error };
  // a book one level deeper than the layout goes: genre / author / series / book
  // is as deep as it reads, and this is a level below that
  for (const inner of seen.dirs) {
    const below = listing(inner);
    if (below.audio.length || below.dirs.some((d) => listing(d).audio.length)) {
      return {
        reason: 'deeper',
        detail: `the audio is in ${path.basename(inner)}, a folder deeper than `
          + 'genre / author / series / book goes',
      };
    }
  }
  if (seen.others.length) {
    return {
      reason: 'unsupported',
      detail: `holds ${seen.others.join(', ')} — this app reads .mp3 .m4a .m4b .ogg .flac .opus`,
    };
  }
  return { reason: 'empty', detail: 'no audio files in it, and no folder under it that has any' };
}

async function walkAndScan(only) {
  const jobs = [];
  const tooDeep = [];
  const skipped = [];
  // The roots this walk really got to read. Only what sits under one of these may
  // be reconciled away at the end: a root that answered with an error saw no
  // books, and "saw no books" must never mean "there are none".
  const read = [];
  const note = (dir, reason, detail) => {
    if (skipped.length < 500) skipped.push({ path: dir, reason, detail });
  };
  // one library folder, or all of them
  const libs = only
    ? getLibraries().filter((l) => path.resolve(l.path) === path.resolve(only))
    : getLibraries();
  if (only && !libs.length) throw new Error(`Not a library folder: ${only}`);
  for (const lib of libs) {
    if (!fs.existsSync(lib.path)) continue;
    if (!lib.asGenre && looksTooDeep(lib.path)) tooDeep.push(lib.path);
    const root = lib.asGenre ? null : listing(lib.path);
    if (root) {
      // a root that cannot be listed is not an empty root
      if (root.error) {
        note(lib.path, 'unreadable', root.error);
        continue;
      }
      root.aside.forEach((d) => note(d, 'aside', 'set aside by an import, and not offered again'));
      read.push(path.resolve(lib.path));
    }
    for (const genreDir of (lib.asGenre ? [lib.path] : root.dirs)) {
      const genre = path.basename(genreDir);
      const inGenre = listing(genreDir);
      if (inGenre.error) {
        note(genreDir, 'unreadable', inGenre.error);
        continue;
      }
      if (lib.asGenre) read.push(path.resolve(lib.path));
      inGenre.aside.forEach((d) => note(d, 'aside', 'set aside by an import, and not offered again'));
      if (inGenre.audio.length) {
        note(genreDir, 'loose', `${inGenre.audio.length} audio file(s) lying in the genre folder `
          + 'itself: a book has to be in a folder of its own, under an author');
      }
      for (const authorDir of inGenre.dirs) {
        const author = path.basename(authorDir);
        const inAuthor = listing(authorDir);
        inAuthor.aside.forEach((d) => note(d, 'aside', 'set aside by an import, and not offered again'));
        if (inAuthor.audio.length) {
          note(authorDir, 'loose', `${inAuthor.audio.length} audio file(s) lying in the author folder `
            + 'itself: a book has to be in a folder of its own');
        }
        const level3s = inAuthor.dirs;
        // What the folder names say about series, for the books that are not in a
        // series folder. A guess from names, so it names the series and never
        // moves a file: it goes where a series read from the tags goes.
        const guessed = seriesFromSiblings(level3s.map((d) => path.basename(d)));
        for (const level3 of level3s) {
          const guess = guessed.get(path.basename(level3)) || null;
          const inLevel3 = listing(level3);
          inLevel3.aside.forEach((d) => note(d, 'aside', 'set aside by an import, and not offered again'));
          if (inLevel3.audio.length) {
            jobs.push({ genre, author, series: null, dir: level3, files: inLevel3.audio, guess });
          } else if (discFiles(level3)) {
            jobs.push({ genre, author, series: null, dir: level3, files: discFiles(level3), guess });
          } else if (!inLevel3.dirs.length) {
            const why = whyNothing(level3, inLevel3);
            note(level3, why.reason, why.detail);
          } else {
            // A folder holding a single sub-folder is a redundantly nested book,
            // not a series: there is nothing to group.
            const books = inLevel3.dirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
            const series = books.length > 1 ? path.basename(level3) : null;
            // What each of these folders is, before deciding what any of them
            // means: a book of its own, or a folder whose every child is a book.
            const look = books.map((dir) => {
              const inBook = listing(dir);
              const files = inBook.audio.length ? inBook.audio : discFiles(dir);
              return { dir, inBook, files, parts: files && files.length ? null : parted(dir, inBook) };
            });
            // The siblings settle it. One folder holding one book reads just as
            // well as a book nested a level too deep, so a part is only read as
            // one where something here holds two or more books — and then the
            // single-book folder beside it is a part too, because that is plainly
            // what it is. This is how `seriesFromSiblings` reasons one level up.
            const parts = look.some((l) => l.parts && l.parts.length > 1);
            for (const { dir: bookDir, inBook, files, parts: these } of look) {
              if (parts && these) {
                for (const part of these) {
                  jobs.push({
                    genre,
                    author,
                    series: path.basename(bookDir),
                    parentSeries: series || path.basename(level3),
                    dir: part.dir,
                    files: part.files,
                    guess: null,
                  });
                }
                continue;
              }
              if (!files || !files.length) {
                const why = whyNothing(bookDir, inBook);
                note(bookDir, why.reason, why.detail);
                continue;
              }
              jobs.push({ genre, author, series, dir: bookDir, files, guess: series ? null : guess });
            }
          }
        }
      }
    }
  }

  if (tooDeep.length) {
    progress.warning = `${tooDeep.join(', ')} looks like a single genre folder, so its authors are `
      + 'being filed as genres. Tick "Is a Genre" behind it in Settings, or add the folder that '
      + 'contains your genre folders instead.';
  }

  skippedLast = skipped;
  progress.skipped = skipped.length;
  progress.total = jobs.length;
  // Several books at once: the work is waiting for the disk, not thinking.
  await pool(jobs, async (j) => {
    progress.current = path.basename(j.dir);
    // read the count first: "x += await y" reads x before the await, so with
    // several books in flight the additions would overwrite each other
    const added = await addBook(j.genre, j.author, j.series, j.dir, j.files, false, j.guess, j.parentSeries);
    progress.books += added;
    progress.done++;
  });
  // Books whose folder is gone are dropped — but only from a root this walk
  // actually read, and only when the folder really is gone.
  //
  // What this replaces could empty the whole library. `walked` was `!only || …`,
  // and `only` is empty on every ordinary scan, so every book not in `seen` was
  // dropped — and `seen` is empty when there is nothing to walk. A `libraries`
  // setting that will not parse answers `[]` (db.js says so outright), a share
  // that is mounted but unreadable lists nothing, and either one took every book
  // row with it. The files survive that and a rescan puts the books back; what
  // does not come back is everyone's place in them, which the
  // `progress_follows_books` trigger deletes along with the row.
  const seen = new Set(jobs.map((j) => j.dir));
  // A folder that still holds audio is still a book, whatever the walk made of
  // it; one this process cannot read is not evidence of anything, so it stays.
  const stillABook = (dir) => {
    // gone is gone, and that is the case this reconciliation exists for
    if (!fs.existsSync(dir)) return false;
    try {
      return audioFiles(dir).length > 0 || !!discFiles(dir);
    } catch {
      // there, but this process cannot read it: a permission that changed is not
      // a book that went away
      return true;
    }
  };
  if (!read.length) {
    progress.warning = `${progress.warning ? progress.warning + ' ' : ''}`
      + 'No library folder could be read, so nothing was removed from the library. '
      + 'Check that the share is mounted and that Settings still lists it.';
  } else {
    for (const b of q.allBookPaths.all()) {
      const here = path.resolve(b.path);
      if (!read.some((r) => here.startsWith(r + path.sep))) continue;
      if (seen.has(b.path) || stillABook(b.path)) continue;
      q.dropTracks.run(b.id);
      q.dropBook.run(b.id);
    }
  }

  // after the books have been read, which is when there is a count to report
  if (progress.unreadable) {
    progress.warning = `${progress.warning ? progress.warning + ' ' : ''}`
      + `${progress.unreadable} file(s) could not be read — see Broken on disk for which books.`;
  }
}
