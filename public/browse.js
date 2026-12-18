// Browsing the collection: the parts the listening page and the admin page do
// the same way.
//
// The two pages are different jobs — one plays books and changes nothing, the
// other files and tags and deletes — but they show the same shelves, the same
// tiles, the same search, the same Listened section and the same cover menu.
// Those were two copies for a long time, one in shelf.js and one in app.js,
// and twenty-two declarations of them had drifted to byte-identical. Two copies
// of a thing that must agree is a way of finding out later that it does not.
//
// **Load it first.** Both page scripts use `$`, `api`, `post`, `esc`, `toast`
// and `hms` in their own top-level code, so those have to exist before either
// runs. What this file does not have is anything a page must decide for itself:
// `state`, `drawBooks`, `loadHome`, `loadGenres`, the genre and author columns
// and the cover menu's contents all stay with the page, and the functions here
// call them by name. That is the whole seam — this file asks the page for what
// only the page knows, and the page never reaches back in here.

const $ = (s) => document.querySelector(s);

const api = async (url, opts) => {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
};

const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const toast = (msg) => { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2600); };

const hms = (s) => !s ? '' : `${Math.floor(s / 3600)}h ${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}m`;

// folder names and Google descriptions land in markup; a quote or < would break the card
const esc = (s) => String(s ?? '').replace(/[&<>"]/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// --- the line of numbers under everything --------------------------------
async function loadStats() {
  const s = await api('/api/stats?user=' + encodeURIComponent(state.user));
  $('#status').innerHTML = [
    [s.books, 'audiobooks'], [s.files, 'files'], [s.done, 'listened'], [s.todo, 'not listened'],
    [s.hours ?? 0, 'hours'], [s.heard ?? 0, 'hours listened'],
  ].map(([n, label]) => `<span><strong>${n.toLocaleString()}</strong> ${label}</span>`).join('')
    // which build is answering, so "is this the new one?" has an answer on screen
    + (s.version ? `<span class="ver">v${esc(s.version)}</span>` : '');
}

// --- shelves and their tiles ---------------------------------------------
// A book with no art of its own gets a cover drawn from its title, so every
// tile in the row is a cover.
// Where a kept place came from, said only when it was not this page.
//
// A player signs in as one listener and writes every position it keeps against
// that name, whoever is actually in the room — so a book somebody else was
// listening to turns up on your own shelf, under your own name, with nothing to
// explain it. The owner had one and answering "whose is this?" meant reading the
// source. A place kept by the page needs no label; one kept by a player is the
// case worth naming, so only that is drawn.
const PLACED_BY = {
  'music-assistant': ['Music Assistant', 'A player wrote this place, not this page. Music Assistant signs in as one '
    + 'listener and keeps every position against that name, whoever is listening.'],
  'home-assistant': ['Home Assistant', 'Home Assistant wrote this place, not this page.'],
};
const placedBy = (b) => {
  const said = PLACED_BY[b.via];
  return said ? `<div class="a via" title="${esc(said[1])}">↷ ${esc(said[0])}</div>` : '';
};

// Render 1–5 filled stars for a popularity score (null = no data).
const starsHtml = (n) => {
  if (!n || n < 1) return '';
  const filled = Math.round(n);
  return `<span class="pop-stars" title="Popularity: ${filled} out of 5">${'★'.repeat(filled)}${'☆'.repeat(5 - filled)}</span>`;
};

const tile = (b, resumable) => {
  const at = Math.min(b.track_idx + 1, b.tracks || 1);
  // how far in, in time: counting tracks would stand full from the first minute
  // of a book that is one long file
  const pct = b.percent ?? (b.done ? 100 : 0);
  // and for such a book "Track 1 of 1" says nothing, so it says the time instead
  const how = b.done ? 'Listened'
    : b.tracks > 1 ? `Track ${at} of ${b.tracks}`
      : `${hms(b.into || 0) || '0h 00m'} of ${hms(b.duration) || '—'}`;
  return `<div class="tile" data-id="${b.id}" data-genre="${esc(b.genre)}" data-author="${esc(b.author)}"
       data-resume="${resumable ? 1 : 0}" title="${esc(b.title)}">
    <img src="/api/cover/${b.id}?v=${b.coverV || 0}" alt="" loading="lazy" decoding="async">
    ${heart(b.id)}
    <div class="t">${esc(b.title)}</div>
    <div class="a">${byLine(b)}</div>
    ${b.series ? `<div class="a series-of">${esc(b.series)}${b.series_no ? ' · book ' + b.series_no : ''}</div>` : ''}
    ${starsHtml(b.popularity_stars)}
    ${resumable ? `<div class="tbar"><div style="width:${pct}%"></div></div>
      <div class="a">${how}</div>
      ${placedBy(b)}
      <button class="tplay" data-play="${b.id}" data-resume="1"${b.finished ? ' data-again="1"' : ''}>${b.finished ? '▶ Play again' : '▶ Resume'}</button>` : ''}
  </div>`;
};

const shelf = (title, items, resumable) => !items.length ? '' :
  `<div class="shelf" data-shelf="${esc(title)}"><div class="shelf-title">${title}</div>
     <div class="tiles">${items.map((b) => tile(b, resumable)).join('')}</div></div>`;

// Which series a book is in — or, just as usefully, that it is in none.
//
// This drew the line only when there was a series, so a standalone book showed
// nothing there at all. Cards stack, and the eye reads the last series it was
// told about as still applying: The owner had *Warbreaker* sitting under
// *Oathbringer*'s "The Stormlight Archive · book 3" and the page gave him no
// reason to think otherwise. Absence is not a statement. Saying *Standalone* is.
const seriesLine = (b) => (b.series
  ? `<div class="sub series-of">Series · ${esc(b.series)}${b.series_no ? ` · book ${b.series_no}` : ''}</div>`
  : '<div class="sub no-series" title="This book is not part of a series">No Series</div>');

// --- asking for a book the collection has not got --------------------------
//
// Both pages carry the same button and the same dialog, so the behaviour is
// here rather than twice. The administrator asks the same way as anybody else:
// a list of what is wanted is worth having whoever wrote it.

const askedRow = (r) => {
  const state = r.state === 'filled'
    ? `<span class="badge tagged">Here now${r.bookTitle ? ` · ${esc(r.bookTitle)}` : ''}</span>`
    : r.state === 'declined'
      ? `<span class="badge untagged" title="${esc(r.said || '')}">Not this one</span>`
      : '<span class="badge">Waiting</span>';
  return `<li>
    <span><strong>${esc(r.title)}</strong><span class="sub"> ${esc(r.author)}</span></span>
    <span>${state}</span>
  </li>`;
};

async function drawMyRequests() {
  const box = $('#askMine');
  if (!box) return;
  const d = await api('/api/requests/mine').catch(() => ({ mine: [] }));
  const mine = d.mine || [];
  box.innerHTML = mine.length
    ? `<div class="col-title">What you have asked for</div><ul class="asked">${mine.map(askedRow).join('')}</ul>`
    : '';
}

// The news, said once. A book that arrived or a request that was turned down is
// a thing that happened while you were not looking, so it is a toast on the way
// in rather than a badge to be noticed — and the server is told it has been
// said, or it would be said again on every page for ever.
async function sayWhatHappened() {
  const d = await api('/api/requests/mine').catch(() => null);
  const news = (d && d.news) || [];
  if (!news.length) return;
  for (const r of news) {
    if (r.state === 'filled') {
      toast(`“${r.bookTitle || r.title}” is here — it is in your Favourites.`);
    } else {
      toast(`“${r.title}” is not one that will be added${r.said ? `: ${r.said}` : '.'}`);
    }
  }
  post('/api/requests/seen', { ids: news.map((r) => r.id) }).catch(() => {});
}

function wireAsking() {
  const open = $('#askForBook');
  if (!open) return;
  open.onclick = async () => {
    $('#askSaid').textContent = '';
    await drawMyRequests();
    $('#askDlg').showModal();
    $('#askAuthor').focus();
  };
  $('#closeAsk').onclick = () => $('#askDlg').close();
  $('#doAsk').onclick = async () => {
    const author = $('#askAuthor').value.trim();
    const title = $('#askTitle').value.trim();
    const note = $('#askNote').value.trim();
    $('#askSaid').textContent = '';
    if (!author || !title) { $('#askSaid').textContent = 'An author and a title, please — both.'; return; }
    try {
      const r = await post('/api/requests', { author, title, note });
      // Asking twice for the same book is one request. Said plainly, or the
      // second ask looks as though it did nothing.
      toast(r.again ? 'You have already asked for that one — it is still on the list.'
        : 'Asked. The administrator has been told.');
      $('#askAuthor').value = '';
      $('#askTitle').value = '';
      $('#askNote').value = '';
      await drawMyRequests();
    } catch (e) {
      $('#askSaid').textContent = e.message;
    }
  };
}

// --- the three things on a card that are also a way somewhere --------------
//
// A card already names the author, the year and (where it is not obvious) the
// genre. Each of those is the start of the next question — *what else has this
// one written*, *what else is from 2015*, *what else is in Fantasy* — and the
// answer was to read the word, find it in a column and click that. Searching
// made it worse: a result from any shelf at all, and the only way back to where
// it lives was to notice the author's name and go hunting.
//
// So each of the three is a button. `data-` attributes rather than an inline
// `onclick`, because these carry names — an author called *O'Brian* ends an
// inline handler's string argument in the middle, and the handler that follows
// is whatever the rest of the name happens to spell.
const byLine = (b) => (b.genre && b.author
  ? `<button class="linkish by-author" data-genre="${esc(b.genre)}" data-author="${esc(b.author)}"
      title="Everything by ${esc(b.author)}, on their own shelf">${esc(b.author)}</button>`
  : esc(b.author || ''));

const yearBadge = (b) => (b.year
  ? `<button class="badge linkish" data-year="${esc(b.year)}"
      title="Every book in the collection from ${esc(b.year)}">${esc(b.year)}</button>`
  : '');

// On every card, wherever it is drawn. It used to be left off a view of one
// genre, as a word repeated on every card — but on a phone the genre column is
// not on screen, so an author's books said nothing about where they were, and
// The owner asked for it back everywhere (2.14.48). `/api/books` sends it now, like
// every other route.
//
// Read from the payload, never from `state.genre`, which is what the *column*
// has selected: a search run after browsing an author once came back carrying
// the genre from before.
const genreBadge = (b) => (b.genre
  ? `<button class="badge linkish" data-genre="${esc(b.genre)}"
      title="Everything in ${esc(b.genre)}">${esc(b.genre)}</button>`
  : '');

// Every book of one year, across the whole collection. Not a shelf, so it has
// no genre and no author selected — which is also what makes the genre badge
// appear on each card, since none of them is the obvious one any more.
async function booksOfYear(year) {
  const books = await api(`/api/year?year=${encodeURIComponent(year)}`).catch(() => []);
  state.genre = null;
  state.author = null;
  state.series = null;
  document.querySelectorAll('#genres li, #authors li').forEach((e) => e.classList.remove('active'));
  $('#authors ul').innerHTML = '';
  await drawBooks(books, `${year} · ${books.length} book${books.length === 1 ? '' : 's'}`, 'Year');
}

// Where an author's books are, said above them: `Fantasy · Stephen King · 5
// books`, with the genre a way into it. A wide screen says the same with the two
// columns beside it; a phone shows one column at a time, so after a tap on an
// author the books arrived with nothing to say whose shelf this was or which
// genre it is in. The same head as a year's, so the two read as one family.
function authorHead(genre, author, count) {
  $('#books .list').insertAdjacentHTML('afterbegin', `<div class="series-head where">
    <button class="linkish" data-genre="${esc(genre)}" title="Everything in ${esc(genre)}">${esc(genre)}</button>
    · ${esc(author)} · ${count} book${count === 1 ? '' : 's'}</div>`);
  wireCardLinks();
}

// A genre asked for on a page that has no columns — the genre in the player on
// `/player` or `/ha` — arrives here, written down by `goToGenre` in `player.js`.
// Read once and forgotten, so a reload does not open it again.
async function openGenreAsked() {
  let genre = '';
  try {
    genre = sessionStorage.openGenre || '';
    sessionStorage.removeItem('openGenre');
  } catch { /* a private window: nothing was kept */ }
  if (!genre) return;
  const li = [...document.querySelectorAll('#genres li[data-name]')].find((l) => l.dataset.name === genre);
  await selectGenre(genre, li);
}

// Hung on after each draw, the way the cover handlers are. One pass over the
// three kinds, so a card drawn by either page's `drawBooks` behaves the same.
function wireCardLinks() {
  const list = $('#books .list');
  if (!list) return;
  list.querySelectorAll('.by-author').forEach((el) => {
    el.onclick = (e) => { e.stopPropagation(); openInLibrary(el.dataset.genre, el.dataset.author); };
  });
  list.querySelectorAll('[data-year]').forEach((el) => {
    el.onclick = (e) => { e.stopPropagation(); booksOfYear(el.dataset.year); };
  });
  list.querySelectorAll('[data-genre]:not([data-author])').forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      const li = [...document.querySelectorAll('#genres ul li[data-name]')]
        .find((g) => g.dataset.name === el.dataset.genre);
      selectGenre(el.dataset.genre, li);
    };
  });
}

