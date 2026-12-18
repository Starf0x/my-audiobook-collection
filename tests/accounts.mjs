// accounts — the door, the hearts, and what Discord is told.
//
// The listening page used to answer anybody who could reach it. It is an
// account now: asked for with a reason, approved by the admin, signed in with a
// password, remembered for seven days. This suite drives a real server, because
// the thing being checked is who gets an answer and who does not.
//
// Run: node tests/accounts.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE = path.join(ROOT, 'fixtures', 'accounts-test');
const DATA = path.join(HERE, 'data');
const PORT = 8541;
const BASE = `http://127.0.0.1:${PORT}`;

let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
};

fs.rmSync(HERE, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
process.env.DATA_DIR = DATA;
process.env.PORT = String(PORT);
process.env.ADMIN_USER = 'morgan';
process.env.ADMIN_PASSWORD = 'a very good password';
process.env.QUIET_AFTER_MS = '1500';
process.env.START_DEBOUNCE_MS = '200';

// What would have gone to Discord. The address has to be a real Discord one —
// the app refuses anything else — so the fetch is what is stood in for.
const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('https://discord.com/')) {
    sent.push(JSON.parse(opts.body));
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(url, opts);
};

const { db, setSetting } = await import('../server/db.js');
const { KEY } = await import('../server/notify.js');
setSetting(KEY, 'https://discord.com/api/webhooks/1/abc');
// A book with a file really on disk, because downloading is checked here and a
// book with nothing behind it is refused with a 404 before the rule that decides
// who may take it is ever reached — which is how two checks about that rule came
// to pass without testing it.
const bookDir = path.join(HERE, 'library', 'Fantasy', 'An Author', 'A Book');
fs.mkdirSync(bookDir, { recursive: true });
fs.writeFileSync(path.join(bookDir, '01.mp3'), Buffer.from(`fffb10c4${'00'.repeat(100)}`, 'hex'));
db.prepare(`INSERT INTO books (id, path, genre, author, title, year, duration)
            VALUES (3, ?, 'Fantasy', 'An Author', 'A Book', '2015', 60)`).run(bookDir);
// A second, in another genre and another year, so "every book of 2015" is a
// question with a wrong answer available to it.
db.prepare(`INSERT INTO books (id, path, genre, author, title, year, duration)
            VALUES (4, ?, 'Science Fiction', 'Another Author', 'A Later Book', '2019', 60)`)
  .run(`${bookDir}-later`);
// And a third with no year at all, which is what makes "an empty year is not a
// year" a check that can fail. Without one, every book has a year, so the empty
// string matches nothing whatever the route does and the check passes for the
// absence of data rather than for the guard.
db.prepare(`INSERT INTO books (id, path, genre, author, title, year, duration)
            VALUES (5, ?, 'Fantasy', 'An Author', 'An Undated Book', '', 60)`)
  .run(`${bookDir}-undated`);
db.prepare(`INSERT INTO tracks (book_id, idx, path, title, duration)
            VALUES (3, 0, ?, 'One', 60)`).run(path.join(bookDir, '01.mp3'));
await import('../server/index.js');
await new Promise((r) => setTimeout(r, 800));

