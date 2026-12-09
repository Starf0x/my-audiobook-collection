// The listening page: browse, play, keep your place. Nothing here changes the
// collection, so it is the page to share. The Admin button leads to the full one.
//
// What this page shows the same way the admin page does — the shelves, the
// tiles, the search, Listened, the cover menu — is in browse.js, which loads
// first. What is here is what only this page decides: its own shelves, its own
// cards, and the columns beside them.
const state = { user: localStorage.user || '', genre: null, author: null, series: null, book: null, track: 0 };

// --- admin button -------------------------------------------------------
// One way in for everybody now: the sign-in card asks for a name as well as a
// password, and the administrator's name is one of them. So this button only
// goes there — the page itself sends back anybody who is merely a listener.
//
// It starts hidden and `whoAmI()` shows it to the administrator alone. That is
// tidiness rather than a lock: what keeps a listener out of the admin page is
// the page asking the server and being refused, not this button being absent.
$('#toAdmin').onclick = () => location.assign('/admin');

// --- who is listening ---------------------------------------------------
// Who is listening is the session now, not a name picked from a list: the old
// picker and the "Who is listening?" dialog are gone with the open page they
// belonged to. account.js fills in the name and offers the way out.

// --- shelves ------------------------------------------------------------


// `{ refresh: true }` is coming back to a page that was showing these shelves:
// see `homeOnScreen` in browse.js for why that clears nothing first, and draws
// only if the shelves are still what is on screen when the answer comes.
async function loadHome(opts) {
  const refresh = !!(opts && opts.refresh === true);
  if (!refresh) {
    loadListened();
    $('#q').value = '';
    document.querySelectorAll('#genres li, #authors li').forEach((e) => e.classList.remove('active'));
    $('#authors ul').innerHTML = '';
  }
  const d = await api('/api/home?user=' + encodeURIComponent(state.user));
  if (refresh && !homeOnScreen()) return;
  // The book you are in the middle of, as the card it is everywhere else —
  // cover, series, year, how long, what it is about, and the one button. A
  // tile says the title and a sliver of progress; this is what you actually
  // came back for, so it is what the page opens with.
  const [carryOn, ...alsoGoing] = d.continue;
  const totalCount = d.continue.length + d.recent.length;
  $('#books .list').innerHTML = totalCount === 0
    ? '<div class="empty">Nothing here yet.</div>'
    : (carryOn ? cardFor(carryOn, false, 'carry-on') : '')
      + shelf('Continue listening', alsoGoing, true)
      + shelf('Recently added', d.recent, false);
  $('#books .list').querySelectorAll('.tile').forEach((t) => {
    t.onclick = () => (t.dataset.resume === '1'
      ? playBook(Number(t.dataset.id))
      : openInLibrary(t.dataset.genre, t.dataset.author));
  });
  $('#books .list').querySelectorAll('button[data-play]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); playBook(Number(b.dataset.play)); };
  });
  markPlaying();
  // the card has an author, a year and maybe a genre on it, like any other
  wireCardLinks();
}
$('#home').onclick = loadHome;
// --- the books you are done with ---------------------------------------

async function openInLibrary(genre, author) {
  const gli = [...document.querySelectorAll('#genres li[data-name]')].find((l) => l.dataset.name === genre);
  await selectGenre(genre, gli);
  const ali = [...document.querySelectorAll('#authors li')].find((l) => l.dataset.name === author);
  await selectAuthor(author, ali);
}

// --- browsing -----------------------------------------------------------
async function loadGenres() {
  const raw = await api('/api/genres');
  const list = sortedByOrder(raw);
  $('#genres ul').innerHTML = list.map((g) => {
    const has = (g.series || []).length;
    const renameBtn = state.admin
      ? `<button class="genre-rename ghost" data-name="${esc(g.name)}" title="Rename display label">✎</button>` : '';
    return `<li data-name="${esc(g.name)}">
      <span class="who">${has ? '<span class="twist">▸</span>' : ''}${esc(g.label || g.name)}</span>
      ${renameBtn}<span class="count">${g.books}</span></li>`
      + seriesRows(g);
  }).join('')
    || '<li class="empty">Nothing here yet.</li>';
  $('#genres ul').querySelectorAll('li[data-name]').forEach((li) => {
    li.onclick = (e) => {
      if (e.target.classList.contains('genre-rename')) return promptGenreRename(li.dataset.name);
      // only the arrow folds and unfolds; the name just selects the genre
      if (e.target.classList.contains('twist')) return showSeriesOf(li.dataset.name, !openGenres.has(li.dataset.name));
      selectGenre(li.dataset.name, li);
    };
  });
  $('#genres ul').querySelectorAll('li[data-series]').forEach((li) => {
    li.onclick = () => selectSeries(li.dataset.genre, li.dataset.series, li);
  });
  $('#genres ul').querySelectorAll('li[data-whole]').forEach((li) => {
    li.onclick = () => selectWholeSeries(li.dataset.genre, li.dataset.whole, li);
  });
  for (const g of list) if (openGenres.has(g.name)) showSeriesOf(g.name, true);
  applyGenreDrag($('#genres ul'));
}