// --- coming back, after listening somewhere else --------------------------
// A place in a book is kept on the server, so listening on a phone moves it for
// every page — but nothing here ever read it again. The player wrote every ten
// seconds and no shelf was redrawn, so a desktop left open showed where you were
// when you opened it, for as long as you left it open.
//
// Worse than stale: `playBook` short-circuits for the book already in the bar
// and plays from this tab's own `currentTime`, which is then written back. A
// desktop with a book open, paused, would overwrite a place the phone had moved
// on. So the place is picked up *before* a press can happen, not after.
//
// `visibilitychange` is the phone and the switched tab; `focus` is the desktop
// window behind another window, where the tab never stopped being visible. Both,
// and a few seconds between, because they fire together as often as not.
//
// **Only after actually going away.** A page that has just loaded gets a `focus`
// of its own, and that is not somebody returning — it is the page starting. The
// player carries a book from one page of the app to the next and starts it
// playing, and at the moment that focus arrives the audio has not begun, so this
// read the server's place and called `playTrack(…, false)` over the top of it:
// the book went silent on every move between pages. `plays-on` caught it, which
// is what a real browser is for.
let wentAway = false;
let lookedBack = 0;
const comingBack = () => {
  if (document.hidden || !wentAway || Date.now() - lookedBack < 3000) return;
  wentAway = false;
  lookedBack = Date.now();
  // the bar first: it owns the book, and it is what a press would act on
  window.placeMayHaveMoved?.();
  // and the shelves, only when they are what is on screen. Somewhere else in
  // the library is where the reader put themselves, and redrawing over that
  // would be this page taking the view back off them.
  // The card counts as well as the shelf. The first of *Continue listening* is
  // drawn as a card now, so a reader with exactly one book on the go had no
  // shelf at all — and coming back stopped refreshing for the very person it
  // was written for, who had one book and was listening to it on their phone.
  //
  // As a refresh, and that matters (2.14.104): the shelves are on screen *now*,
  // but the answer takes a moment, and in that moment the reader — or the page
  // itself, opening a genre asked for from `/player` — may have gone somewhere
  // else. A plain `loadHome` cleared the columns first and drew the shelves over
  // whatever had arrived meanwhile; `plays-on` caught it once in four runs, the
  // genre opened and then wiped. A refresh clears nothing and draws only if the
  // shelves are still what is on screen when the answer comes.
  if ($('#books .list')?.querySelector('[data-shelf="Continue listening"], .card.carry-on')) {
    window.loadHome?.({ refresh: true });
  }
};
// Whether the home shelves are what the book column shows.
function homeOnScreen() {
  return !!$('#books .list')?.querySelector('[data-shelf], .card.carry-on');
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) wentAway = true; else comingBack();
});
window.addEventListener('blur', () => { wentAway = true; });
window.addEventListener('focus', comingBack);