const call = async (how, where, body, cookie) => {
  const r = await realFetch(`${BASE}${where}`, {
    method: how,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, body: await r.json().catch(() => ({})), cookies };
};
const get = (where, cookie) => call('GET', where, null, cookie);
const post = (where, body, cookie) => call('POST', where, body, cookie);

// --- the door ------------------------------------------------------------
check('the library is shut to somebody with no account', (await get('/api/genres')).status, 401);
check('so are the shelves', (await get('/api/home')).status, 401);
check('and a book', (await get('/api/books/3')).status, 401);
check('but the page can ask who it is talking to', (await get('/api/account/me')).status, 200);

const asked = await post('/api/account/request', {
  name: 'Bert', password: 'a good long one', knowsAdmin: true,
  reason: 'I live in this house and would like to listen along',
});
check('an account can be asked for', asked.body, { asked: true, name: 'Bert' });
check('Discord is told, with the reason and whether they know the admin',
  [/would like an account/.test(sent[0].content), /live in this house/.test(sent[0].content),
    /they do know/i.test(sent[0].content)], [true, true, true]);
check('and nothing in it can ring a phone', sent[0].allowed_mentions, { parse: [] });
// The reason is what the admin decides on, so the message is checked whole: the
// words as they were written, on their own line, between the name and the line
// about knowing the admin. Testing that the reason appears *somewhere* would
// pass for a message that had lost the line it belongs on.
check('the message reads as the admin will see it', sent[0].content,
  '📩 **Bert** would like an account.'
  + '\n> I live in this house and would like to listen along'
  + '\n_They say they do know the administrator._');

check('asking twice under one name is refused',
  (await post('/api/account/request', { name: 'bert', password: 'another long one', reason: 'because I say so, that is why' })).status, 400);
check('a password that is too short is refused',
  (await post('/api/account/request', { name: 'Ann', password: 'short', reason: 'I would like to listen to the books' })).status, 400);
check('and a reason that says nothing is refused',
  (await post('/api/account/request', { name: 'Ann', password: 'a good long one', reason: 'hi' })).status, 400);

// Two requests arrived whose reason was the sentence printed under the box. It
// is not a reason whatever wrote it there, and the person asking is told so.
check('the page’s own wording is not a reason',
  (await post('/api/account/request', {
    name: 'Ann', password: 'a good long one',
    reason: 'No email address is asked for and none is kept.',
  })).body.error,
  'That is this page’s own wording, not yours. '
  + 'Clear the box and say in your own words why you would like access.');
// A name of its own, and the message asserted rather than the status: with the
// guard taken out, a second try under 'Ann' is refused as a name already taken
// — which is a 400 for quite another reason, and this check passed on it.
check('nor is it, punctuated and cased any other way',
  (await post('/api/account/request', {
    name: 'Ada', password: 'a good long one',
    reason: '  no EMAIL address is asked for, and none is kept  ',
  })).body.error,
  'That is this page’s own wording, not yours. '
  + 'Clear the box and say in your own words why you would like access.');
check('and a sentence that merely mentions email is still a reason',
  (await post('/api/account/request', {
    name: 'Nell', password: 'a good long one',
    reason: 'No email from me, I just live here and would like to listen.',
  })).status, 200);
// and out again, because the check below this reads the waiting list whole and
// an extra name in it would be this check's leavings rather than the app's doing
db.prepare("DELETE FROM users WHERE name = 'Nell'").run();

check('an account nobody has approved cannot sign in',
  (await post('/api/account/signin', { name: 'Bert', password: 'a good long one' })).body.error,
  'That account is waiting for the administrator to approve it.');

// --- the admin -----------------------------------------------------------
const wrongOne = await post('/api/account/signin', { name: 'morgan', password: 'not it' });
check('the admin name with the wrong password is refused', wrongOne.status, 400);
const admin = await post('/api/account/signin', { name: 'morgan', password: 'a very good password' });
check('and with the right one is let in', admin.body, { name: 'morgan', admin: true });
check('the admin sign-in is not announced', sent.filter((s) => /morgan/.test(s.content)).length, 0);

const seen = await get('/api/accounts', admin.cookies);
check('the admin sees who has asked',
  seen.body.accounts.map((a) => [a.name, a.state]), [['Bert', 'pending']]);
check('with the words they wrote', /live in this house/.test(seen.body.accounts[0].reason), true);
check('a listener cannot see that list',
  (await get('/api/accounts')).status, 401);

check('approving says so', (await post('/api/accounts/Bert/state', { state: 'approved' }, admin.cookies)).body.state, 'approved');

// --- the listener --------------------------------------------------------
const bert = await post('/api/account/signin', { name: 'Bert', password: 'a good long one' });
check('an approved account signs in', bert.body.name, 'Bert');
check('and is given a session cookie for a week',
  /^listener=[a-f0-9]{64}$/.test(bert.cookies), true);
check('which Discord is told about', /Bert.*signed in/s.test(sent[sent.length - 1].content), true);
check('the library opens for them', (await get('/api/genres', bert.cookies)).status, 200);
check('but the admin list does not', (await get('/api/accounts', bert.cookies)).status, 403);

// --- a place in a book belongs to whoever kept it --------------------------
// Writing was closed when accounts arrived — `whoWrites` takes the session and
// never a name in the body — and reading was left open. Every shelf, the
// Listened section, the line of numbers, the cards and one book's own progress
// took `?user=`, the page naming itself, and the server answered for it.
//
// The owner found it from the other end: signed in as the administrator, he had
// another listener's book in *Continue listening*. His browser still carried a
// name in `localStorage` from the picker that came before accounts, the page
// sent that, and the server believed it. The same route would have answered
// anybody who typed a name into the address.
{
  // something of Bert's to go looking for
  await post('/api/progress', { bookId: 3, trackIdx: 0, position: 1 }, bert.cookies);
  const asBert = (await get('/api/home', bert.cookies)).body;
  check('Bert has a book on the go', asBert.continue.map((b) => b.id), [3]);
  // and the place says the page kept it, which is what makes one a player kept
  // worth drawing attention to — see `abs-contract` for the other side
  check('and the place says this page kept it',
    [db.prepare("SELECT via FROM progress WHERE user = 'Bert' AND book_id = 3").get().via,
      asBert.continue[0].via], ['page', 'page']);

  // and now the admin asks for it by name
  const asked = (await get('/api/home?user=Bert', admin.cookies)).body;
  check('naming somebody else in the address does not fetch their shelf',
    asked.continue.map((b) => b.id), []);
  check('nor their finished books',
    (await get('/api/listened?user=Bert', admin.cookies)).body.length, 0);
  check('nor the count under the page',
    (await get('/api/stats?user=Bert', admin.cookies)).body.done, 0);
  check('nor the place kept in one book',
    (await get('/api/books/3?user=Bert', admin.cookies)).body.progress, null);
  // and a listener cannot reach across either, which is the direction that matters
  check('and a listener asking after the administrator gets their own answer',
    (await get('/api/home?user=morgan', bert.cookies)).body.continue.map((b) => b.id), [3]);

  // Home Assistant's route asked the same question the same way, and `forHA`
  // lets a request through when no HA_TOKEN is set — which is most installs. So
  // a signed-in listener could ask it for somebody else's places, and
  // `continue.m3u` would hand over the book and the second they stopped at.
  //
  // A second listener is needed to check it at all: with exactly one in the app
  // `haState` answers for them whatever is asked, so a single-listener fixture
  // would pass this without the fix.
  // The second listener and her place are put back afterwards: everything below
  // counts rows, and a fixture one check leaves behind is a later check failing
  // for a reason that has nothing to do with it. (Which is what happened.)
  db.prepare("INSERT OR IGNORE INTO users (name, state) VALUES ('Donna', 'approved')").run();
  db.prepare(`INSERT INTO progress (user, book_id, track_idx, position, done, updated)
              VALUES ('Donna', 3, 0, 30, 0, datetime('now'))
              ON CONFLICT(user, book_id) DO UPDATE SET position = excluded.position`).run();
  const ha = (await get('/api/ha?user=Donna', bert.cookies)).body;
  check('the Home Assistant answer is about whoever asked, not whoever was named',
    ha.continue.map((b) => Math.round(b.position)), [1]);
  // `continue.m3u` hands over the same book from the same `haState`, so it is
  // the one fix and this is where it is checked; the playlist itself needs a
  // book with files, which `plays-on` has and this fixture does not.
  db.prepare("DELETE FROM progress WHERE user = 'Donna'").run();
  db.prepare("DELETE FROM users WHERE name = 'Donna'").run();
}

// --- Unabridged is the book's, not a listener's ---------------------------
// It sits under *Listened* on the card and is a different kind of thing:
// Listened is each listener's own, Unabridged is a fact about the book. So the
// admin states it and everybody sees it, which is the model — a listener changes
// nothing about the collection (§7.12).
{
  check('a book says nothing about it until somebody does',
    (await get('/api/books/3', admin.cookies)).body.unabridged, 0);
  check('the admin can say so',
    (await post('/api/books/3/unabridged', { on: true }, admin.cookies)).body,
    { ok: true, unabridged: true });
  check('and it is what the card is then built from',
    (await get('/api/books/3', admin.cookies)).body.unabridged, 1);
  check('a listener cannot say it',
    (await post('/api/books/3/unabridged', { on: false }, bert.cookies)).status, 403);
  check('and the book still says what the admin said',
    (await get('/api/books/3', admin.cookies)).body.unabridged, 1);
  check('taking it off again is the same one route',
    (await post('/api/books/3/unabridged', { on: false }, admin.cookies)).body.unabridged, false);
  check('and a book that is not there is not there',
    (await post('/api/books/999/unabridged', { on: true }, admin.cookies)).status, 404);
}

// --- the page the admin reads them on ------------------------------------
const pageOf = async (where, cookie) => {
  const r = await realFetch(`${BASE}${where}`, { headers: cookie ? { Cookie: cookie } : {} });
  return { status: r.status, type: (r.headers.get('content-type') || '').split(';')[0], body: await r.text() };
};
const accountsPage = await pageOf('/accounts');
check('the accounts page is served', [accountsPage.status, accountsPage.type], [200, 'text/html']);
check('and it is the accounts page', /id="everyone"/.test(accountsPage.body), true);
check('with a tick per account rather than a button',
  /data-may-listen|accounts\.js/.test(accountsPage.body), true);

// --- the way through to the admin page -----------------------------------
// Shown to the administrator and to nobody else. It ships hidden and `whoAmI()`
// reveals it, so the two things to hold are that the markup carries `hidden`
// and that the answer it is revealed on tells a listener apart from the admin.
// The lock itself is elsewhere — the admin page asks the server and sends back
// anybody who is merely a listener, and every admin route refuses them — and
// these checks are about what is offered, not about what is allowed.
const listenPage = (await pageOf('/')).body;
check('the Admin button ships hidden',
  /<button id="toAdmin"[^>]*\bhidden\b/.test(listenPage), true);
check('and it is not the admin page’s Lock button wearing the same id',
  /id="adminBtn"/.test(listenPage), false);
check('a listener is told they are not the admin',
  (await get('/api/account/me', bert.cookies)).body.admin, false);
check('and the admin is told they are',
  (await get('/api/account/me', admin.cookies)).body.admin, true);
check('a listener asking the admin page’s own route is refused',
  (await get('/api/accounts', bert.cookies)).status, 403);

// --- the page the server hands out is the page the suites read -------------
// Whether browse.js loads before the page's own script, and whether the two
// declare a name in common, is `pages` now: it loads the real scripts into a
// real scope, so a second `const $` is the SyntaxError it would be in a browser
// rather than a regex over the source that guesses at declarations.
//
// `pages` reads those files off the disk, though, and this suite is the one with
// a server running. So what is checked here is the seam between them: the page
// at this URL is the file `pages` drives. Without it the whole of `pages` could
// be reasoning about something nobody is served.
const scripts = (html) => [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1].split("?")[0]);
for (const [where, file] of [['/', 'listen.html'], ['/admin', 'index.html']]) {
  // eslint-disable-next-line no-await-in-loop -- two pages, read one after the other
  const served = scripts((await pageOf(where)).body);
  const onDisk = scripts(fs.readFileSync(path.join(ROOT, 'public', file), 'utf8'));
  check(`${where} serves ${file}, scripts and order alike`, served, onDisk);
  check(`and ${file} is one of the pages that drives`, served.includes('browse.js'), true);
}