async function promptGenreRename(folder) {
  const current = $('#genres ul').querySelector(`li[data-name="${CSS.escape(folder)}"] .who`)?.textContent?.trim() || folder;
  const label = prompt(`Display name for "${folder}" (leave empty to reset to folder name):`, current);
  if (label === null) return;
  await post(`/api/genres/${encodeURIComponent(folder)}/rename`, { label: label.trim() });
  loadGenres();
}

async function selectSeries(genre, series, li) {
  state.genre = genre;
  state.author = null;
  state.series = series;
  document.querySelectorAll('#genres li, #authors li').forEach((e) => e.classList.remove('active'));
  if (li) li.classList.add('active');
  const authors = await api('/api/authors?genre=' + encodeURIComponent(genre));
  $('#authors ul').innerHTML = authors.map((a) =>
    `<li data-name="${esc(a.name)}"><span>${esc(a.name)}</span><span class="count">${a.books}</span></li>`).join('');
  $('#authors ul').querySelectorAll('li').forEach((el) => { el.onclick = () => selectAuthor(el.dataset.name, el); });
  const r = await api(`/api/books?genre=${encodeURIComponent(genre)}&series=${encodeURIComponent(series)}`
    + `&user=${encodeURIComponent(state.user)}`);
  drawBooks(r.books, series, 'Series', r.series);
}

// A whole series, parts and all, for an author who writes in them. No heading of
// its own: given one, drawBooks draws that instead of a head per series, and a
// head per part is the whole point of reading a series this way.
async function selectWholeSeries(genre, parent, li) {
  state.genre = genre;
  state.author = null;
  state.series = null;
  document.querySelectorAll('#genres li, #authors li').forEach((e) => e.classList.remove('active'));
  if (li) li.classList.add('active');
  const authors = await api('/api/authors?genre=' + encodeURIComponent(genre));
  $('#authors ul').innerHTML = authors.map((a) =>
    `<li data-name="${esc(a.name)}"><span>${esc(a.name)}</span><span class="count">${a.books}</span></li>`).join('');
  $('#authors ul').querySelectorAll('li').forEach((el) => { el.onclick = () => selectAuthor(el.dataset.name, el); });
  const r = await api(`/api/books?genre=${encodeURIComponent(genre)}&parent=${encodeURIComponent(parent)}`
    + `&user=${encodeURIComponent(state.user)}`);
  drawBooks(r.books, '', 'Series', r.series);
}

async function selectGenre(genre, li) {
  state.genre = genre;
  state.series = null;
  document.querySelectorAll('#genres li').forEach((e) => e.classList.remove('active'));
  if (li) li.classList.add('active');
  const list = await api('/api/authors?genre=' + encodeURIComponent(genre));
  $('#authors ul').innerHTML = list.map((a) =>
    `<li data-name="${esc(a.name)}"><span>${esc(a.name)}</span><span class="count">${a.books}</span></li>`).join('');
  $('#authors ul').querySelectorAll('li').forEach((el) => { el.onclick = () => selectAuthor(el.dataset.name, el); });
  $('#books .list').innerHTML = '<div class="empty">Select an author.</div>';
  show('authors');
}

async function selectAuthor(author, li) {
  state.author = author;
  state.series = null;
  document.querySelectorAll('#authors li').forEach((e) => e.classList.remove('active'));
  if (li) li.classList.add('active');
  const r = await api(`/api/books?genre=${encodeURIComponent(state.genre)}&author=${encodeURIComponent(author)}`
    + `&user=${encodeURIComponent(state.user)}`);
  drawBooks(r.books, '', 'Series', r.series);
  authorHead(state.genre, author, r.books.length);
}

