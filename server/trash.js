import fs from 'node:fs';
import path from 'node:path';
import { db, getLibraries, inTransaction, getSetting } from './db.js';
import { audioFiles, addOne } from './scan.js';
import { beginFileWork, fileProgress, moveFolder, destinationFor, genreFolders, clean,
  explainFileError, fromImportFolder, pruneEmptyParents, forgetCandidate } from './import.js';

export const KEEP_DAYS = 30;

const bookOr404 = (id) => {
  const book = db.prepare('SELECT * FROM books WHERE id = ?').get(Number(id));
  if (!book) throw new Error('Book not found');
  return book;
};

// Move a book to where its new genre, author, series and title say it belongs,
// keeping its row so the listened state and playback position survive.
export async function moveBook(id, { genre, author, series, title }) {
  const book = bookOr404(id);
  return relocate(book, destinationFor({ genre, author, series, title }),
    { genre, author: clean(author), series: clean(series) || null, title: clean(title) });
}

// Filing a book under another genre, from the metadata lookup: only the genre
// folder changes, so the author, series and folder names it already has stay.
export async function moveToGenre(id, genre) {
  const book = bookOr404(id);
  const to = genreFolders().find((g) => g.genre === genre);
  if (!to) throw new Error(`Unknown genre: ${genre}`);
  const from = genreFolders().find((g) => g.genre === book.genre);
  const rel = from ? path.relative(path.resolve(from.path), path.resolve(book.path)) : '';
  if (!rel || rel.startsWith('..')) {
    throw new Error(`Cannot tell where ${book.title} sits inside its genre folder — use Move… instead`);
  }
  return relocate(book, path.join(to.path, rel),
    { genre, author: book.author, series: book.series, title: book.title });
}