// --- what has been listened to -------------------------------------------
// A section of its own in the column beside the genres: the row is not there
// while there is nothing on it, and pressing it puts those books in the pane —
// the same cards as anywhere else, so a finished book can be played again from
// here without going looking for it.
async function loadListened() {
  const books = await api('/api/listened?user=' + encodeURIComponent(state.user)).catch(() => []);
  $('#listenedCount').textContent = books.length;
  // the title goes with the row: a heading over nothing is not a section
  $('#listenedTitle').hidden = !books.length;
  $('#listenedRows').hidden = !books.length;
  return books;
}

$('#listenedList').onclick = async () => {
  // this view browses by author, so the authors column stays where it is
  document.body.classList.remove('maintenance');
  document.querySelectorAll('#genres li').forEach((e) => e.classList.remove('active'));
  $('#listenedList').classList.add('active');
  state.genre = null;
  state.author = null;
  state.series = null;
  const books = await loadListened();
  state.listenedBooks = books;
  if (!books.length) {
    $('#authors ul').innerHTML = '';
    $('#books .list').innerHTML = '<div class="empty">You have not finished a book yet.</div>';
    return show('books');
  }
  // the authors of those books in the middle column, with how many each
  const authors = [...new Set(books.map((b) => b.author))].sort((a, b) => a.localeCompare(b));
  $('#authors ul').innerHTML = authors.map((name) => `<li data-name="${esc(name)}">
      <span class="who">${esc(name)}</span>
      <span class="count">${books.filter((b) => b.author === name).length}</span></li>`).join('');
  $('#authors ul').querySelectorAll('li').forEach((li) => {
    li.onclick = () => listenedOf(li.dataset.name, li);
  });
  await drawBooks(books, `${books.length} book${books.length === 1 ? '' : 's'}`, 'Listened');
};