// `states` is what /api/books says each series on the page is missing; the lists
// that do not come from there — Listened, a search — simply have none.
// One book, as a card. Lifted out of `drawBooks` so the home page can draw the
// book you are in the middle of with the same template rather than a second
// copy of it — a card that said something subtly different from every other
// card would be a thing to keep in step for ever.
const cardFor = (b, apart = false, extra = '') => `<div class="card${apart ? ' apart' : ''}${extra ? ` ${extra}` : ''}" data-id="${b.id}" data-started="${b.started ? 1 : 0}">
      <div class="cover" data-glyph="▶">
        <img src="/api/cover/${b.id}?v=${b.coverV || 0}" alt="" loading="lazy" decoding="async"
          onclick="playBook(${b.id})" title="Play or pause">
        ${heart(b.id)}
        <label class="listened">
          <input type="checkbox" ${b.done ? 'checked' : ''} onchange="setListened(${b.id}, this)"> Listened
        </label>
      </div>
      <div>
        <h3><span class="note ${b.done ? 'done' : b.started ? 'part' : 'new'}"
              title="${b.done ? 'Listened' : b.started ? 'Partly listened' : 'Not listened yet'}">&#9835;</span>
          ${esc(b.title)}</h3>
        <div class="sub">${byLine(b)}</div>
        ${seriesLine(b)}
        <div class="sub" style="margin-top:6px">
          ${genreBadge(b)}
          ${yearBadge(b)}
          ${b.narrator ? `<span class="badge">Narrator: ${esc(b.narrator)}</span>` : ''}
          ${b.duration ? `<span class="badge">${hms(b.duration)}</span>` : ''}
          <!-- a fact about the book, so it is shown here and set on the admin
               page: nothing a listener touches changes the collection -->
          ${b.unabridged ? '<span class="badge" title="The whole book, not a shortened reading of it">Unabridged</span>' : ''}
        </div>
        <div class="desc">${esc(b.description) || 'No description.'}</div>
      </div>
      <div class="actions"><button onclick="playBook(${b.id})" data-resume="${b.started || b.done ? 1 : 0}"${b.finished ? ' data-again="1"' : ''}${b.started && !b.finished ? ` data-togo="${100 - (b.percent || 0)}"` : ''}>${b.finished ? '▶ Play again' : b.started ? `▶ ${100 - (b.percent || 0)}% to go` : b.done ? '▶ Resume' : '▶ Play'}</button></div>
    </div>`;

function drawBooks(books, heading, kind = 'Series', states = []) {
  // anything drawn here that is not a search result means the box no longer says
  // what is on screen
  if (kind !== 'Search') $('#q').value = '';
  const howComplete = (name) => {
    const s = states.find((x) => x.name === name);
    return s && s.says
      ? `<div class="series-gap${s.missing.length ? ' missing' : ''}">${esc(s.says)}</div>` : '';
  };
  let html = heading ? `<div class="series-head">${kind} · ${esc(heading)}</div>` + howComplete(heading) : '';
  let series = heading || '';
  // A run of books in no series gets no heading of its own, so nothing marks
  // where the series above it stopped and the cards run together — which is how
  // a standalone book came to read as the next volume of the series above it.
  // A heading separates one run from the next; where there is no heading, this
  // does.
  let apart = false;
  for (const b of books) {
    const author = b.author;
    apart = false;
    if (!heading && (b.series || '') !== series) {
      series = b.series || '';
      // A part names the series it is part of, so a whole series read in one
      // view says which movement each run of books belongs to.
      if (series) {
        html += `<div class="series-head">Series · ${b.parent ? `${esc(b.parent)} · ` : ''}${esc(series)}</div>`
          + howComplete(series);
      } else {
        apart = true;
      }
    }
    html += cardFor(b, apart);
  }
  $('#books .list').innerHTML = html || '<div class="empty">No books.</div>';
  markPlaying();
  // the author, the year and the genre on each card are each a way somewhere
  wireCardLinks();
  show('books');
}


// --- which column is on screen -----------------------------------------
// A phone has room for one of the three columns at a time; this says which, and
// the stylesheet does the rest. A wide screen shows all three and ignores it.
// One step out of the book column: back to the authors of the genre being
// browsed, or to the genres themselves when there is no author on screen.
const outOfBooks = () => (!document.body.classList.contains('maintenance')
  && (state.author || state.series) ? 'authors' : 'genres');