// --- the box the reason is typed into ------------------------------------
// Two people, stuck for what to write, copied the sentence under this box and
// sent that as their reason. The placeholder gives them an example instead, and
// must not be the bare "A sentence is enough." that left them with nothing to
// go on. Both pages, because they are two files that have drifted before.
for (const where of ['/', '/admin']) {
  // eslint-disable-next-line no-await-in-loop -- two pages, read one after the other
  const page = (await pageOf(where)).body;
  const box = (page.match(/<textarea[^>]*\bid="gaWhy"[\s\S]{0,300}?>/) || [''])[0];
  const hint = (box.match(/placeholder="([^"]*)"/) || ['', ''])[1];
  check(`the reason box on ${where} shows somebody how to answer`,
    [/autocomplete="off"/.test(box), /for instance/i.test(hint)], [true, true]);
}

// --- the card that asks for the password ---------------------------------
// It must not be a <dialog>, and must never be opened with showModal(). A modal
// dialog takes the browser's top layer and holds it, and a password manager's
// own menu lives in that same layer: Bitwarden re-shows its menu each time it is
// covered, counts five in five seconds, and then warns the reader that the page
// is hijacking it. The card is an ordinary element with `hidden` on it for that
// reason, and this check is what keeps it one.
for (const where of ['/', '/admin']) {
  // eslint-disable-next-line no-await-in-loop -- two pages, read one after the other
  const page = (await pageOf(where)).body;
  const gate = (page.match(/<(\w+)[^>]*\bid="gate"/) || [])[1];
  check(`the sign-in card on ${where} is not a dialog`, gate, 'div');
}
// The comment above it in account.js says all this, so the file is read with its
// comments taken off — otherwise the explanation would pass for the mistake.
const code = fs.readFileSync(path.join(ROOT, 'public', 'account.js'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('and nothing opens it as a modal one', /showModal\s*\(/.test(code), false);
// The backdrop is sized by `.gate` and the card by `.gate-card`. A rule on
// `#gate` beats both, and one left over from when the gate was a <dialog> —
// `width: min(440px, 92vw)` — shrank the full-screen backdrop to the card's old
// width, leaving the card in the corner of a half-covered screen.
const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
check('and nothing sizes the gate by its id', /#gate\b\s*[{,]/.test(css), false);

// Taking the tick off is the approval going away: they cannot sign in, and the
// browsers signed in as them stop being signed in.
const deniedThem = await post('/api/accounts/Bert/state', { state: 'denied' }, admin.cookies);
check('taking the tick off refuses the account', deniedThem.body.state, 'denied');
check('and signs out every browser that was them',
  db.prepare("SELECT COUNT(*) AS n FROM listener_sessions WHERE name = 'Bert'").get().n, 0);
check('whose session is no longer a way in', (await get('/api/genres', bert.cookies)).status, 401);
check('and who cannot sign in again while it is off',
  (await post('/api/account/signin', { name: 'Bert', password: 'a good long one' })).status, 400);
await post('/api/accounts/Bert/state', { state: 'approved' }, admin.cookies);
const backIn = await post('/api/account/signin', { name: 'Bert', password: 'a good long one' });
check('ticking it again lets them straight back in', backIn.status, 200);
check('with everything they had', (await get('/api/favourites', backIn.cookies)).status, 200);
bert.cookies = backIn.cookies;

// --- what a failure tells a stranger -------------------------------------
// `wrap` catches the routes it is put on, which is not all of them. A throw in
// one of the others reached Express's own handler, which answers with the stack
// trace as HTML — absolute server paths and line numbers, to whoever asked.
// `GET /api/books` with no genre threw a SQLite bind error, and an ordinary
// listener could read the path of this file out of the reply.
const noGenre = await pageOf('/api/books', bert.cookies);
check('a question this route cannot take is refused, not a crash',
  [noGenre.status, noGenre.type], [400, 'application/json']);
check('and it says what was missing',
  JSON.parse(noGenre.body).error, 'Say which genre, and which author or series in it.');
check('with both, it answers',
  (await get('/api/books?genre=G&author=A', bert.cookies)).status, 200);
check('the same question to /api/authors is refused the same way',
  (await get('/api/authors', bert.cookies)).status, 400);
check('though a genre that is merely empty is a fair question',
  (await get('/api/authors?genre=', bert.cookies)).status, 200);

// The handler itself, reached by a road that cannot be paved over: a body that
// is not JSON throws inside Express's own parser, before any route of ours runs.
// Nothing this app does can stop that happening, so it is the honest test of
// what a stranger is told when something throws — JSON, and not one word about
// where this app lives on the disk.
const torn = await realFetch(`${BASE}/api/favourites/3`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: bert.cookies },
  body: '{"on": tru',
});
const tornSaid = await torn.text();
check('a torn request body is answered in JSON, not a stack trace',
  [torn.status, (torn.headers.get('content-type') || '').split(';')[0]],
  [400, 'application/json']);
check('and nothing in it says where this app lives',
  /file:\/\/|\.js:\d+|\bat \w+ \(|<html/i.test(tornSaid), false);

// A torn body carries its own 400, so it goes down the branch that passes a
// refusal's own words through. The other branch — an error with no status,
// which is a bug in this app rather than a bad question — cannot be reached on
// demand, because reaching it means finding a bug. So it is read instead: that
// branch must answer with the fixed sentence and never with anything the error
// itself carries, which is what would put a stack in front of a stranger.
const handler = (fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8')
  .match(/app\.use\(\(err, req, res, next\)[\s\S]*?\n\}\);/) || [''])[0];
check('the handler for an unexpected error exists and is the four-argument kind',
  handler.length > 0, true);
// the else-branch of that ternary, read on its own: a fixed string in quotes,
// and if somebody puts `err.stack` there instead this stops matching
check('and tells a stranger nothing the error itself carried',
  (handler.match(/deliberate \? err\.message\s*:\s*'([^']+)'/) || [])[1],
  'Something went wrong in the app. The server log says what.');

// --- the hearts ----------------------------------------------------------
check('nothing is hearted to begin with', (await get('/api/favourites', bert.cookies)).body.length, 0);
check('a heart goes on', (await post('/api/favourites/3', { on: true }, bert.cookies)).body, { favourite: true, count: 1 });
check('and the book is in the list',
  (await get('/api/favourites', bert.cookies)).body.map((b) => b.title), ['A Book']);
// Favourites draws an authors column beside the books, the way Listened does —
// a view and the column beside it are one view. It had none: the handler
// cleared `#authors ul` and never filled it, so the heading stood over nothing
// beside a shelf of books that plainly had authors. Two things hold it: the
// answer carries the author the column is built from, and the page wires the
// column's rows to the function that narrows to one author's hearted books.
check('a favourite carries the author its column is built from',
  (await get('/api/favourites', bert.cookies)).body.every((b) => 'author' in b), true);
const acct = fs.readFileSync(path.join(ROOT, 'public', 'account.js'), 'utf8');
// The wiring is asserted as a call from a row's onclick, not as the name
// appearing somewhere: `favouritesOf` matches its own definition, so the looser
// version of this check stayed green with every row's click handler emptied.
check('and the favourites view fills that column and wires it',
  [/#authors ul.*innerHTML\s*=\s*authors\.map/s.test(acct),
    /onclick\s*=\s*\(\)\s*=>\s*favouritesOf\(/.test(acct)],
  [true, true]);
check('pressing it again takes it off',
  (await post('/api/favourites/3', { on: false }, bert.cookies)).body, { favourite: false, count: 0 });
check('a heart on a book that is not there is refused',
  (await post('/api/favourites/999', { on: true }, bert.cookies)).status, 404);
check('and somebody with no account cannot heart anything',
  (await post('/api/favourites/3', { on: true })).status, 401);

// --- what is playing -----------------------------------------------------
const quiet = sent.length;
await post('/api/playing', { bookId: 3, playing: true }, bert.cookies);
check('a start is not announced at once', sent.length, quiet);
await post('/api/playing', { bookId: 3, playing: false, how: 'stopped' }, bert.cookies);
await new Promise((r) => setTimeout(r, 400));
check('and a stop inside the wait says nothing at all', sent.length, quiet);
await post('/api/playing', { bookId: 3, playing: true }, bert.cookies);
await new Promise((r) => setTimeout(r, 400));
check('starting a book is announced, with the book and the person',
  [/Bert/.test(sent[sent.length - 1].content), /A Book/.test(sent[sent.length - 1].content)], [true, true]);
const before = sent.length;
await post('/api/playing', { bookId: 3, playing: true }, bert.cookies);
check('and saying it twice is not two starts', sent.length, before);
// another book straight after, with no pause between: the first one stopped
await post('/api/playing', { bookId: 4, playing: true }, bert.cookies);
check('changing book says the first one stopped', /Bert.*stopped.*A Book/s.test(sent[sent.length - 1].content), true);
await post('/api/playing', { bookId: 3, playing: true }, bert.cookies);
await new Promise((r) => setTimeout(r, 400));
await post('/api/playing', { bookId: 3, playing: false, how: 'finished' }, bert.cookies);
check('stopping is announced too', /Bert.*finished.*A Book/s.test(sent[sent.length - 1].content), true);
await post('/api/playing', { bookId: 3, playing: true }, bert.cookies);
check('who is listening is kept, so a restart does not forget it',
  JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'nowListening'").get().value), [['Bert', 3]]);
await new Promise((r) => setTimeout(r, 2500));
check('a player that goes quiet is taken to have stopped', /Bert.*stopped.*A Book/s.test(sent[sent.length - 1].content), true);

// --- a place in a book belongs to whoever kept it -------------------------
await post('/api/progress', { user: 'Someone Else', bookId: 3, trackIdx: 0, position: 30 }, bert.cookies);
check('a name in the body cannot write into another account',
  db.prepare('SELECT user FROM progress').all().map((p) => p.user), ['Bert']);

// --- seven quiet days ----------------------------------------------------
// A session is kept by its hash, never the token (2.14.144) — so the database
// is no key to anybody's account, and its daily copies are not either.
const keyOf = (t) => `h:${crypto.createHash('sha256').update(t).digest('hex')}`;
const token = bert.cookies.replace('listener=', '');
check('the token handed out is not what the database keeps',
  [db.prepare('SELECT COUNT(*) AS n FROM listener_sessions WHERE token = ?').get(token).n,
    db.prepare('SELECT COUNT(*) AS n FROM listener_sessions WHERE token = ?').get(keyOf(token)).n], [0, 1]);
// and a session an older version kept raw goes on working, hashed the first
// time it comes back, so nobody is signed out by the update
{
  const old = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO listener_sessions (token, name, made, seen) VALUES (?, ?, ?, ?)').run(old, 'Bert', now, now);
  const still = (await get('/api/genres', `listener=${old}`)).status;
  check('a session kept raw before the update still opens, and is kept hashed from then on',
    [still, db.prepare('SELECT COUNT(*) AS n FROM listener_sessions WHERE token = ?').get(old).n,
      db.prepare('SELECT COUNT(*) AS n FROM listener_sessions WHERE token = ?').get(keyOf(old)).n], [200, 0, 1]);
  db.prepare('DELETE FROM listener_sessions WHERE token = ?').run(keyOf(old));
}
db.prepare("UPDATE listener_sessions SET seen = ? WHERE token = ?")
  .run(new Date(Date.now() - 8 * 86400000).toISOString(), keyOf(token));
check('a session nobody used for a week is over', (await get('/api/genres', bert.cookies)).status, 401);

const again = await post('/api/account/signin', { name: 'Bert', password: 'a good long one' });
check('signing in again works', again.status, 200);
db.prepare("UPDATE listener_sessions SET seen = ? WHERE token = ?")
  .run(new Date(Date.now() - 6 * 86400000).toISOString(), keyOf(again.cookies.replace('listener=', '')));
check('six quiet days is not seven', (await get('/api/genres', again.cookies)).status, 200);

// --- taking an account away ----------------------------------------------
await post('/api/favourites/3', { on: true }, again.cookies);
db.prepare("INSERT INTO completions (user, book_id, title, at) VALUES ('Bert', 3, 'A Book', datetime('now'))").run();
db.prepare("INSERT INTO downloads (user, book_id, title, at) VALUES ('Bert', 3, 'A Book', datetime('now'))").run();
check('the account has something of its own in every one of them',
  ['favourites', 'progress', 'completions', 'downloads', 'listener_sessions']
    .map((t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n),
  [1, 1, 1, 1, 1]);
check('deleting it says whose it was',
  (await post('/api/accounts/Bert/remove', {}, admin.cookies)).body, { removed: 'Bert' });
// every table that is only about a person, named one by one: a new one added
// later and forgotten here would leave somebody's traces behind after they had
// been deleted, and nothing would say so
check('and everything that was only about them goes with it',
  ['favourites', 'progress', 'listener_sessions', 'completions', 'downloads']
    .map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]),
  [['favourites', 0], ['progress', 0], ['listener_sessions', 0],
    ['completions', 0], ['downloads', 0]]);
check('the books are untouched', db.prepare('SELECT COUNT(*) AS n FROM books').get().n, 3);
check('and the session it had is no longer a way in',
  (await get('/api/genres', again.cookies)).status, 401);

// --- guessing ------------------------------------------------------------
db.prepare(`INSERT INTO users (name, state, pass, salt) VALUES ('Ann', 'approved', 'x', 'y')`).run();
let refused = 0;
for (let i = 0; i < 7; i++) {
  // eslint-disable-next-line no-await-in-loop -- the count is the point
  const r = await post('/api/account/signin', { name: 'Ann', password: `guess ${i}` });
  if (r.status === 429) refused++;
}
check('guessing starts costing after a handful of tries', refused > 0, true);


// --- the administrator's own name, on the page of accounts ----------------
// The owner turned *May download* off on his own row and went on downloading, and
// read "no password yet" beside a name he types a password for every week. Both
// were the same thing: the administrator listens under their own name, so that
// name can also be a row here — left by the picker that came before accounts —
// and the page showed it as an ordinary listener. It is not one. They sign in
// with the container's name and password, `whoIsAsking` lets them through every
// check as the admin, and nothing on this row governs any of that.
{
  const { withStats: stats } = await import('../server/listeners.js');
  // the name the suite signs the admin in with, as a listener row: exactly the
  // leftover this is about
  db.prepare("INSERT OR IGNORE INTO users (name, state) VALUES ('morgan', 'approved')").run();
  await get('/api/stats', admin.cookies); // a visit, which is what marks them present
  const mine = () => stats().find((u) => u.name === 'morgan');
  check('the administrator’s row says it is the administrator', mine().isAdmin, true);
  check('and it is the only row that does', stats().filter((u) => u.isAdmin).map((u) => u.name), ['morgan']);
  check('their row stops claiming they have never been here', !!mine().lastSeen, true);
  check('and the page is told not to show them a password badge they have no use for',
    [mine().isAdmin, mine().hasPassword], [true, false]);
  // --- and the one tick on that row that does reach them ------------------
  // The owner turned *May download* off on his own row and went on downloading,
  // because the administrator was let through that check as they are let through
  // every other. Downloading is different: it is a thing a row on this page
  // allows, so the row allows it for them too. Asked for outright — "ja dat moet
  // ook voor de beheerder gelden".
  //
  // Book 3, not book 1. These two were written against a book this fixture does
  // not have, so both got a 404 and `status !== 403` was true whatever the rule
  // said. A check that cannot fail is not a check, and these could not.
  await post('/api/accounts/morgan/download', { may: true }, admin.cookies);
  check('the administrator may download when their row says so',
    (await get('/api/download/3', admin.cookies)).status, 200);
  await post('/api/accounts/morgan/download', { may: false }, admin.cookies);
  check('and is refused when it says not',
    (await get('/api/download/3', admin.cookies)).status, 403);
  check('and told where to turn it back on, which is not "ask the administrator"',
    /row on the accounts page/.test((await get('/api/download/3', admin.cookies)).body.error), true);
  check('and the page is told the same, so it stops offering the button',
    (await get('/api/account/me', admin.cookies)).body.mayDownload, false);
  await post('/api/accounts/morgan/download', { may: true }, admin.cookies);
  // book 4 has no files: nothing is handed over, so nothing is written down
  const took = () => db.prepare('SELECT COUNT(*) AS n FROM downloads WHERE book_id = 4').get().n;
  check('a book with no files on disk is not logged as downloaded',
    [(await get('/api/download/4', admin.cookies)).status, took()], [404, 0]);
  check('turning it back on is enough', [
    (await get('/api/download/3', admin.cookies)).status,
    (await get('/api/account/me', admin.cookies)).body.mayDownload,
  ], [200, true]);

  // An administrator with no row of their own has nothing to turn off, and
  // nothing that could ever turn it back on, so they keep what they had.
  db.prepare("DELETE FROM users WHERE name = 'morgan'").run();
  check('an administrator with no row of their own may still download', [
    (await get('/api/download/3', admin.cookies)).status,
    (await get('/api/account/me', admin.cookies)).body.mayDownload,
  ], [200, true]);
}

// --- every book of one year ----------------------------------------------
// The year on a card is a question — "what else is from 2015" — and the only
// way to ask it was to type the number in the search box, which answers with
// every book whose description happens to contain it. This is the route behind
// the badge.
//
// It is here rather than anywhere else because the interesting half is who it
// answers for: it joins `progress` on `whoReads(req)` like every other shelf,
// and a route that spans the whole collection is exactly the shape the `?user=`
// leak had.
{
  const admin = await post('/api/account/signin', { name: 'morgan', password: 'a very good password' });
  const of = async (year, cookie) => (await get(`/api/year?year=${year}`, cookie)).body;

  check('a year answers with the books of that year, across every genre',
    (await of('2015', admin.cookies)).map((b) => b.id), [3]);
  check('and the year beside it is a different list',
    (await of('2019', admin.cookies)).map((b) => b.id), [4]);
  check('a year with nothing in it is an empty list, not an error',
    (await of('1066', admin.cookies)), []);
  // It carries the genre, which is what lets a card from any shelf say which
  // shelf it is from — `/api/books` does not, having been given one.
  check('and each book says which genre it is in, since this view spans them',
    (await of('2015', admin.cookies)).map((b) => b.genre), ['Fantasy']);

  // An empty year is not a year. The column is text and a book with no year has
  // `''` in it, so without the guard `?year=` answers with every undated book in
  // the collection — which is why the fixture above has one.
  check('an empty year is not a year, and does not hand over every undated book',
    (await of('', admin.cookies)), []);

  // An author's own shelf sends the genre back although it was asked for: every
  // card says its genre now, and on a phone the column that would is off screen.
  const shelf = (await get(`/api/books?genre=Fantasy&author=${encodeURIComponent('An Author')}`,
    admin.cookies)).body;
  check('an author’s shelf says which genre each of its books is in',
    (shelf.books || []).map((b) => b.genre), ['Fantasy', 'Fantasy']);

  // What is *not* checked here, and why. The guard is `/^\d{4}$/`, and the rest
  // of what it rejects — `201`, `20155`, `MMXV`, `2015' OR '1'='1` — comes back
  // empty whether it is there or not: the query is parameterised, so a string
  // that is not a year simply matches no row. Checks for those four were
  // written, passed, and were taken out again: each one would have passed with
  // the whole guard deleted, which makes it a check that cannot fail. The guard
  // stays — bounding what reaches a query is worth doing whether or not it is
  // observable — but it is not pretended that this suite covers it.
}

// --- what Home Assistant is told about each person ------------------------
// The sensors were about the collection and about one chosen listener. The owner
// asked to see, per person, which book they have on the go and how far in they
// are — and that a finished book **stays** in the list, marked read, with how
// long they took over it.
//
// "How long" is from the day they first opened it to the day they finished. Not
// hours of audio, which is a fact about the book; not time since they last
// touched it, which is a fact about nothing. The app had neither: `updated` was
// the *last* touch, so `progress.started` is new, and it is carried into
// `completions` because a progress row does not survive un-ticking a book.
{
  const { haEntities } = await import('../server/ha.js');
  const req = { headers: { host: '127.0.0.1' }, protocol: 'http', query: {} };

  db.prepare("INSERT OR REPLACE INTO users (name, state, pass, salt) VALUES ('Ada', 'approved', '', '')").run();
  db.prepare("INSERT OR REPLACE INTO users (name, state, pass, salt) VALUES ('Bo', 'approved', '', '')").run();
  // Ada is a third of the way into one book and finished another a fortnight
  // after starting it. Bo has nothing on the go at all.
  db.prepare(`INSERT OR REPLACE INTO progress (user, book_id, track_idx, position, updated, started, done)
    VALUES ('Ada', 3, 0, 20, '2026-10-19 10:00:00', '2026-10-01 09:00:00', 0)`).run();
  db.prepare(`INSERT OR REPLACE INTO completions (user, book_id, title, at, started)
    VALUES ('Ada', 4, 'A Later Book', '2026-10-15T12:00:00.000Z', '2026-10-01 09:00:00')`).run();
  // and one finished before the app wrote down when a book was begun
  db.prepare(`INSERT OR REPLACE INTO completions (user, book_id, title, at, started)
    VALUES ('Ada', 5, 'An Undated Book', '2026-09-01T12:00:00.000Z', '')`).run();

  const sensors = Object.fromEntries(haEntities(req, '9.9.9').map(([id, state, a]) => [id, { state, ...a }]));
  const ada = sensors['sensor.audiobook_ada'];
  const bo = sensors['sensor.audiobook_bo'];

  check('each listener gets a sensor of their own', [!!ada, !!bo], [true, true]);
  check('and its state is the book they are in the middle of',
    [ada.state, ada.author, ada.listener], ['A Book', 'An Author', 'Ada']);
  check('with how far in they are',
    [ada.chapter, ada.chapters, typeof ada.percent], [1, 1, 'number']);
  // the same percentage as a number of its own, for a gauge card (2.14.303)
  const adaP = sensors['sensor.audiobook_ada_progress'];
  check('and a progress sensor beside it whose state is that percentage, in %',
    [adaP.state, adaP.unit_of_measurement, adaP.state_class, adaP.title],
    [String(ada.percent), '%', 'measurement', 'A Book']);
  check('which is 0 for somebody with nothing on the go',
    sensors['sensor.audiobook_bo_progress'].state, '0');
  check('and when they began it, which is not when they last heard it',
    [ada.started, ada.last_heard], ['2026-10-01 09:00:00', '2026-10-19 10:00:00']);
  check('somebody with nothing on the go says so rather than borrowing a book',
    [bo.state, bo.book_id], ['nothing', undefined]);

  // The half the owner asked for that is easy to get wrong: a finished book is not
  // dropped from the overview, it is kept and marked.
  // `?.` throughout: a missing book here is the fault being looked for, and a
  // check that throws dies with a stack trace where the next person wants the
  // name of what broke.
  const read = Object.fromEntries((ada.finished || []).map((b) => [b.title, b]));
  check('a finished book stays in the list, marked as read',
    [(ada.finished || []).length, read['A Later Book']?.listened], [2, true]);
  check('with how long that person took over it',
    [read['A Later Book']?.days, read['A Later Book']?.took], [14, '14 days']);
  // Fourteen days, not "the book is nine hours long" and not "they last touched
  // it on Tuesday".
  check('and a book begun before the app wrote that down says nothing rather than guessing',
    [read['An Undated Book']?.listened, read['An Undated Book']?.days],
    [true, undefined]);
  check('and one person’s reading does not appear on another’s sensor',
    (bo.finished || []).length, 0);

  // Not one book: the whole of Continue listening. Ada picks up a second book
  // she began earlier, and plays a third to its last seconds without ticking it.
  // The shelf counts that third one as read, so the sensor has to as well —
  // with only the tick to go on it stayed "the one she is in the middle of".
  db.prepare(`INSERT INTO tracks (book_id, idx, path, title, duration)
              VALUES (5, 0, ?, 'One', 60)`).run(path.join(`${bookDir}-undated`, '01.mp3'));
  db.prepare(`INSERT INTO tracks (book_id, idx, path, title, duration)
              VALUES (4, 0, ?, 'One', 60)`).run(path.join(`${bookDir}-later`, '01.mp3'));
  db.prepare(`INSERT OR REPLACE INTO progress (user, book_id, track_idx, position, updated, started, done)
    VALUES ('Ada', 5, 0, 45, '2026-10-18 21:00:00', '2026-09-20 08:00:00', 0)`).run();
  db.prepare(`INSERT OR REPLACE INTO progress (user, book_id, track_idx, position, updated, started, done)
    VALUES ('Ada', 4, 0, 59, '2026-10-19 11:00:00', '2026-10-01 09:00:00', 0)`).run();

  const again = Object.fromEntries(haEntities(req, '9.9.9').map(([id, state, a]) => [id, { state, ...a }]));
  const ada2 = again['sensor.audiobook_ada'];
  const going = ada2.listening || [];
  check('the sensor lists every book on their Continue listening shelf, newest first',
    going.map((b) => b.title), ['A Book', 'An Undated Book']);
  check('each with how far in they are',
    going.map((b) => [b.chapter, b.chapters, b.percent]), [[1, 1, 33], [1, 1, 75]]);
  check('and when each was begun and last heard',
    going.map((b) => [b.started, b.last_heard]),
    [['2026-10-01 09:00:00', '2026-10-19 10:00:00'], ['2026-09-20 08:00:00', '2026-10-18 21:00:00']]);
  check('a book played to its end counts as read here as it does on the shelf',
    [ada2.state, going.some((b) => b.title === 'A Later Book')], ['A Book', false]);
  check('and the count of books read says the same as the list',
    ada2.listened_books, 1);
  check('and somebody with nothing on the go has an empty shelf, not somebody else’s',
    again['sensor.audiobook_bo'].listening, []);
}

console.log(failed ? `${failed} check(s) FAILED` : 'all checks passed');
process.exit(failed ? 1 : 0);