// What one author has been listened to, in the order a series reads: the series
// line above each group is drawBooks' own, so a series says which book it is.
async function listenedOf(name, li) {
  document.querySelectorAll('#authors li').forEach((e) => e.classList.remove('active'));
  if (li) li.classList.add('active');
  const books = (state.listenedBooks || []).filter((b) => b.author === name)
    .sort((a, b) => (a.series || '').localeCompare(b.series || '')
      || (a.series_no || 0) - (b.series_no || 0)
      || a.title.localeCompare(b.title));
  await drawBooks(books, '');
}

// The name of the app is the way back to the shelves, wherever you are. Called
// rather than handed over, because each page declares its own `loadHome` and
// this file is loaded before either of them: naming it here would be reading it
// before it exists.
$('#brand').onclick = () => loadHome();

// --- the genre column ----------------------------------------------------
// Each genre lists its series underneath it: a series belongs to a genre, and a
// reader looking for the next book of one is not looking for its author first.
// Which genres are showing their series. Kept in the browser, so the column
// looks the same when you come back to it.
const openGenres = new Set(JSON.parse(localStorage.openGenres || '[]'));
const rememberOpen = () => { localStorage.openGenres = JSON.stringify([...openGenres]); };

// Folding a genre open or shut. Both pages had this, alike but for one line —
// the admin page called `rememberOpen()` where the listening page wrote the same
// localStorage line out in full — so the 2.8.0 sweep, which took the ones that
// were byte-identical, left it behind. Two copies of a thing that must agree is
// how they come to disagree, whatever the reason they are two.
//
// The rows it hides are matched on `data-genre`, which every row under a genre
// carries: the series, and since 2.9.0 the parts and the series above them.
function showSeriesOf(genre, open) {
  if (open) openGenres.add(genre); else openGenres.delete(genre);
  rememberOpen();
  document.querySelectorAll(`#genres li[data-genre="${CSS.escape(genre)}"]`).forEach((li) => { li.hidden = !open; });
  const row = [...document.querySelectorAll('#genres li[data-name]')].find((l) => l.dataset.name === genre);
  const twist = row && row.querySelector('.twist');
  if (twist) twist.textContent = open ? '▾' : '▸';
}