// --- the search box -----------------------------------------------------
// --- the cover's own menu -----------------------------------------------
const showCoverMenu = (book, x, y) => {
  $('#cmTitle').textContent = book.title || 'This book';
  const done = coverMenu.querySelector('[data-act="listened"]');
  if (done) done.textContent = doneNow(book.id) ? '☐ Mark as not listened' : '☑ Mark as listened';
  coverMenu.dataset.id = String(book.id);
  coverMenu.hidden = false;
  // opened at the pointer, then pulled back inside the window
  const box = coverMenu.getBoundingClientRect();
  coverMenu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - box.width - 6))}px`;
  coverMenu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - box.height - 6))}px`;
};
document.addEventListener('contextmenu', (e) => {
  const book = bookOfCover(e.target);
  if (!book) return;
  e.preventDefault();
  showCoverMenu(book, e.clientX, e.clientY);
});
const doneNow = (id) => {
  const tick = tickOf(id);
  if (tick) return tick.checked;
  return !!(state.book && state.book.id === id && state.book.progress && state.book.progress.done);
};

onMenu('restart', async () => {
  const id = Number(coverMenu.dataset.id);
  const wasDone = doneNow(id);
  const tick = tickOf(id);
  hideCoverMenu();
  if (!state.user) return toast('Create or select a user first.');
  try {
    // a book being listened to again has not been listened to: the tick comes off,
    // which is also what clears the place kept in it
    if (wasDone) {
      if (tick) { tick.checked = false; await setListened(id, tick); }
      else await post('/api/listened', { user: state.user, bookId: id, done: false });
    }
    // and then it starts at the top, or the player would pick the old place up
    await post('/api/progress', { user: state.user, bookId: id, trackIdx: 0, position: 0 });
  } catch (e) { return toast(e.message); }
  if (state.book && state.book.id === id) return playTrack(0, 0);
  return playBook(id);
});

onMenu('listened', async () => {
  const id = Number(coverMenu.dataset.id);
  const want = !doneNow(id);
  hideCoverMenu();
  // a card on screen owns the tick, its glyph and its button: let it do the work
  const tick = tickOf(id);
  if (tick) {
    tick.checked = want;
    return setListened(id, tick);
  }
  if (!state.user) return toast('Create or select a user first.');
  try { await post('/api/listened', { user: state.user, bookId: id, done: want }); }
  catch (e) { return toast(e.message); }
  if (state.book && state.book.id === id) {
    state.book.progress = { ...(state.book.progress || { track_idx: 0, position: 0 }), done: want };
  }
  toast(want ? 'Marked as listened.' : 'Marked as not listened.');
  return loadStats();
});