// Taking the last book out of an author or series folder leaves that folder
// standing empty, where it would still be listed as an author with nothing in
// it. Drop those, never the genre folder: that one is the library's top level.
function dropEmptyParents(bookPath) {
  const here = path.resolve(bookPath);
  const gf = genreFolders().find((g) => here.startsWith(path.resolve(g.path) + path.sep));
  if (!gf) return;
  const stop = path.resolve(gf.path);
  let dir = path.dirname(here);
  while (dir !== stop && dir.startsWith(stop + path.sep)) {
    try {
      fs.rmdirSync(dir); // throws while anything at all is still in it
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

async function relocate(book, dest, { genre, author, series, title }) {
  if (dest === book.path) throw new Error('That is where the book already is');
  if (fs.existsSync(dest)) throw new Error(`There is already a folder at ${dest}`);
  if (!fs.existsSync(book.path)) throw new Error(`The book's folder is gone: ${book.path}`);

  beginFileWork();
  try {
    // the folder first: if the move fails the database still says where it is
    await moveFolder(book.path, dest);
    try {
      inTransaction(() => {
        db.prepare('UPDATE books SET path = ?, genre = ?, author = ?, series = ?, title = ? WHERE id = ?')
          .run(dest, genre, author, series || null, title, book.id);
        // A picture beside the audio is named by its full path, so it moves with
        // the folder (2.15.183). Left as it was it named a file no longer there,
        // the shelf drew a placeholder, and a rescan kept the stale name for ever.
        const old = `file:${path.resolve(book.path)}${path.sep}`;
        if (String(book.cover || '').startsWith(old)) {
          db.prepare('UPDATE books SET cover = ? WHERE id = ?')
            .run(`file:${path.join(path.resolve(dest), book.cover.slice(old.length))}`, book.id);
        }
        // one prepared statement, not one per track: a book can hold hundreds
        const move = db.prepare('UPDATE tracks SET path = ? WHERE id = ?');
        for (const t of db.prepare('SELECT id, path FROM tracks WHERE book_id = ?').all(book.id)) {
          move.run(path.join(dest, path.relative(book.path, t.path)), t.id);
        }
      });
    } catch (e) {
      // the rows were rolled back, so put the folder back where they say it is
      await moveFolder(dest, book.path).catch(() => {});
      throw e;
    }
    dropEmptyParents(book.path);
    return { dest };
  } catch (err) {
    // in words, not in libuv's
    const e = explainFileError(err, 'That move');
    fileProgress.error = e.message;
    throw e;
  } finally {
    fileProgress.running = false;
  }
}

// The trash lives inside the library entry the book came from, so a delete is a
// rename on the same filesystem and never a copy of gigabytes. Its name starts
// with a dot, which the scanner already skips.
function trashRootFor(bookPath) {
  // resolve both sides: a library path is stored as typed, a book path is built
  // with path.join, so the two can differ in separators alone
  const book = path.resolve(bookPath);
  const entry = getLibraries().find((l) => {
    const root = path.resolve(l.path);
    return book === root || book.startsWith(root + path.sep);
  });
  if (!entry) throw new Error(`That book is not inside a library folder: ${bookPath}`);
  return path.join(path.resolve(entry.path), '.trash');
}

export async function deleteToTrash(id, stamp) {
  const book = bookOr404(id);
  if (!fs.existsSync(book.path)) throw new Error(`The book's folder is gone: ${book.path}`);
  const dest = path.join(trashRootFor(book.path), `${stamp}-${path.basename(book.path)}`);

  beginFileWork();
  try {
    const files = audioFiles(book.path).length
      || db.prepare('SELECT COUNT(*) AS n FROM tracks WHERE book_id = ?').get(book.id).n;
    await moveFolder(book.path, dest);
    try {
      inTransaction(() => {
        db.prepare(`INSERT INTO trash (was_path, trash_path, genre, author, series, title, files, deleted_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(book.path, dest, book.genre, book.author, book.series, book.title, files, new Date(stamp).toISOString());
        db.prepare('DELETE FROM tracks WHERE book_id = ?').run(book.id);
        db.prepare('DELETE FROM progress WHERE book_id = ?').run(book.id);
        db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
      });
    } catch (e) {
      await moveFolder(dest, book.path).catch(() => {});
      throw e;
    }
    // a restore recreates whatever folders it needs, so these may go
    dropEmptyParents(book.path);
    return { dest };
  } catch (err) {
    // in words, not in libuv's
    const e = explainFileError(err, 'Moving the book to the trash');
    fileProgress.error = e.message;
    throw e;
  } finally {
    fileProgress.running = false;
  }
}

// An import the admin does not want: into a trash inside the import folder, so it
// is a rename on the same disk, kept the same 30 days and put back where it was.
export async function trashImport(source, stamp) {
  fromImportFolder(source);
  const root = path.resolve(getSetting('importPath'));
  if (path.resolve(source) === root) throw new Error('That is the import folder itself, which this app will not delete.');
  const dest = path.join(root, '.trash', `${stamp}-${path.basename(source)}`);
  beginFileWork();
  try {
    const files = audioFiles(source).length;
    await moveFolder(source, dest);
    db.prepare(`INSERT INTO trash (was_path, trash_path, genre, author, series, title, files, deleted_at, came_from)
                VALUES (?, ?, '', '', '', ?, ?, ?, 'import')`)
      .run(source, dest, path.basename(source), files, new Date(stamp).toISOString());
    pruneEmptyParents(source);
    forgetCandidate(source);
    return { dest };
  } catch (err) {
    const e = explainFileError(err, 'Moving the import to the trash');
    fileProgress.error = e.message;
    throw e;
  } finally {
    fileProgress.running = false;
  }
}

export function listTrash(now) {
  return db.prepare('SELECT * FROM trash ORDER BY deleted_at DESC').all().map((t) => ({
    ...t,
    onDisk: fs.existsSync(t.trash_path),
    daysLeft: Math.max(0, KEEP_DAYS - Math.floor((now - Date.parse(t.deleted_at)) / 86400000)),
  }));
}

export async function restoreFromTrash(id) {
  const t = db.prepare('SELECT * FROM trash WHERE id = ?').get(Number(id));
  if (!t) throw new Error('Not in the trash');
  if (!fs.existsSync(t.trash_path)) throw new Error('Those files are no longer in the trash');
  if (fs.existsSync(t.was_path)) throw new Error(`There is already a folder at ${t.was_path}`);

  beginFileWork();
  try {
    await moveFolder(t.trash_path, t.was_path);
    // an import goes back into the import folder, to be offered again, not filed
    if (t.came_from === 'import') {
      db.prepare('DELETE FROM trash WHERE id = ?').run(t.id);
      return { restored: t.was_path };
    }
    // back in the library at once, rather than after a full rescan
    await addOne({ genre: t.genre, author: t.author, series: t.series, dir: t.was_path });
    db.prepare('DELETE FROM trash WHERE id = ?').run(t.id);
    return { restored: t.was_path };
  } catch (err) {
    // in words, not in libuv's
    const e = explainFileError(err, 'Putting the book back');
    fileProgress.error = e.message;
    throw e;
  } finally {
    fileProgress.running = false;
  }
}

// Deleting for real: the files go, the row goes.
export function purge(id) {
  const t = db.prepare('SELECT * FROM trash WHERE id = ?').get(Number(id));
  if (!t) throw new Error('Not in the trash');
  fs.rmSync(t.trash_path, { recursive: true, force: true });
  db.prepare('DELETE FROM trash WHERE id = ?').run(t.id);
  return { purged: 1 };
}

export function emptyTrash() {
  let purged = 0;
  const errors = [];
  for (const t of db.prepare('SELECT id FROM trash').all()) {
    try {
      purged += purge(t.id).purged;
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { purged, errors };
}

// Anything past its keep-days is dropped; called at startup and after a scan.
// One folder that will not go (in use, or a permission) is said and left for
// tomorrow: a throw here ran at startup, outside any route, and an uncaught
// exception ends the process — so the container restarted into the same throw.
export function purgeExpired(now) {
  let purged = 0;
  for (const t of listTrash(now)) {
    if (t.daysLeft !== 0) continue;
    try {
      purged += purge(t.id).purged;
    } catch (e) {
      console.error(`[trash] could not remove ${t.trash_path}: ${e.code || e.message}`);
    }
  }
  return { purged };
}