// The series under a genre, and the parts under a series that has them.
//
// An author who writes in parts gives `Serie / Onderdeel / Boek`: the part is
// the series — it is what numbers the books — and the one above it groups. The
// genre's own fold shows the lot; a part does not get a fold of its own, because
// a third one in a column this narrow costs more than it explains, and the
// indent already says which series a part belongs to. The parent row is a row,
// though: pressing it shows every book of the whole series at once, which is the
// thing the parts are parts of.
function seriesRows(g) {
  const all = g.series || [];
  const loose = all.filter((s) => !s.parent);
  const parents = [...new Set(all.filter((s) => s.parent).map((s) => s.parent))].sort();
  const row = (s, deep) => `<li class="series-in-genre${deep ? ' in-part' : ''}" hidden
      data-genre="${esc(g.name)}" data-series="${esc(s.name)}"${s.parent ? ` data-parent="${esc(s.parent)}"` : ''}>
      <span class="who">${esc(s.name)}</span><span class="count">${s.books}</span></li>`;
  return parents.map((p) => {
    const mine = all.filter((s) => s.parent === p);
    const books = mine.reduce((n, s) => n + s.books, 0);
    return `<li class="series-in-genre is-parent" hidden
        data-genre="${esc(g.name)}" data-whole="${esc(p)}">
        <span class="who">${esc(p)}</span><span class="count">${books}</span></li>`
      + mine.map((s) => row(s, true)).join('');
  }).join('') + loose.map((s) => row(s, false)).join('');
}