onMenu('download', () => {
  const id = coverMenu.dataset.id;
  hideCoverMenu();
  // a link the browser saves, the same address the player's ⤓ uses
  const a = document.createElement('a');
  a.href = `/api/download/${id}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
});

window.setListened = async function (id, box) {
  if (!state.user) { box.checked = !box.checked; return toast('Pick a name first.'); }
  try {
    await post('/api/listened', { user: state.user, bookId: id, done: box.checked });
    const card = box.closest('.card');
    // unticking cleared the place kept in it, so the card is a fresh book again
    if (!box.checked) card.dataset.started = '0';
    const started = card.dataset.started === '1';
    const note = card.querySelector('.note');
    note.className = 'note ' + (box.checked ? 'done' : started ? 'part' : 'new');
    note.title = box.checked ? 'Listened' : started ? 'Partly listened' : 'Not listened yet';
    const play = card.querySelector('.actions button[onclick^="playBook"]');
    if (play) {
      play.dataset.resume = box.checked || started ? '1' : '0';
      markPlaying();
    }
    loadStats();
  } catch (e) {
    box.checked = !box.checked;
    toast(e.message);
  }
};

// Nothing is drawn until somebody is signed in, so this page does not start
// itself: `account.js` calls it once it knows who is asking. There is no name
// to pick any more — the session says who you are.
window.begin = async () => {
  await loadGenres();
  await loadStats();
  await loadHome();
  // after the shelves, so it is the genre that ends up on screen
  await openGenreAsked();
  // pre-fill the search box from the URL ?q= parameter (used by Prowlarr links)
  const urlQ = new URLSearchParams(location.search).get('q');
  if (urlQ && $('#q')) {
    $('#q').value = urlQ;
    $('#q').dispatchEvent(new Event('input'));
  }
  // admin-only: load Prowlarr scheduled search results into the sidebar
  if (state.admin) loadMaintenance().catch(() => {});
};

async function loadMaintenance() {
  const [d, reqData] = await Promise.all([
    fetch('/api/prowlarr/schedule').then(r => r.ok ? r.json() : null).catch(() => null),
    fetch('/api/requests').then(r => r.ok ? r.json() : null).catch(() => null),
  ]);
  const results = d?.lastResult?.results || [];
  const requests = reqData?.requests || [];
  if (!results.length && !requests.length) return;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let html = '';

  if (results.length) {
    const ran = d.lastResult.ran ? new Date(d.lastResult.ran).toLocaleString() : '';
    html += `<li style="padding:.2rem .5rem;font-size:.75rem;color:var(--dim,#888)">Prowlarr · ${esc(ran)}</li>`;
    html += results.slice(0, 10).map(r => {
      const dl = r.downloadUrl
        ? `<a href="${esc(r.downloadUrl)}" target="_blank" rel="noreferrer noopener" title="Download">↓</a>`
        : '';
      const appHref = `/?q=${encodeURIComponent(r.series || '')}`;
      return `<li style="padding:.3rem .5rem;font-size:.85rem;line-height:1.3">
        <span style="display:block;font-weight:500">
          <a href="${esc(appHref)}" title="Search in library">${esc(r.series)} #${esc(String(r.part))}</a>
        </span>
        <span style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;color:var(--dim,#888)">${esc(r.title)}</span>
        ${dl ? `<span style="margin-top:.15rem;display:block">${dl}</span>` : ''}
      </li>`;
    }).join('');
    if (results.length > 10)
      html += `<li style="padding:.2rem .5rem;font-size:.75rem;color:var(--dim,#888)">${results.length - 10} more — <a href="/prowlarr">view all</a></li>`;
  }

  if (requests.length) {
    html += `<li style="padding:.2rem .5rem;font-size:.75rem;color:var(--dim,#888);margin-top:${results.length ? '.5rem' : '0'}">Requested books</li>`;
    html += requests.map(r => {
      const badge = r.state === 'filled'
        ? '<span style="color:var(--ok,green);font-size:.75rem;margin-left:.2rem" title="Filled">✓</span>'
        : r.state === 'declined'
        ? '<span style="color:var(--dim,#888);font-size:.75rem;margin-left:.2rem" title="Declined">✗</span>'
        : '';
      const searchBtn = r.state === 'open'
        ? `<button data-rid="${r.id}" style="font-size:.7rem;cursor:pointer;padding:.1rem .35rem;border:1px solid var(--border,#888);border-radius:.2rem;background:none">Search</button>`
        : '';
      const right = searchBtn || esc(r.author || '');
      return `<li style="display:flex;justify-content:space-between;gap:8px;align-items:center;background:var(--panel2);border-radius:8px;margin-bottom:5px;padding:5px 10px;cursor:default;font-size:.85rem" data-req="${r.id}">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">${esc(r.title)}${badge}</span>
        <span style="color:var(--dim,#888);font-size:.8rem;white-space:nowrap;flex:none">${right}</span>
        <div class="req-res-${r.id}" style="display:none;font-size:.8rem;padding:.2rem 0"></div>
      </li>`;
    }).join('');
  }

  $('#maintTitle').hidden = false;
  $('#maintRows').hidden = false;
  $('#maintRows').innerHTML = html;
  $('#maintRows').querySelectorAll('button[data-rid]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.rid;
      btn.disabled = true;
      btn.textContent = '…';
      const container = document.querySelector('.req-res-' + id);
      try {
        const res = await fetch('/api/requests/' + id + '/search', { method: 'POST' });
        const data = res.ok ? await res.json() : null;
        if (container) {
          container.style.display = '';
          if (!data || !data.results.length) {
            container.textContent = 'Nothing found on Prowlarr.';
          } else {
            container.innerHTML = data.results.map(r =>
              '<div style="padding:.1rem 0">' +
              (r.downloadUrl ? '<a href="' + esc(r.downloadUrl) + '" target="_blank" rel="noreferrer noopener">↓</a> ' : '') +
              esc(r.title) +
              '</div>'
            ).join('');
          }
        }
      } catch { if (container) { container.style.display = ''; container.textContent = 'Search failed.'; } }
      btn.textContent = 'Search';
      btn.disabled = false;
    });
  });
}