// --- which column is on screen -------------------------------------------
const show = (col) => {
  document.body.dataset.col = col;
  // the button says where it goes, not just "back"
  $('#backCol').textContent = outOfBooks() === 'authors' ? '‹ Authors' : '‹ Genres';
};
$('#backGenres').onclick = () => show('genres');
$('#backCol').onclick = () => show(outOfBooks());
$('#toBooks').onclick = () => show('books');

// --- the search box ------------------------------------------------------
// The words are looked for in anything a book is filed or described by, and the
// results take over the book column. Emptying the box puts back what was there.
let searchSoon;

async function runSearch() {
  const q = $('#q').value.trim();
  if (!q) {
    if (state.series) return selectSeries(state.genre, state.series, null);
    if (state.author) return selectAuthor(state.author, null);
    return loadHome();
  }
  const rows = await api(`/api/search?q=${encodeURIComponent(q)}&user=${encodeURIComponent(state.user)}`);
  document.body.classList.remove('maintenance');
  if (!rows.length) {
    $('#books .list').innerHTML = `<div class="empty">Nothing matches "${esc(q)}".</div>`;
    show('books');
    return;
  }
  await drawBooks(rows, `${q} · ${rows.length} book${rows.length === 1 ? '' : 's'}`, 'Search');
}
$('#q').oninput = () => { clearTimeout(searchSoon); searchSoon = setTimeout(runSearch, 200); };
$('#q').onkeydown = (e) => {
  if (e.key === 'Escape') $('#q').value = '';
  if (e.key !== 'Enter' && e.key !== 'Escape') return;
  clearTimeout(searchSoon);
  runSearch();
};

// --- the cover menu ------------------------------------------------------
// Right-click a cover — or hold it, on a phone, where there is no right button —
// and everything a cover can offer beyond playing is there: over again, the
// Listened tick, the whole book, and on the admin page its metadata.
const coverMenu = $('#coverMenu');

const bookOfCover = (el) => {
  const img = el.closest('img, .tile');
  if (!img) return null;
  if (img.id === 'pCover') return state.book ? { id: state.book.id, title: state.book.title } : null;
  const tile = img.closest('.tile');
  if (tile) return { id: Number(tile.dataset.id), title: tile.querySelector('.t')?.textContent || '' };
  const card = img.closest('.card');
  const play = card && card.querySelector('[onclick^="playBook"]');
  if (!play) return null;
  // the heading carries a note glyph saying how far along the book is: the words
  // are the text of the heading itself, not of the span inside it
  const words = [...(card.querySelector('h3')?.childNodes || [])]
    .filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(' ');
  return { id: Number(play.getAttribute('onclick').match(/\d+/)[0]), title: words.trim() };
};

const hideCoverMenu = () => { coverMenu.hidden = true; };

// no right button on a touch screen: hold the cover instead
let held = null;

let fromHold = false;
document.addEventListener('touchstart', (e) => {
  const book = bookOfCover(e.target);
  if (!book) return;
  const at = e.touches[0];
  held = setTimeout(() => {
    held = null;
    fromHold = true;
    showCoverMenu(book, at.clientX, at.clientY);
  }, 550);
}, { passive: true });
for (const ended of ['touchend', 'touchmove', 'touchcancel']) {
  document.addEventListener(ended, () => { clearTimeout(held); held = null; }, { passive: true });
}
// Lifting the finger after a hold sends a click at the cover: without swallowing
// it the tap would start the book and shut the menu it had just opened. Captured,
// so it never reaches the picture underneath.
document.addEventListener('click', (e) => {
  if (coverMenu.contains(e.target)) return;
  if (fromHold) {
    fromHold = false;
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  hideCoverMenu();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCoverMenu(); });
window.addEventListener('scroll', hideCoverMenu, true);

// Only the admin page has the last two of these, so an item that is not there is
// not wired: one block of code, two pages.
const onMenu = (act, fn) => {
  const button = coverMenu.querySelector(`[data-act="${act}"]`);
  if (button) button.onclick = fn;
};

// Whether this book is ticked off, as far as the page knows: the tick on its card
// if a card is on screen, otherwise what the player was told when it loaded it.
const tickOf = (id) => document.querySelector(`.card .listened input[onchange*="setListened(${id},"]`);

// Both pages load this file; `account.js` calls these once it knows who is
// signed in, since neither means anything before that.
window.wireAsking = wireAsking;
window.sayWhatHappened = sayWhatHappened;

// --- genre list drag-and-drop reordering ----------------------------------
// Saved order: an array of genre folder names in the user's chosen sequence.
// New genres (not in the saved list) sort after the saved ones, alphabetically.
const genreOrderKey = 'genreOrder';

function sortedByOrder(list) {
  const saved = JSON.parse(localStorage[genreOrderKey] || 'null');
  if (!saved) return list;
  return [...list].sort((a, b) => {
    const ia = saved.indexOf(a.name), ib = saved.indexOf(b.name);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

// Collects the genre li and all its series children as one moveable group.
function genreGroup(ul, name) {
  const main = ul.querySelector(`li[data-name="${CSS.escape(name)}"]`);
  const series = [...ul.querySelectorAll(`li[data-genre="${CSS.escape(name)}"]`)];
  return main ? [main, ...series] : series;
}

// The ✎ on a genre row, on both the listening page and the admin page. Only the
// label shown changes; the folder and the books in it stay as they are.
async function promptGenreRename(folder) {
  // the name without the ▸ that folds a genre with series: reading the whole
  // `.who` put the arrow into the box, and OK on it saved "▸Fantasy" as the label
  const who = $('#genres ul').querySelector(`li[data-name="${CSS.escape(folder)}"] .who`);
  const current = (who ? [...who.childNodes].filter((n) => !n.classList?.contains('twist'))
    .map((n) => n.textContent).join('').trim() : '') || folder;
  const label = prompt(`Display name for "${folder}" (leave empty to reset to folder name):`, current);
  if (label === null) return;
  try {
    await post(`/api/genres/${encodeURIComponent(folder)}/rename`, { label: label.trim() });
  } catch (e) {
    toast(e.message);
    return;
  }
  loadGenres();
}

function applyGenreDrag(ul) {
  let dragging = null;

  ul.querySelectorAll('li[data-name]').forEach((li) => {
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      dragging = li.dataset.name;
      e.dataTransfer.effectAllowed = 'move';
      li.classList.add('genre-dragging');
    });
    li.addEventListener('dragend', () => {
      if (dragging) ul.querySelector(`li[data-name="${CSS.escape(dragging)}"]`)?.classList.remove('genre-dragging');
      ul.querySelectorAll('li.genre-drag-over').forEach((el) => el.classList.remove('genre-drag-over'));
      dragging = null;
    });
  });

  ul.addEventListener('dragover', (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const target = e.target.closest('li[data-name]');
    if (!target || target.dataset.name === dragging) return;
    ul.querySelectorAll('li.genre-drag-over').forEach((el) => el.classList.remove('genre-drag-over'));
    target.classList.add('genre-drag-over');
  });

  ul.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !ul.contains(e.relatedTarget)) {
      ul.querySelectorAll('li.genre-drag-over').forEach((el) => el.classList.remove('genre-drag-over'));
    }
  });

  ul.addEventListener('drop', (e) => {
    if (!dragging) return;
    e.preventDefault();
    const target = e.target.closest('li[data-name]');
    if (!target || target.dataset.name === dragging) return;
    target.classList.remove('genre-drag-over');

    const group = genreGroup(ul, dragging);
    const targetGroup = genreGroup(ul, target.dataset.name);
    // Insert the dragged group after the last row of the target group.
    targetGroup[targetGroup.length - 1].after(...group);

    const newOrder = [...ul.querySelectorAll('li[data-name]')].map((l) => l.dataset.name);
    localStorage[genreOrderKey] = JSON.stringify(newOrder);
  });
}
