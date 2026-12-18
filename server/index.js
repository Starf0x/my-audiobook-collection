// First of all: who this process writes as, before any folder is created.
import './user.js';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { db, getSetting, setSetting, getLibraries, DATA_DIR, googleCountry, GOOGLE_COUNTRY_KEY } from './db.js';
import { countsAsRead, keptOne, readCount } from './finished.js';
import { scan, progress, lastSkipped, forgetSkipped } from './scan.js';
import { applyMetadata, anyWriting, GOOGLE_COUNTRIES } from './google.js';
import { candidates, genreFolders, importBook, compareWithExisting, skipImport, listReplaced,
  deleteReplaced, deleteAllReplaced, fileProgress, importState, lookAgain, clean, compareBook } from './import.js';
import { unlock, lock, isAdmin, requireAdmin, tokenOf, unclaimed, claim as claimAdmin, adminName, adminState,
  weakContainerPassword, SHORTEST as PASSWORD_FLOOR } from './admin.js';
import { requestAccount, signIn, signOut, listenerOf, decide, remove, withStats,
  asName, WEEK, finishedABook, finishedCount, tookABook, grantDownload, seenAdmin,
  find as findListener } from './listeners.js';
import { levelOf, mayDownload, LEVELS } from './levels.js';
import { askedForAnAccount, signedIn, startedListening, stoppedListening, tookTheBook,
  askedForABook, saveWebhook, webhookSet, lastSaid } from './notify.js';
import { askFor, of_, newsFor, markTold, all as allRequests, howManyOpen,
  decline as declineRequest, fill as fillRequest, forget as forgetRequest, tallyFor,
  fillFrom } from './requests.js';
import { tidyCovers, deleteDuplicates, zipDuplicates, pictureKind } from './covers.js';
import { scheduleBackups } from './backup.js';
import { placeholderCover, dayIndex, untilTomorrow } from './placeholder.js';
import { uniqueNames, zipLength, writeZipTo } from './zip.js';
import { guessFor, fileSkipped } from './skipped.js';
import { haState, bookPlaylist, tokenOk, playerSigOk, inboundToken, baseUrl as baseUrlOf, saveHaSettings, haPing, haPlayers,
  haEntities, listenedSeconds, haSpeed, haSetSpeed, tempo, haPushSoon, haPush, haPlay, haControl, haLink, haConnect, keepHaLinked, haSpeaker, haSettings, lastPush, rememberRequest, scheduleHaPush, trustProxy, nowOnState } from './ha.js';
import { validateAll, recheck, listBroken, forget, checkProgress } from './validate.js';
import { startTagAll, stopTagAll, tagStatus, settleTagAll } from './tagall.js';
import { moveBook, deleteToTrash, listTrash, restoreFromTrash, purge, emptyTrash, purgeExpired, KEEP_DAYS, trashImport } from './trash.js';
import { toolsWhy, toolAt, convertible, convertBook, convertProgress,
  listConverted, deleteConverted, deleteAllConverted } from './convert.js';
import { checkSeriesOnline, onlineProgress, lastOnlineAt } from './wikidata.js';
import { coverFile, browseRoots, mayBrowse } from './safepath.js';
import { alone } from './onejob.js';
import { reportDaily } from './usage.js';
import { enabled as absEnabled, listener as absListener } from './abs.js';
import { mountMusicAssistant } from './routes/music-assistant.js';
import { mountFolders } from './routes/folders.js';
import { mountUpdates } from './routes/updates.js';
import { mountLookup } from './routes/lookup.js';
import { fetchBookPopularity, popularityStatus, updateAllPopularity, stopPopularityUpdate } from './popularity.js';


// --- what nothing else caught (2.14.144) ------------------------------------
// One forgotten `.catch` anywhere ended the whole app: Node stops on an
// unhandled rejection, and a home server stopped is a book that will not play
// until somebody looks. A rejection is a promise nobody waited on — the work it
// was doing is lost, the rest of the app is not — so it is said and the app goes
// on. A thrown exception that reached the top is different: what was half done
// may be wrong, so it is said and the process ends, and Docker
// (`restart: unless-stopped`) or systemd (`Restart=on-failure`) starts it clean.
process.on('unhandledRejection', (why) => {
  console.error('[unhandled rejection]', why);
});
process.on('uncaughtException', (e) => {
  console.error('[uncaught exception, restarting]', e);
  process.exit(1);
});

const app = express();
// Express names itself on every answer, which tells a stranger what to look up.
app.disable('x-powered-by');

// --- headers every answer carries (2.14.144) --------------------------------
// None were set. The admin page has buttons that delete books and change
// ownership on a share, and with nothing said any other site could show it in a
// frame and steer a click on it. `frame-ancestors` says who may frame it:
// this app alone, unless `FRAME_ANCESTORS` on the container names more — a Home
// Assistant dashboard that shows the app in a webpage card is the case for that,
// e.g. `FRAME_ANCESTORS="'self' http://192.168.2.200:8123"`. `nosniff` stops a
// browser reading a file as a type it was not served as, and the referrer is
// kept to this app's own pages, so a link out does not hand over the address.
// A bare `self` is taken for `'self'`: systemd strips the quotes from an
// EnvironmentFile, and unquoted it would name a host called "self".
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || "'self'").replace(/[;\r\n]/g, ' ')
  .split(/\s+/).filter(Boolean).map((s) => (/^'?self'?$/i.test(s) ? "'self'" : s)).join(' ') || "'self'";
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`);
  if (FRAME_ANCESTORS === "'self'") res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// --- a write must come from this app's own pages (2.14.144) ------------------
// The cookies are SameSite=Lax, which keeps another *site* from sending them
// with a write — but another web app on the same machine, on another port, is
// the same site, and its pages could post to this one with the administrator's
// cookie attached. A browser says where a request comes from in `Origin`, so a
// write whose Origin names another host is refused. One with no Origin is not a
// browser page — Music Assistant, Home Assistant, curl — and those carry their
// own tokens, which the routes ask for.
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (SAFE.has(req.method) || !origin) return next();
  let from = '';
  try { from = new URL(origin).host; } catch { /* "null", or nonsense: not this app */ }
  const here = [req.headers.host, trustProxy() ? req.headers['x-forwarded-host'] : '']
    .filter(Boolean).flatMap((h) => String(h).split(',').map((s) => s.trim()));
  if (from && here.includes(from)) return next();
  return res.status(403).json({ error: 'That came from another site, so it was not done.' });
});

app.use(express.json({ limit: '1mb' }));

// Music Assistant's Audiobookshelf client joins its base address and an endpoint
// that already starts with a slash, so every call arrives as `//api/…`. Express
// does not read that as `/api/…`, and without this the whole integration answers
// 404 while looking, from the outside, like a server that is simply not there.
app.use((req, res, next) => {
  while (req.url.startsWith('//')) req.url = req.url.slice(1);
  next();
});

// Addresses without file names in them. The listening page is the one that gets
// handed around, so it is the bare address; the page that changes the collection
// is /admin. The old file names still answer, with a redirect, so a bookmark or
// an old link does not break. index: false, or express.static would serve
// index.html at / before these ever ran.
const PUBLIC = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '../public');
// Asked again every time (2.14.391): the owner reaches the app through a proxy,
// and without a word on caching an update's scripts could be served stale by it
// or the browser — the page then went on with last version's player.
const fresh = (res) => res.set('Cache-Control', 'no-cache');
// Each page's ?v= on its scripts and styles is stamped with the running version
// as it is served (2.15.172): the number in the HTML was bumped by hand, fell
// behind at 2.15.117, and every release after it kept the same script URLs, so a
// browser that held shelf.js went on showing the removed Prowlarr Search buttons.
const page = (name) => (req, res) => {
  const html = fs.readFileSync(path.join(PUBLIC, name), 'utf8').replace(/\?v=[\d.]+"/g, `?v=${VERSION}"`);
  res.set('Cache-Control', 'no-cache').type('html').send(html);
};
app.get('/', page('listen.html'));
app.get('/admin', page('index.html'));
app.get('/ha', page('ha.html'));
app.get('/accounts', page('accounts.html'));
// The player on its own: one book, one play/pause, nothing to scroll (§8).
app.get('/player', page('player.html'));
app.get('/listen.html', (req, res) => res.redirect('/'));
app.get('/index.html', (req, res) => res.redirect('/admin'));
app.use(express.static(PUBLIC, { index: false, setHeaders: fresh }));

// Covers are named after the image itself, so this marker in the URL changes
// exactly when the picture does, and a browser may then keep it for a week. A
// book with no picture gets one drawn from its title and the day — the drawn
// colours turn over at midnight — so both go into the marker, or a browser would
// show yesterday's picture until the week was out.
const coverV = (b) => crypto.createHash('md5')
  .update(b.cover || `title:${b.title || ''}:day${dayIndex()}`).digest('hex').slice(0, 12);

// Which build is answering. Without it there is no way to tell from the outside
// whether a container has actually been updated.
const VERSION = JSON.parse(fs.readFileSync(path.join(PUBLIC, '../package.json'), 'utf8')).version;

// A failure becomes a 400 with the reason in it — unless the answer has already
// started, as it has when a download breaks off half way: setting a status then
// throws, and a throw inside this catch is an unhandled rejection, which ends the
// process. Nothing can be said to that reader any more, so the connection goes.
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (res.headersSent) return res.destroyed ? undefined : res.destroy();
  // a refusal carries its own status where it has one: 409 for "something else
  // is using the files", 429 for "you have guessed enough for now"
  if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
  return res.status(e.status || (e.retryAfter ? 429 : 400)).json({ error: e.message });
});

// --- who may ask at all -------------------------------------------------
// The listening page used to answer anybody who could reach it. It does not any
// more: an account is asked for, the admin approves it, and only then is there
// anything to see. This is the one gate, put here rather than on fifteen routes
// because fifteen is fourteen chances to forget one — the routes keep their own
// stricter guards (`requireAdmin`, `forMA`, `forHA`) on top of it.
//
// Four kinds of caller get past: a signed-in listener, the admin, Home Assistant
// with its token, and Music Assistant with its own. The last two matter because
// a media player fetches the audio itself and has no cookie of ours.
const WITHOUT_AN_ACCOUNT = new Set([
  '/api/admin', '/api/admin/unlock', '/api/admin/lock',
  '/api/account/me', '/api/account/request', '/api/account/signin', '/api/account/signout',
]);

const whoIsAsking = (req) => {
  const listener = listenerOf(req);
  if (listener) return { listener, admin: isAdmin(req) };
  // The admin listens under their own name — that is what `whoWrites` keeps a
  // place against — so if there is a row of that name, this is a visit and it is
  // recorded. Without this the administrator's row said "never signed in" while
  // its owner was using the app every day.
  if (isAdmin(req)) {
    const name = adminName() || '';
    if (name) seenAdmin(name);
    return { listener: name, admin: true };
  }
  return null;
};

// Until somebody is the administrator, nothing here answers but the three
// routes it takes to become one. The app used to run open instead when no
// `ADMIN_PASSWORD` was set, which on a home network meant a collection, every
// listening position and everybody's accounts readable and deletable by anything
// that could reach the port, with nothing on screen to say so.
//
// `/api/admin` so the page knows which card to show, `/api/admin/claim` to make
// the administrator, and `/api/account/me` because every page asks it before
// drawing anything.
const WHILE_UNCLAIMED = new Set(['/api/admin', '/api/admin/claim', '/api/account/me']);

app.use('/api', (req, res, next) => {
  if (unclaimed()) {
    if (WHILE_UNCLAIMED.has(req.baseUrl + req.path)) return next();
    return res.status(401).json({
      error: 'This app has no administrator yet. Open it in a browser and make one.',
      unclaimed: true,
    });
  }
  // inside a mount, `req.path` is what is left after the mount point: this is
  // `/account/me`, not `/api/account/me`, and comparing the wrong one shut the
  // sign-in routes along with everything else
  if (WITHOUT_AN_ACCOUNT.has(req.baseUrl + req.path)) return next();
  const who = whoIsAsking(req);
  if (who) {
    req.listener = who.listener;
    req.isAdmin = who.admin;
    return next();
  }
  // the two machines that hold a token of their own rather than a cookie
  if ((inboundToken() && tokenOk(req)) || (absEnabled() && absListener(req) !== null)) return next();
  // and a media player, with the signed address it was handed (2.14.226)
  if (playerSigOk(req)) return next();
  return res.status(401).json({ error: 'Sign in first.' });
});

// --- who may change things ---------------------------------------------
app.get('/api/admin', (req, res) => res.json({
  required: true, admin: isAdmin(req), unclaimed: unclaimed(),
}));

// Making the administrator, on an app that has none. Once: `claim` refuses with
// one in place, so a page left sitting at the gate cannot be used later to
// replace a password somebody has since set.
app.post('/api/admin/claim', wrap(async (req, res) => {
  const said = await claimAdmin(req.body.name, req.body.password, req.ip || req.socket.remoteAddress || '');
  const https = ((trustProxy() && req.headers['x-forwarded-proto']) || req.protocol || '')
    .split(',')[0].trim() === 'https';
  res.setHeader('Set-Cookie', `admin=${said.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
    + (https ? '; Secure' : ''));
  return res.json({ ok: true, name: said.name });
}));

app.post('/api/admin/unlock', wrap(async (req, res) => {
  const { token } = await unlock(req.body.password, req.ip || req.socket.remoteAddress || '');
  // Secure only where it means something: this app is normally reached over plain
  // http on a home network, and a Secure cookie there is a cookie the browser
  // throws away — the password would be asked for again on every page.
  const https = ((trustProxy() && req.headers['x-forwarded-proto']) || req.protocol || '')
    .split(',')[0].trim() === 'https';
  if (token) {
    res.setHeader('Set-Cookie', `admin=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
      + (https ? '; Secure' : ''));
  }
  res.json({ admin: true });
}));

app.post('/api/admin/lock', (req, res) => {
  lock(tokenOf(req));
  res.setHeader('Set-Cookie', 'admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ admin: false });
});

// Folder permissions, Fix and Forget: server/routes/folders.js
mountFolders(app, { wrap });


// --- accounts ------------------------------------------------------------
// Asking for one, signing in, signing out, and "who am I". These four are the
// only routes under /api that answer somebody with no account, because they are
// the ones somebody with no account needs.
const aWeek = (req) => {
  const https = ((trustProxy() && req.headers['x-forwarded-proto']) || req.protocol || '')
    .split(',')[0].trim() === 'https';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(WEEK / 1000)}${https ? '; Secure' : ''}`;
};

app.get('/api/account/me', (req, res) => {
  const listener = listenerOf(req);
  // Who this is, the administrator included. The admin signs in with an `admin`
  // cookie and no listener session, so `listener` is empty for them — and the
  // level was worked out from it: The owner had finished ten books, every one
  // recorded under his name, and the header said "10 to Rookie Level" (2.14.64).
  // The download rule below always asked the right name; the level did not.
  const who = listener || (isAdmin(req) ? adminName() : '');
  res.json({
    name: who,
    admin: isAdmin(req),
    // Always, since 2.12.0. Kept on the wire because both pages read it, and
    // because "is anything locked here" is a fair question for a client to ask
    // even when the answer cannot be no.
    required: true,
    signedIn: !!listener || isAdmin(req),
    // what the page needs to draw the badge beside a name and to know whether to
    // offer a download at all — the server refuses it either way
    level: levelOf(who ? finishedCount(who) : 0),
    // the same rule the download route applies, and from the same place: the
    // page offering a button the server then refuses is how this was reported
    mayDownload: mayTakeABook(who, isAdmin(req)),
  });
});

app.post('/api/account/request', wrap(async (req, res) => {
  const said = await requestAccount(req.body || {}, req.ip || req.socket.remoteAddress || '');
  askedForAnAccount(said);
  res.json({ asked: true, name: said.name });
}));

app.post('/api/account/signin', wrap(async (req, res) => {
  const from = req.ip || req.socket.remoteAddress || '';
  const name = String((req.body || {}).name || '');
  // the admin signs in here too, with the name and password from the container
  if (adminName() && name.trim().toLowerCase() === adminName().toLowerCase()) {
    const { token } = await unlock((req.body || {}).password, from);
    if (token) res.setHeader('Set-Cookie', `admin=${token}; ${aWeek(req)}`);
    return res.json({ name: adminName(), admin: true });
  }
  const said = await signIn({ name, password: (req.body || {}).password, from });
  res.setHeader('Set-Cookie', `listener=${said.token}; ${aWeek(req)}`);
  signedIn(said.name);
  return res.json({ name: said.name, admin: false, claimed: said.claimed });
}));

app.post('/api/account/signout', (req, res) => {
  signOut(req);
  lock(tokenOf(req));
  res.setHeader('Set-Cookie', [
    'listener=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    'admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  ]);
  res.json({ signedOut: true });
});

// --- the admin's view of them --------------------------------------------
app.get('/api/accounts', requireAdmin, (req, res) => res.json({
  admin: adminName(),
  // Which of the two administrators is governing. The page says where that
  // password lives, and since 2.12.0 there are two answers: one set on the
  // container, or one made at the gate on first run and kept here. Saying the
  // wrong one sends somebody to edit a variable that is not what let them in.
  adminFrom: adminState(),
  // the container's password, shorter than any other password here may be
  containerPasswordShort: weakContainerPassword(),
  // what each of them is in the middle of comes from the database; what is
  // playing *right now* is only known here, because only the player says so
  accounts: withStats().map((a) => {
    const id = playing.get(a.name);
    const book = id && db.prepare('SELECT title, author FROM books WHERE id = ?').get(id);
    // What they have asked for, beside what they have listened to: a person who
    // has asked for nine things and had one is a different person to talk to.
    return { ...a, requests: tallyFor(a.name), nowPlaying: book ? { title: book.title, author: book.author || '' } : null };
  }),
}));

app.post('/api/accounts/:name/state', requireAdmin, wrap(async (req, res) =>
  res.json(decide(req.params.name, (req.body || {}).state))));

app.post('/api/accounts/:name/download', requireAdmin, wrap(async (req, res) =>
  res.json(grantDownload(req.params.name, (req.body || {}).may))));

app.post('/api/accounts/:name/remove', requireAdmin, wrap(async (req, res) =>
  res.json(remove(req.params.name))));

// Who a write belongs to: the signed-in listener and only them. A name in the
// body would let one account write into another's place in a book, which is the
// whole thing accounts were added for.
//
// There was an `: asName(req.body?.user)` on the end of this, for the install
// with no ADMIN_PASSWORD that ran open. 2.12.0 ended that install — there is
// always an administrator now — and left the branch behind, reachable the day
// `adminRequired()` stopped being `true`. A closed door with its old hinge still
// bolted to the frame is not closed; it is one edit from open, and the edit
// looks harmless. So the branch is gone rather than unreachable.
const whoWrites = (req) => req.listener || '';

// Who a *read* belongs to, which is the same question and was not being asked.
//
// Every shelf, the Listened section, the line of numbers, the cards and one
// book's own progress took the name from `?user=` — the page naming itself — and
// the server believed it. Two things followed. The owner, signed in as the
// administrator, had another listener's book sitting in *Continue listening*:
// his browser still carried a name in `localStorage` from the picker that came
// before accounts, the page sent it, and the server answered for it. And anybody
// signed in could read anybody else's places, finished books and hearts by
// typing a name into the address — the thing accounts were added to stop, left
// open on the reading side while the writing side was closed.
//
// So with a password set it is the session and only the session, exactly as
// `whoWrites`. `req.listener` is a string for every cookie session — the empty
// one for an administrator with no ADMIN_USER, which is also where `whoWrites`
// puts their places, so the two agree. It is `undefined` only for the two
// machines that come in on a token of their own, and those are left naming the
// listener they are acting for.
// May this person take a whole book? One rule, asked by the route that hands the
// book over and by `/api/account/me`, which decides whether the page offers the
// button at all. Two copies of this disagreeing is how it came to be reported:
// the button was there and the download worked with *May download* turned off.
//
// The administrator is governed by their own row, when they have one. They sign
// in with the container's password and are let through every other check, and
// that is right for everything the admin page does — but downloading is a thing
// a row on the accounts page allows, and the owner turned it off on his row and went
// on downloading. So this one tick reaches them.
//
// With no row of that name there is nothing to turn off, and nothing that could
// ever turn it back on, so an administrator without one keeps what they have
// always had. The top level still earns it either way; `mayDownload` is where
// that lives.
const mayTakeABook = (who, amAdmin) => {
  // `if (!adminRequired()) return true;` stood here — one line that handed every
  // book to everybody, kept alive by a function that has returned `true` since
  // 2.12.0. Gone for the same reason as the one in `whoWrites`.
  const row = who ? findListener(who) : null;
  if (amAdmin && !row) return true;
  return mayDownload(finishedCount(who), row && row.may_download);
};

// Which face a place came in on, kept beside the place itself.
//
// A player is signed in as one listener and writes every position it keeps
// against that name, whoever is actually in the room. So a book somebody else
// was listening to turns up on your own shelf, correctly, under your own name —
// and there was nothing anywhere to say where it came from. The owner had one and
// answering "whose is this?" meant reading the source.
//
// A cookie session is the page. The two machines hold a token of their own and
// `whoIsAsking` never set a listener on them, so an undefined one is the Home
// Assistant token; `abs.js` writes its own, since Music Assistant comes in
// through the Audiobookshelf face and not through here.
const cameFrom = (req) => (req.listener === undefined ? 'home-assistant' : 'page');

// Who a read belongs to. A cookie session answers for itself; `req.listener` is
// undefined only for the two machine faces, which carry no session and say whose
// shelf they want in the query.
//
// The whole of the other branch was `asName(req.query.user)` — the `?user=` leak
// closed in 2.11.0, left standing behind the same always-true function. One
// browser could read another's places by asking for them. Gone with the rest.
const whoReads = (req) => (req.listener === undefined ? asName(req.query.user) : (req.listener || ''));

// The names this browser has signed in as. It is a convenience, not a door —
// the door is the session cookie — and it is what fills the name in on a page
// somebody comes back to.
const WHO = 'whoami';

const claimed = (req) => {
  const raw = (req.headers.cookie || '').split(';').map((c) => c.trim())
    .find((c) => c.startsWith(`${WHO}=`));
  if (!raw) return [];
  try {
    const names = JSON.parse(Buffer.from(raw.slice(WHO.length + 1), 'base64url').toString());
    return Array.isArray(names) ? names.filter((n) => typeof n === 'string' && n) : [];
  } catch {
    return []; // a cookie we did not write, or one that was cut short
  }
};

const claim = (res, names) => res.setHeader('Set-Cookie',
  `${WHO}=${Buffer.from(JSON.stringify(names)).toString('base64url')}`
  + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000');


// --- settings ----------------------------------------------------------
app.get('/api/settings', requireAdmin, (req, res) => res.json({
  libraries: getLibraries(),
  importPath: getSetting('importPath'),
  googleCountry: googleCountry(),
  googleCountries: GOOGLE_COUNTRIES,
}));
app.post('/api/settings', requireAdmin, wrap(async (req, res) => {
  setSetting('libraries', JSON.stringify(req.body.libraries || []));
  setSetting('importPath', req.body.importPath || '');
  // two letters or nothing: nothing leaves the country off the requests
  // altogether, which is Google deciding from the server's own address
  if (req.body.googleCountry !== undefined) {
    // judged whole, never cut down first: slicing "Nederland" to "NE" would make a
    // typo into another country's catalogue without a word
    const said = String(req.body.googleCountry || '').trim().toUpperCase();
    if (said && !/^[A-Z]{2}$/.test(said)) throw new Error(`Not a country code: ${req.body.googleCountry}`);
    setSetting(GOOGLE_COUNTRY_KEY, said);
  }
  res.json({ ok: true });
}));

// folder picker: list sub-directories of a server path
// The folder browser in Settings. The top is not `/` but the list of places a
// collection can be (`browseRoots` in safepath.js); below that, only folders
// inside one of them, and going up from a root comes back to that list.
app.get('/api/browse', requireAdmin, (req, res) => {
  const roots = browseRoots(getSetting('importPath'));
  const asked = String(req.query.path || '');
  if (!asked || asked === '/' || !mayBrowse(asked, roots)) {
    return res.json({ path: '/', parent: '/', top: true, entries: roots,
      ...(asked && asked !== '/' ? { refused: asked } : {}) });
  }
  const dir = fs.realpathSync(asked);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch (e) {
    return res.status(400).json({ error: `Cannot open ${dir}: ${e.code || e.message}` });
  }
  const isRoot = roots.includes(dir);
  return res.json({ path: dir, parent: isRoot ? '/' : path.dirname(dir), entries });
});

// --- genres ------------------------------------------------------------
// A genre is a folder. Where a library folder holds the genre folders, the new
// one only has to exist; where each genre folder is registered on its own, the
// new one has to be registered too.
const genreParent = () => {
  const libs = getLibraries();
  const root = libs.find((l) => !l.asGenre);
  if (root) return root.path;
  return libs.length ? path.dirname(path.resolve(libs[0].path)) : '';
};

app.get('/api/genrefolders', requireAdmin, (req, res) => res.json({
  folders: genreFolders(),
  suggestedParent: genreParent(),
}));

function ensureGenre(rawName, rawParent) {
  const name = clean(rawName || '');
  if (!name) throw new Error('A genre needs a name');
  const parent = (rawParent || genreParent()).trim();
  if (!parent) throw new Error('Say which folder the genre folder goes in');
  if (!fs.existsSync(parent)) throw new Error(`That folder is not there: ${parent}`);

  const dir = path.join(parent, name);
  const existed = fs.existsSync(dir);
  if (!existed) fs.mkdirSync(dir, { recursive: true });

  const libs = getLibraries();
  const here = path.resolve(dir);
  const inRoot = libs.some((l) => !l.asGenre && here.startsWith(path.resolve(l.path) + path.sep));
  const listed = libs.some((l) => path.resolve(l.path) === here);
  if (!inRoot && !listed) {
    libs.push({ path: dir, asGenre: true });
    setSetting('libraries', JSON.stringify(libs));
  }
  return { dir, existed, registered: !inRoot && !listed };
}

app.post('/api/genres', requireAdmin, wrap(async (req, res) =>
  res.json(ensureGenre(req.body.name, req.body.parent))));

// --- import ------------------------------------------------------------
app.get('/api/files/status', (req, res) => res.json(fileProgress));
app.get('/api/import/state', requireAdmin, (req, res) => {
  lookAgain(); // whoever is watching the panel is why the folder gets looked at
  res.json(importState);
});
app.get('/api/import', requireAdmin, wrap(async (req, res) => {
  const c = await candidates({ refresh: req.query.refresh === '1' });
  res.json({
    path: getSetting('importPath'),
    genres: genreFolders().map((g) => g.genre),
    candidates: c.items,
    cachedAt: c.cachedAt,
    fromCache: c.fromCache,
  });
}));
// Is a book with this genre, author and title already there, and how do the two
// copies compare? Asked before an import, so nothing is overwritten unseen.
app.get('/api/import/compare', requireAdmin, wrap(async (req, res) =>
  res.json(await compareWithExisting(req.query))));
// The incoming folder against the library book it looks most like (Compare)
app.get('/api/import/likeness', requireAdmin, wrap(async (req, res) =>
  res.json(await compareBook(req.query))));
// Not importing it: the folder stays, renamed so it says so, and is not offered again
app.post('/api/import/skip', requireAdmin, wrap(async (req, res) =>
  res.json(await alone('Setting that copy aside', () => skipImport(req.body.source)))));
// Not wanted at all: into the trash, kept 30 days like a deleted book
app.post('/api/import/delete', requireAdmin, wrap(async (req, res) =>
  res.json(await alone('Moving that copy to the trash', () => trashImport(req.body.source, Date.now())))));
// A book somebody asked for usually arrives this way, not by a scan, so the open
// requests are matched against it here too (2.15.183): until then the request
// stayed open, and its asker untold, until the next full scan.
app.post('/api/import', requireAdmin, wrap(async (req, res) => {
  const filed = await alone('The import', () => importBook(req.body));
  if (filed.id) fillFrom([filed.id], { heart: heartFor });
  res.json(filed);
}));

// --- writing tags into the whole collection -----------------------------
// Runs on the server, so closing the page does not stop it, and what is left of
// it is a queue in the database, so it can be picked up again later.
app.get('/api/tagall/status', (req, res) => res.json(tagStatus()));
app.post('/api/tagall', requireAdmin, wrap(async (req, res) => {
  // the run would reach the book that is being written and count it as failed
  if (anyWriting()) {
    throw new Error('A tag write is running on one book. Wait for it to finish, then start the whole collection.');
  }
  res.json(startTagAll());
}));
app.post('/api/tagall/stop', requireAdmin, (req, res) => res.json(stopTagAll()));

// --- checking the books against the disk --------------------------------
// Opens every file of every book, so it is only ever started by hand.
app.get('/api/validate/status', (req, res) => res.json(checkProgress));
app.post('/api/validate', requireAdmin, (req, res) => {
  if (!checkProgress.running) validateAll(Date.now()).catch(() => {});
  res.json({ started: true });
});
app.get('/api/broken', requireAdmin, (req, res) => res.json(listBroken()));
app.post('/api/broken/:id/recheck', requireAdmin, wrap(async (req, res) => res.json(await recheck(req.params.id))));
// files still there: to the trash, so they can come back. Nothing there: forget the book.
app.post('/api/broken/:id/delete', requireAdmin, wrap(async (req, res) => {
  const book = db.prepare('SELECT path FROM books WHERE id = ?').get(Number(req.params.id));
  if (!book) throw new Error('Book not found');
  res.json(fs.existsSync(book.path)
    ? { ...await alone('The delete', () => deleteToTrash(req.params.id, Date.now())), trashed: true }
    : forget(req.params.id));
}));

// --- cover files no book uses any more ---------------------------------
app.post('/api/covers/tidy', requireAdmin, wrap(async (req, res) => res.json(tidyCovers())));
app.post('/api/covers/duplicates/delete', requireAdmin, wrap(async (req, res) => res.json(deleteDuplicates())));
app.post('/api/covers/duplicates/zip', requireAdmin, wrap(async (req, res) => res.json(await zipDuplicates(Date.now()))));

// --- copies an import replaced -----------------------------------------
app.get('/api/replaced', requireAdmin, (req, res) => res.json(listReplaced()));
// before /api/replaced/:id, which would otherwise read "all" as an id
app.post('/api/replaced/all', requireAdmin, wrap(async (req, res) => res.json(deleteAllReplaced())));
app.post('/api/replaced/:id', requireAdmin, wrap(async (req, res) => res.json(deleteReplaced(req.params.id))));

// --- ogg and m4b to mp3 ------------------------------------------------
// wrapped, because this one runs two programs and a query: a throw here would
// otherwise be an HTML error page, which the page reads as "no reason given"
app.get('/api/convertible', requireAdmin, wrap(async (req, res) => {
  const why = toolsWhy();
  res.json({ tools: !why, why, books: convertible() });
}));
app.get('/api/convert/status', (req, res) => res.json(convertProgress));
// convertBook takes the lock itself, before its first await, and refuses in the
// same words. Checking it here as well is not a second guard — two requests can
// both pass a check in a route — it is only a cheaper way to the same sentence.
// Started, not awaited — the same shape as `/api/scan`, and for the same reason.
// A conversion runs for minutes, and this used to answer only when it was over:
// the page held one request open the whole time, so a proxy's idle timeout, a
// sleeping laptop or a blip read as the conversion failing. The bar said so and
// went, the button came back, and ffmpeg carried on in the container. What it is
// doing is `/api/convert/status`, which is a short request however long the work
// takes.
//
// A refusal still comes back here rather than only in the status, because this
// one is about the request — you pressed Convert while a conversion was running
// — and the answer belongs to the press.
app.post('/api/convert/:id', requireAdmin, (req, res) => {
  if (convertProgress.running) {
    return res.status(409).json({ error: 'A book is being converted already. Wait for it to finish.' });
  }
  // The outcome is the status, so nothing is awaited — but nothing is thrown
  // away either. A conversion that fails records its own reason inside
  // `convert_`; what can throw past that is the lock, when two presses land
  // together and this check and the one inside `convertBook` disagree. Then the
  // other conversion is running and the status is its own, so writing here would
  // overwrite a live run's state with a complaint about a press.
  convertBook(req.params.id).catch((e) => {
    if (!convertProgress.running) convertProgress.error = e.message;
  });
  return res.json({ started: true });
});

app.get('/api/converted', requireAdmin, (req, res) => res.json(listConverted()));
// before /api/converted/:id, which would otherwise read "all" as an id
app.post('/api/converted/all', requireAdmin, wrap(async (req, res) => res.json(deleteAllConverted())));
app.post('/api/converted/:id', requireAdmin, wrap(async (req, res) => res.json(deleteConverted(req.params.id))));

// --- move and delete ---------------------------------------------------
app.post('/api/move/:id', requireAdmin, wrap(async (req, res) =>
  res.json(await alone('The move', () => moveBook(req.params.id, req.body)))));

app.get('/api/trash', requireAdmin, (req, res) => res.json({ keepDays: KEEP_DAYS, items: listTrash(Date.now()) }));
// before /api/trash/:id, which would otherwise read "empty" as a book id
app.post('/api/trash/empty', requireAdmin, wrap(async (req, res) => res.json(emptyTrash())));
app.post('/api/trash/:id', requireAdmin, wrap(async (req, res) =>
  res.json(await alone('The delete', () => deleteToTrash(req.params.id, Date.now())))));
app.post('/api/trash/:id/restore', requireAdmin, wrap(async (req, res) =>
  res.json(await alone('Putting the book back', () => restoreFromTrash(req.params.id)))));
app.post('/api/trash/:id/purge', requireAdmin, wrap(async (req, res) => res.json(purge(req.params.id))));

// --- the database's own copies -----------------------------------------
// A backup nobody can see is half a backup: it fails silently and is believed
// for months. Settings says when the last one was taken and how many are kept,
// and the button is there for the moment before doing something drastic.
// Versions, updates and backups: server/routes/updates.js
mountUpdates(app, { VERSION, wrap });


// --- books somebody has asked for ----------------------------------------
// The heart is handed in rather than reached for: `requests.js` decides *that*
// an answered request becomes a favourite, and this is the one place that knows
// how a favourite is written. Declared here, above the scan, because that is
// the first thing that uses it.
const heartFor = (user, bookId) => db.prepare(`INSERT INTO favourites (user, book_id, at) VALUES (?, ?, ?)
            ON CONFLICT(user, book_id) DO NOTHING`).run(user, bookId, new Date().toISOString());

app.post('/api/scan', requireAdmin, (req, res) => {
  // A scan is how a book that somebody asked for arrives, so it is where the
  // open requests are looked at again. Against the whole collection rather than
  // against what this scan added: a book can also arrive by an import or by
  // hand, and "what is here now" is the honest question. It is a pass over the
  // books table with a handful of open requests, and only when there are any.
  if (progress.running) return res.json({ started: false, reason: 'already running' });
  scan(req.body.path || '')
    .then(() => fillFrom([], { heart: heartFor }))
    .catch(() => {});
  res.json({ started: true });
});
app.get('/api/scan/status', (req, res) => res.json(progress));
// What the last scan walked past, and why: the answer to "it found fewer books
// than I have". Empty until a scan has run in this container.
app.get('/api/skipped', requireAdmin, (req, res) => res.json(lastSkipped()));

// What to put in the fields for a folder the scan walked past: where it sits says
// the genre and the author, the first file usually says the title.
app.get('/api/skipped/guess', requireAdmin, wrap(async (req, res) =>
  res.json(await guessFor(req.query.path || '', req.query.reason || ''))));

// File it where the given genre, author and title say it belongs, and write those
// words into its files, so what put it there is what it carries.
app.post('/api/skipped/file', requireAdmin, wrap(async (req, res) => {
  const filed = await alone('Filing the book', () => fileSkipped(req.body || {}));
  forgetSkipped(req.body.source);
  if (filed.id) fillFrom([filed.id], { heart: heartFor });
  let written = 0;
  if (req.body.writeTags && filed.id) {
    const book = db.prepare('SELECT * FROM books WHERE id = ?').get(filed.id);
    // the number the scan read as it filed the book goes back in with it
    // (2.15.183): a 0 here, beside a series the book is in, wrote 0 over it
    const done = await applyMetadata(book, {
      title: book.title, series: req.body.series || '', seriesNo: book.series_no || 0,
    }, true);
    written = done.written;
  }
  res.json({ ...filed, written });
}));

// --- library -----------------------------------------------------------
// A series is a folder where the collection has one, and whatever the files call
// it where it does not, so a book filed straight under its author still shows up
// in the series it belongs to.
const SERIES = "NULLIF(COALESCE(NULLIF(b.series, ''), NULLIF(b.tag_series, '')), '')";
// The line of numbers under every page. *listened* here and the Listened section
// in the column are the same question asked twice on one screen, so they are
// counted the same way: `keptBooks(...).filter(finished)`, which is
// `countsAsRead` — the tick, or a place sitting at the end of the last track.
//
// It was `COUNT(progress WHERE done = 1)`, the tick alone, and the two drifted
// apart on any database old enough to have rows written before this app ticked a
// book that played out, or re-scanned since so that a track's real duration
// moved the end of it under a place already kept. The owner's had four books in the
// list and a 1 in the line underneath, with nothing on the page to say which was
// right. `keptBooks` is declared below this and initialised at load, long before
// a request can arrive here.
app.get('/api/stats', (req, res) => {
  const books = db.prepare('SELECT COUNT(*) AS n FROM books').get().n;
  const files = db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n;
  const who = whoReads(req);
  const done = readCount(who);
  // the hours in the collection, and how many of them this listener has heard (2.14.314)
  const seconds = db.prepare('SELECT COALESCE(SUM(duration), 0) AS s FROM books').get().s;
  res.json({ books, files, done, todo: books - done,
    hours: Math.round(seconds / 3600), heard: Math.round(listenedSeconds(who) / 3600), version: VERSION });
});

const REQUIRED_TAGS = ['album', 'title', 'artist', 'album artist', 'genre', 'year', 'description', 'cover', 'track no'];

// books whose files miss one of the required tags, split into what writing can
// fix now and what has to be looked up first
app.get('/api/untagged', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT id, genre, author, title, year, description, cover, tagged
                           FROM books ORDER BY genre, author, title`).all();
  res.json(rows.flatMap((b) => {
    const inFile = new Set((b.tagged || '').split(',').filter(Boolean));
    const missing = REQUIRED_TAGS.filter((f) => !inFile.has(f));
    if (!missing.length) return [];
    const known = {
      album: b.title, title: b.title, artist: b.author, 'album artist': b.author, genre: b.genre,
      year: b.year, description: b.description, cover: b.cover, 'track no': 1,
    };
    return [{
      id: b.id, genre: b.genre, author: b.author, title: b.title,
      fixable: missing.filter((f) => known[f]),
      needsLookup: missing.filter((f) => !known[f]),
    }];
  }));
});

// the landing view: what this user was listening to, and what turned up last
//
// `countsAsRead` — ticked, or sitting at the end of the last track anyway — is
// `finished.js`, with the other two meanings of the word written out beside it,
// along with `readCount`, which is this question asked of a whole listener. It
// lived here until 2.10.40, when the accounts page turned out to be counting the
// stored tick instead and the two could not be kept in step from two files.
//
// what the listener is in the middle of, the track they are on, and the seconds
// of the tracks already behind them — so how far into a book a place is can be
// said in time rather than in tracks, which is the only honest way to say it for a
// book that is one long file
const KEPT = `p.track_idx, p.position, p.done, p.via, p.updated,
  (SELECT COALESCE(SUM(t.duration), 0) FROM tracks t
     WHERE t.book_id = b.id AND t.idx < p.track_idx) AS behindSeconds,
  (SELECT COUNT(*) FROM tracks t WHERE t.book_id = b.id) AS tracks,
  (SELECT t.duration FROM tracks t WHERE t.book_id = b.id AND t.idx = p.track_idx) AS trackSeconds`;

// Every book a listener has a place kept in, newest first, each saying whether
// they are done with it. Two views read this: the shelf of what you are in the
// middle of, and the Listened section in the column.
const keptBooks = (user) => db.prepare(`SELECT b.id, b.title, b.author, b.genre, b.cover, ${KEPT},
                                               b.narrator, b.year, b.description, b.duration, b.tagged, b.unabridged, b.popularity_stars,
                                               ${SERIES} AS series, b.series_no
                                        FROM progress p JOIN books b ON b.id = p.book_id
                                        WHERE p.user = ? AND (p.position > 0 OR p.done = 1)
                                        ORDER BY p.updated DESC`).all(user || '')
  .map(({ trackSeconds, behindSeconds, ...b }) => {
    const finished = countsAsRead({ ...b, trackSeconds });
    const into = (behindSeconds || 0) + (b.position || 0);
    return {
      ...b,
      coverV: coverV(b),
      started: b.position > 0,
      finished,
      // where the place is in the book, as a share of the whole: a tick or a
      // finished book is all of it, whatever the numbers say
      into: Math.round(into),
      percent: finished ? 100
        : Math.max(0, Math.min(100, b.duration ? Math.round((into / b.duration) * 100) : 0)),
    };
  });

// The books this listener is done with. Not a shelf: it is a section in the
// column, so the whole list goes, however long it is.
app.get('/api/listened', (req, res) =>
  res.json(keptBooks(whoReads(req)).filter((b) => b.finished)));

app.get('/api/home', (req, res) => {
  const kept = keptBooks(whoReads(req));
  res.json({
    continue: kept.filter((b) => !b.finished).slice(0, 12),
    recent: db.prepare(`SELECT b.id, b.title, b.author, b.genre, b.cover, ${SERIES} AS series, b.series_no, b.popularity_stars
                        FROM books b ORDER BY b.id DESC LIMIT 12`).all()
      .map((b) => ({ ...b, coverV: coverV(b) })),
  });
});

app.get('/api/genres', (req, res) => {
  const genres = db.prepare('SELECT genre AS name, COUNT(*) AS books FROM books GROUP BY genre ORDER BY genre').all();
  // Grouped by the series above it as well as by the series itself, so two parts
  // that happen to share a name under different parents stay two rows rather
  // than being added together. Ordered by the parent first, which is what puts
  // the parts of one series next to each other in the column.
  const series = db.prepare(`SELECT b.genre, ${SERIES} AS name,
                                    COALESCE(b.parent_series, '') AS parent, COUNT(*) AS books
                             FROM books b WHERE ${SERIES} IS NOT NULL
                             GROUP BY b.genre, parent, name ORDER BY parent, name`).all();
  const names = db.prepare('SELECT folder, display_name FROM genre_names').all();
  const nameMap = Object.fromEntries(names.map((n) => [n.folder, n.display_name]));
  res.json(genres.map((g) => ({
    ...g,
    label: nameMap[g.name] || g.name,
    series: series.filter((s) => s.genre === g.name).map(({ name, parent, books }) => ({ name, parent, books })),
  })));
});

// Rename a genre (display label only — the folder and book records are unchanged).
app.post('/api/genres/:name/rename', requireAdmin, (req, res) => {
  const folder = req.params.name;
  const label = String(req.body.label || '').trim();
  if (!db.prepare('SELECT 1 FROM books WHERE genre = ? LIMIT 1').get(folder)) {
    return res.status(404).json({ error: 'No such genre.' });
  }
  if (label && label !== folder) {
    db.prepare('INSERT INTO genre_names (folder, display_name) VALUES (?, ?) ON CONFLICT(folder) DO UPDATE SET display_name = excluded.display_name')
      .run(folder, label);
  } else {
    db.prepare('DELETE FROM genre_names WHERE folder = ?').run(folder);
  }
  res.json({ ok: true });
});

// Every series the collection has a hole in, in one pass. It is the same count as
// the line under a series head (§7.10a), asked of the whole library instead of the
// series on one page — the rule is not repeated here, `seriesState` is called for
// each, so the two can never disagree.
//
// Nothing is asked of Google, so this costs no quota and needs no key; it is a
// button rather than something a page loads by itself only because a large
// collection is a query per series.
//
// Three groups come back, because "we cannot say" is an answer and hiding it
// would read as "nothing missing": the series with a gap, a count of those whose
// books carry no volume numbers at all, and the total looked at.
// A series the owner has put aside (2.14.413): no longer listed as missing and no
// longer asked of Wikidata, until it is taken back. Kept by genre and name, the way
// both lists name a series.
const IGNORED_SERIES = 'ignoredSeries';
const ignoredSeries = () => { try { return JSON.parse(getSetting(IGNORED_SERIES) || '[]'); } catch { return []; } };
const seriesKey = (s) => `${s.genre}\u0000${s.name}`;
const notIgnored = () => { const out = new Set(ignoredSeries().map(seriesKey)); return (s) => !out.has(seriesKey(s)); };

app.get('/api/series-ignored', requireAdmin, (req, res) => res.json(ignoredSeries()));
app.post('/api/series-ignored', requireAdmin, (req, res) => {
  const { genre, name, on } = req.body || {};
  if (typeof genre !== 'string' || typeof name !== 'string' || !name) return res.status(400).json({ error: 'Say which series.' });
  const rest = ignoredSeries().filter((s) => seriesKey(s) !== seriesKey({ genre, name }));
  if (on !== false) rest.push({ genre, name });
  setSetting(IGNORED_SERIES, JSON.stringify(rest));
  return res.json(rest);
});

app.get('/api/series-gaps', requireAdmin, (req, res) => {
  const all = db.prepare(`SELECT b.genre, ${SERIES} AS name FROM books b
                          WHERE ${SERIES} IS NOT NULL
                          GROUP BY b.genre, name`).all().filter(notIgnored());
  const states = all.map((s) => ({ genre: s.genre, ...seriesState(s.genre, s.name) }));
  res.json({
    looked: states.length,
    // the biggest holes first: one missing volume of nine is a different morning's
    // work from six of eight
    gaps: states.filter((s) => s.missing.length).sort((a, b) => b.missing.length - a.missing.length
      || a.genre.localeCompare(b.genre) || a.name.localeCompare(b.name)),
    unnumbered: states.filter((s) => s.books > 1 && !s.highest)
      .map(({ genre, name, books }) => ({ genre, name, books }))
      .sort((a, b) => a.genre.localeCompare(b.genre) || a.name.localeCompare(b.name)),
  });
});

// The same question asked of the world instead of the shelf: which volumes does
// this series actually have? Only Wikidata can answer it (§7.10b), it is network
// work over every series, and it is therefore a job with a bar rather than a
// request that would sit there for minutes.
app.post('/api/series-online', requireAdmin, (req, res) => {
  if (onlineProgress.running) return res.status(409).json({ error: 'That check is already running.' });
  const all = db.prepare(`SELECT b.genre, ${SERIES} AS name FROM books b
                          WHERE ${SERIES} IS NOT NULL
                          GROUP BY b.genre, name
                          ORDER BY b.genre, name`).all().filter(notIgnored());
  // the titles go with each series: they are how the right Wikidata entry is
  // told from the film of the same name
  const asking = all.map((s) => {
    const state = seriesState(s.genre, s.name);
    const titles = db.prepare(`SELECT b.title FROM books b
                               WHERE b.genre = ? AND ${SERIES} = ?`).all(s.genre, s.name)
      .map((b) => b.title);
    return {
      genre: s.genre,
      name: s.name,
      titles,
      // whose shelf this is: the check is browsed by author, the way the library
      // is, so every series has to say which author it belongs to
      author: db.prepare(`SELECT b.author, COUNT(*) AS n FROM books b
                          WHERE b.genre = ? AND ${SERIES} = ?
                          GROUP BY b.author ORDER BY n DESC LIMIT 1`)
        .get(s.genre, s.name)?.author || '',
      highest: state.highest,
      have: db.prepare(`SELECT DISTINCT b.series_no AS no FROM books b
                        WHERE b.genre = ? AND ${SERIES} = ? AND b.series_no > 0`)
        .all(s.genre, s.name).map((r) => r.no),
    };
  });
  // it keeps its own answer and its own timestamp: see checkSeriesOnline
  checkSeriesOnline(asking)
    .catch(() => { /* onlineProgress.error already says what happened */ });
  res.json({ started: asking.length });
});

app.get('/api/series-online/status', requireAdmin, (req, res) =>
  res.json({ ...onlineProgress, series: (onlineProgress.series || []).filter(notIgnored()), lastAt: lastOnlineAt() }));

// The authors within one genre. Asking without naming it reached SQLite with
// `undefined` to bind and threw, the same way `/api/books` did — an empty genre
// is a fair question with an empty answer, a missing one is not a question.
app.get('/api/authors', (req, res) => {
  if (req.query.genre === undefined) {
    return res.status(400).json({ error: 'Say which genre.' });
  }
  return res.json(
    db.prepare('SELECT author AS name, COUNT(*) AS books FROM books WHERE genre = ? GROUP BY author ORDER BY author')
      .all(req.query.genre));
});

// Whether a series is all there. Only the volume numbers can say it: the books of
// one series that carry a number are laid out from 1 to the highest, and the
// numbers with no book on them are the ones the collection does not have. Nothing
// here can know that a book *after* the highest was ever published, so it never
// claims more than "1 to N are here" — and where books carry no number at all, the
// honest answer is that none can be given.
//
// Counted over the whole series, not over the books on screen: browsing by author
// shows one author's share of a series, and a gap in that is not a gap in the
// collection.
//
// The sentence it comes with is built here rather than in the pages because the
// library page and the listening page both draw these heads, and a rule with two
// readers drifts.
const andList = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const saysOf = (books, highest, missing, unnumbered) => {
  // one book on its own is a folder, not a series to check
  if (books < 2) return '';
  const noNumber = unnumbered ? ` ${unnumbered} book(s) here carry no volume number` : '';
  if (!highest) return 'No volume numbers here, so nothing can be said about what is missing.';
  if (missing.length) {
    return `Missing: book ${andList(missing)}.`
      + (noNumber ? `${noNumber}, so what is missing may be among them.` : '');
  }
  return (highest === 1 ? 'Book 1 is here.' : `Book 1 to ${highest} are all here.`)
    + (noNumber ? `${noNumber}.` : '');
};

const seriesState = (genre, name) => {
  const nos = db.prepare(`SELECT b.series_no AS no FROM books b
                          WHERE b.genre = ? AND ${SERIES} = ?`).all(genre, name).map((r) => r.no);
  const numbered = [...new Set(nos.filter((n) => n > 0))].sort((a, b) => a - b);
  const unnumbered = nos.filter((n) => !n).length;
  const highest = numbered.length ? numbered[numbered.length - 1] : 0;
  const missing = [];
  for (let n = 1; n <= highest; n++) if (!numbered.includes(n)) missing.push(n);
  // whose series this is, for the column that browses these by author
  const author = db.prepare(`SELECT b.author, COUNT(*) AS n FROM books b
                             WHERE b.genre = ? AND ${SERIES} = ?
                             GROUP BY b.author ORDER BY n DESC LIMIT 1`).get(genre, name)?.author || '';
  return { name, author, books: nos.length, highest, missing, unnumbered,
           says: saysOf(nos.length, highest, missing, unnumbered) };
};

// Books of one author, or of one series: the same card either way, and with them
// what each series on the page is missing. The genre comes back too, although it
// was asked for: The owner wants every card to say which genre it is in, and on a
// phone the column that would say so is not on screen (2.14.48).
// A genre, and an author or a series within it. Both are needed — the page
// never asks otherwise — and asking without them used to reach SQLite with
// `undefined` to bind, which threw. Saying so is the answer; a 500 from a
// question this route cannot take is the app blaming itself for a typo.
app.get('/api/books', (req, res) => {
  // A whole series, parts and all: `parent` is the series above the series, and
  // the books come back ordered by part and then by number within it, which is
  // the order the pane's own series headings then read in.
  if (req.query.parent) {
    if (!req.query.genre) return res.status(400).json({ error: 'Say which genre.' });
    const rows = db.prepare(`SELECT b.id, b.title, ${SERIES} AS series, COALESCE(b.parent_series, '') AS parent, b.series_no, b.author, b.narrator, b.year,
                                    b.genre, b.description, b.cover, b.duration, b.tagged, b.unabridged, b.popularity_stars,
                                    p.position > 0 AS started, ${KEPT}
                             FROM books b LEFT JOIN progress p ON p.book_id = b.id AND p.user = ?
                             WHERE b.genre = ? AND b.parent_series = ?
                             ORDER BY series, b.series_no, b.title`)
      .all(whoReads(req), req.query.genre, req.query.parent);
    return res.json({
      books: rows.map(({ trackSeconds, ...b }) => ({ ...b, coverV: coverV(b),
        finished: countsAsRead({ ...b, trackSeconds }) })),
      series: [...new Set(rows.map((b) => b.series).filter(Boolean))]
        .map((name) => seriesState(req.query.genre, name)),
    });
  }
  const bySeries = !!req.query.series;
  const within = bySeries ? req.query.series : req.query.author;
  if (!req.query.genre || !within) {
    return res.status(400).json({ error: 'Say which genre, and which author or series in it.' });
  }
  const rows = db.prepare(`SELECT b.id, b.title, ${SERIES} AS series, COALESCE(b.parent_series, '') AS parent, b.series_no, b.author, b.narrator, b.year,
                                  b.genre, b.description, b.cover, b.duration, b.tagged, b.unabridged, b.popularity_stars,
                                  p.position > 0 AS started, ${KEPT}
                           FROM books b LEFT JOIN progress p ON p.book_id = b.id AND p.user = ?
                           WHERE b.genre = ? AND ${bySeries ? `${SERIES} = ?` : 'b.author = ?'}
                           ORDER BY series IS NULL, series, b.series_no, b.title`)
    .all(whoReads(req), req.query.genre, within);
  return res.json({
    books: rows.map(({ trackSeconds, ...b }) => ({ ...b, coverV: coverV(b),
      finished: countsAsRead({ ...b, trackSeconds }) })),
    series: [...new Set(rows.map((b) => b.series).filter(Boolean))]
      .map((name) => seriesState(req.query.genre, name)),
  });
});

// The box at the top of the page. Every word has to appear somewhere in the
// book — its title, author, genre, series, narrator or description — so
// "sanderson mist" finds Mistborn without knowing which field holds what.
const HAYSTACK = ['b.title', 'b.author', 'b.genre', 'b.series', 'b.tag_series', 'b.narrator', 'b.description']
  .map((c) => `COALESCE(${c}, '')`).join(` || ' ' || `);

app.get('/api/search', (req, res) => {
  const words = (req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length || words.join('').length < 2) return res.json([]);
  const rows = db.prepare(`SELECT b.id, b.title, ${SERIES} AS series, COALESCE(b.parent_series, '') AS parent, b.series_no, b.author, b.narrator, b.year,
                                  b.genre, b.description, b.cover, b.duration, b.tagged, b.unabridged, b.popularity_stars,
                                  p.position > 0 AS started, ${KEPT}
                           FROM books b LEFT JOIN progress p ON p.book_id = b.id AND p.user = ?
                           WHERE ${words.map(() => `${HAYSTACK} LIKE ?`).join(' AND ')}
                           -- a title match is what you were most likely after
                           ORDER BY CASE WHEN b.title LIKE ? THEN 0 WHEN b.author LIKE ? THEN 1 ELSE 2 END,
                                    b.author, b.series_no, b.title
                           LIMIT 200`)
    .all(whoReads(req), ...words.map((w) => `%${w}%`), `%${words[0]}%`, `%${words[0]}%`);
  res.json(rows.map(({ trackSeconds, ...b }) => ({ ...b, coverV: coverV(b),
    finished: countsAsRead({ ...b, trackSeconds }) })));
});

// Every book of one year, from the year on a card. A card already says 2015;
// the question that follows is "what else is from 2015", and until now the only
// way to ask it was to type the number in the search box and get every book
// whose description happens to contain it.
//
// The whole collection, not one genre: a year is not a shelf, and what is
// wanted is the run of books across all of them. Ordered by author and then
// title, which is the order the shelves read in everywhere else.
app.get('/api/year', (req, res) => {
  const year = String(req.query.year || '').trim();
  // Four digits or nothing. The column is text — a tag can hold anything — so
  // this is what keeps "2015 OR 1=1" from being a year.
  if (!/^\d{4}$/.test(year)) return res.json([]);
  const rows = db.prepare(`SELECT b.id, b.title, ${SERIES} AS series, COALESCE(b.parent_series, '') AS parent, b.series_no, b.author, b.narrator, b.year,
                                  b.genre, b.description, b.cover, b.duration, b.tagged, b.unabridged, b.popularity_stars,
                                  p.position > 0 AS started, ${KEPT}
                           FROM books b LEFT JOIN progress p ON p.book_id = b.id AND p.user = ?
                           WHERE b.year = ?
                           ORDER BY b.author, b.series_no, b.title
                           LIMIT 500`)
    .all(whoReads(req), year);
  res.json(rows.map(({ trackSeconds, ...b }) => ({ ...b, coverV: coverV(b),
    finished: countsAsRead({ ...b, trackSeconds }) })));
});

app.post('/api/listened', (req, res) => {
  const forUser = req.isAdmin && req.body.for ? String(req.body.for) : null;
  const user = forUser || whoWrites(req);
  const bookId = Number(req.body.bookId);
  const done = !!req.body.done;
  if (!user) return res.status(400).json({ error: 'No user' });
  if (!Number.isInteger(bookId)) return res.status(400).json({ error: 'No such book' });
  if (!db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId)) {
    return res.status(404).json({ error: 'No such book' });
  }
  // Unticking it says "I have not listened to this", so the place kept in it goes
  // with the tick: the book leaves Continue listening and starts from the top.
  if (!done) {
    db.prepare('DELETE FROM progress WHERE user = ? AND book_id = ?').run(user, bookId);
    return res.json({ ok: true, cleared: true });
  }
  db.prepare(`INSERT INTO progress (user, book_id, track_idx, position, done, updated, via)
    VALUES (?, ?, 0, 0, 1, datetime('now'), ?)
    ON CONFLICT(user, book_id) DO UPDATE SET done = 1, updated = excluded.updated, via = excluded.via`)
    .run(user, bookId, cameFrom(req));
  // `played` is the player saying the last track ran out. A tick pressed by hand
  // is a statement — a useful one — and this counts what the app watched happen,
  // so only the first of those two adds to somebody's finished books.
  // The player saves its place at the end of the last track before it says the
  // book ran out, and that place already recorded the completion — so "earned"
  // is also a completion of this book written moments ago, or the page never
  // heard of the level it had just reached. Discord is told where the
  // completion is written (`finishedABook`), once.
  const earned = req.body.played === true && (finishedABook(user, bookId)
    || !!db.prepare(`SELECT 1 FROM completions WHERE user = ? AND book_id = ?
                     AND at >= ?`).get(asName(user), bookId, new Date(Date.now() - 2 * 60 * 1000).toISOString()));
  const level = earned ? levelOf(finishedCount(user)) : null;
  haPushSoon();
  res.json({ ok: true, ...(earned ? { level } : {}) });
});

// --- the hearts ----------------------------------------------------------
// One row per person per book. The left column reads this, every card reads it,
// and it is written by clicking the heart — so it answers the same shape a book
// list does and the page needs no second kind of card.
app.get('/api/favourites', (req, res) => {
  const user = whoReads(req);
  const rows = db.prepare(`SELECT b.id, b.title, b.author, b.genre, b.cover, b.duration, b.narrator,
                                  b.year, b.description, b.tagged, b.unabridged, b.popularity_stars, ${SERIES} AS series, b.series_no,
                                  p.position > 0 AS started, ${KEPT}
                           FROM favourites f JOIN books b ON b.id = f.book_id
                           LEFT JOIN progress p ON p.book_id = b.id AND p.user = ?
                           WHERE f.user = ?
                           ORDER BY b.author, series, b.series_no, b.title`).all(user, user);
  res.json(rows.map(({ trackSeconds, ...b }) => ({ ...b, coverV: coverV(b),
    finished: countsAsRead({ ...b, trackSeconds }), favourite: true })));
});

// Whether this is the whole book or a shortened reading of it.
//
// A property of the book, not of a listener — so it is the admin's to set and
// everybody's to see, unlike *Listened* beside it on the card, which is each
// listener's own. Nothing in a file says it reliably: there is no tag for it,
// and a publisher who abridges rarely puts it in the title. So it is stated, and
// unstated is the honest default — off means nobody has said, not "abridged".
app.post('/api/books/:id/unabridged', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM books WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'No such book' });
  }
  const on = req.body.on === true ? 1 : 0;
  db.prepare('UPDATE books SET unabridged = ? WHERE id = ?').run(on, id);
  return res.json({ ok: true, unabridged: !!on });
});

app.post('/api/requests', wrap(async (req, res) => {
  const who = whoWrites(req);
  if (!who) return res.status(400).json({ error: 'Sign in first.' });
  let asked;
  try {
    asked = askFor({ who, ...(req.body || {}) });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  // Only the first time. Asking again for something already on the list is
  // answered as the same request, and the administrator is not told twice.
  if (!asked.again) askedForABook(who, asked.author, asked.title, asked.note);
  return res.json(asked);
}));

// What this person has asked for, and anything they have not been told yet.
app.get('/api/requests/mine', (req, res) => {
  const who = whoReads(req);
  res.json({ mine: of_(who), news: newsFor(who) });
});

app.post('/api/requests/seen', (req, res) => {
  const who = whoWrites(req);
  // Only their own: the ids come from a page, and marking somebody else's news
  // as told would quietly lose it.
  const mine = new Set(of_(who).map((r) => r.id));
  res.json({ told: markTold(((req.body || {}).ids || []).filter((id) => mine.has(Number(id)))) });
});

app.get('/api/requests', requireAdmin, (req, res) => res.json({ requests: allRequests(), open: howManyOpen() }));

app.post('/api/requests/:id/decline', requireAdmin, (req, res) => {
  try {
    return res.json(declineRequest(req.params.id, (req.body || {}).said));
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
});

// Tie one to a book by hand, for everything the normalised match will not
// catch — *Mistborn* asked for, *Mistborn: The Final Empire* delivered.
app.post('/api/requests/:id/link', requireAdmin, (req, res) => {
  try {
    return res.json(fillRequest(req.params.id, (req.body || {}).bookId, { heart: heartFor }));
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
});

app.post('/api/requests/:id/forget', requireAdmin, (req, res) => res.json(forgetRequest(req.params.id)));

app.post('/api/favourites/:id', wrap(async (req, res) => {
  const user = whoWrites(req);
  if (!user) return res.status(400).json({ error: 'Sign in first.' });
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM books WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'No such book' });
  }
  const on = !!(req.body || {}).on;
  if (on) {
    db.prepare(`INSERT INTO favourites (user, book_id, at) VALUES (?, ?, ?)
                ON CONFLICT(user, book_id) DO NOTHING`).run(user, id, new Date().toISOString());
  } else {
    db.prepare('DELETE FROM favourites WHERE user = ? AND book_id = ?').run(user, id);
  }
  return res.json({ favourite: on, count: db.prepare('SELECT COUNT(*) AS n FROM favourites WHERE user = ?').get(user).n });
}));

// --- what is playing ------------------------------------------------------
// The player says when a book starts and when it stops, because nothing else
// can: a position arriving every ten seconds says somebody is listening, never
// that they just pressed play. Only the changes are passed on — a page that
// says "started" twice for one book is a page, not two starts.
//
// A stop the page never sent went unsaid, and that was most of them (2.14.402):
// a tab closed or a phone put away sends nothing that arrives, and a restart of
// the app forgot who was listening, so the next pause matched nobody. Who is
// listening is kept in the database now, and a player that has gone quiet — no
// place saved for QUIET_AFTER, three minutes (a phone's background tab saves only
// about once a minute) — is taken to have stopped.
const playing = new Map(); // user -> book id
const NOW_LISTENING = 'nowListening';
const heard = new Map(); // user -> when the page last saved a place
const QUIET_AFTER = Number(process.env.QUIET_AFTER_MS) || 3 * 60 * 1000;
// a start is told to Discord only once it has lasted this long; a stop inside it
// says nothing at all (2.14.633). The suites shorten it, as they do QUIET_AFTER.
const START_DEBOUNCE = Number(process.env.START_DEBOUNCE_MS) || 30 * 1000;
const pendingStart = new Map(); // user -> timer
const keepListening = () => setSetting(NOW_LISTENING, JSON.stringify([...playing]));
try {
  for (const [user, id] of JSON.parse(getSetting(NOW_LISTENING) || '[]')) { playing.set(user, id); heard.set(user, Date.now()); }
} catch { /* nothing kept */ }
const stopped = (user, id, how) => {
  playing.delete(user);
  heard.delete(user);
  keepListening();
  const book = db.prepare('SELECT title FROM books WHERE id = ?').get(id);
  if (book) stoppedListening(user, book.title, how);
};
setInterval(() => {
  for (const [user, id] of [...playing]) {
    if (Date.now() - (heard.get(user) || 0) > QUIET_AFTER) stopped(user, id, 'went quiet');
  }
}, Math.min(30000, QUIET_AFTER / 2)).unref?.();
app.post('/api/playing', (req, res) => {
  const user = whoWrites(req);
  const id = Number((req.body || {}).bookId);
  const on = !!(req.body || {}).playing;
  if (!user || !Number.isInteger(id)) return res.json({ ok: true });
  const book = db.prepare('SELECT title, author FROM books WHERE id = ?').get(id);
  if (!book) return res.json({ ok: true });
  const was = playing.get(user);
  if (on && was !== id) {
    const prev = pendingStart.get(user);
    if (prev) { clearTimeout(prev); pendingStart.delete(user); }
    // Another book straight after one whose start was told (2.15.183): the
    // player changes book without a pause event, so the first one's stop was
    // never sent and Discord showed two books started and neither stopped.
    else if (was) {
      const before = db.prepare('SELECT title FROM books WHERE id = ?').get(was);
      if (before) stoppedListening(user, before.title, 'switched');
    }
    playing.set(user, id);
    heard.set(user, Date.now());
    keepListening();
    pendingStart.set(user, setTimeout(() => {
      pendingStart.delete(user);
      startedListening(user, book.title, book.author);
    }, START_DEBOUNCE));
  } else if (!on && was === id) {
    const pend = pendingStart.get(user);
    if (pend) {
      clearTimeout(pend);
      pendingStart.delete(user);
      playing.delete(user);
      heard.delete(user);
      keepListening();
    } else {
      stopped(user, id, (req.body || {}).how);
    }
  }
  return res.json({ ok: true });
});

app.get('/api/books/:id', (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id = ?').get(Number(req.params.id));
  if (!book) return res.status(404).json({ error: 'Not found' });
  book.tracks = db.prepare('SELECT id, idx, title, duration FROM tracks WHERE book_id = ? ORDER BY idx').all(book.id);
  book.progress = db.prepare('SELECT track_idx, position, done FROM progress WHERE user = ? AND book_id = ?')
    .get(whoReads(req), book.id) || null;
  // The folder it actually sits in may name a series the library does not call one
  // (a series of a single book). The move dialog has to prefill from the folders,
  // or moving without editing anything would quietly flatten that level away.
  const here = path.resolve(book.path);
  const gf = genreFolders().find((g) => here.startsWith(path.resolve(g.path) + path.sep));
  const rel = gf ? path.relative(path.resolve(gf.path), here).split(path.sep) : [];
  // The folder the book is *in*, which is the last one above it — not the second
  // from the top. Those are the same thing at `author / series / book`, and they
  // are not for a book in a part of a series (§7.1), where this named the series
  // above the part. The edit dialog prefills its Series field from here, and
  // `applyMetadata` only writes a book number when that field still names the
  // series the book is in — so for every book in a part, the two disagreed and
  // the number was dropped without a word.
  book.folderSeries = rel.length >= 3 ? rel[rel.length - 2] : '';
  book.coverV = coverV(book);
  // Where the book sits on disk is the admin's business: the edit dialog shows
  // it and Move… prefills from it, and neither of those exists on the listening
  // page — which is the page this route answers to anybody on the network.
  // (With no password set everybody is the admin, so a private install is
  // unchanged.)
  if (!isAdmin(req)) {
    delete book.path;
    delete book.folderSeries;
    delete book.cover;
  }
  // the same question for the player: a finished book starts at the top
  const on = book.progress ? book.tracks[book.progress.track_idx] : null;
  book.finished = !!book.progress && countsAsRead({
    done: book.progress.done, track_idx: book.progress.track_idx,
    position: book.progress.position, tracks: book.tracks.length,
    trackSeconds: on ? on.duration : 0,
  });
  res.json(book);
});

// A picture pasted into Edit metadata. It is written into covers/ and its name
// handed back, and no book is touched: the dialog's Save is what adopts it, so
// Cancel leaves the book with the cover it had. A file nobody adopts is exactly
// what "Tidy up unused covers" was written to sweep up.
//
// `type: () => true` takes the body whatever it calls itself — a clipboard image
// arrives as image/png, a dropped file sometimes with no type at all — because
// the bytes are what decides here, not a header the browser guessed.
app.post('/api/cover', requireAdmin, express.raw({ type: () => true, limit: '12mb' }),
  wrap(async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) throw new Error('There was no picture in that.');
    const kind = pictureKind(buf);
    if (!kind) throw new Error('That does not look like a picture.');
    if (!kind.ext) {
      throw new Error(`That is a ${kind.what} picture, and a cover has to be a JPEG or a PNG`
        + ' — those are the two an MP3 tag can carry.');
    }
    // named after the image, like every other cover here, so the same picture
    // pasted onto two books is one file and the address changes when the art does
    const name = crypto.createHash('md5').update(buf).digest('hex') + kind.ext;
    fs.mkdirSync(path.join(DATA_DIR, 'covers'), { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'covers', name), buf);
    res.json({ cover: name, bytes: buf.length, what: kind.what });
  }));

// Serving a book's picture, which two routes do: this one for the pages, and
// the Audiobookshelf face for Music Assistant. The second used to redirect here
// and that stopped working the moment an app without an administrator refused
// everything — the redirect carries no token, so Music Assistant followed it
// into a 401 and showed a shelf of blanks. It calls this instead, so the
// authentication that already happened is the only one needed.
const sendCover = (req, res, id) => {
  const book = db.prepare('SELECT cover, title, author FROM books WHERE id = ?').get(Number(id));
  if (!book) return res.status(404).end();
  // No art, or art that is no longer on disk: a drawn cover rather than a hole
  // in the shelf. It is derived from the title, so it may be cached like a file.
  // kept only until the day turns, when its two colours move on
  const drawn = () => res.type('image/svg+xml')
    .set('Cache-Control', `public, max-age=${untilTomorrow()}`).send(placeholderCover(book));
  if (!book.cover) return drawn();
  // Never straight from the column to the disk: this route asks for no password,
  // and the column is written by one that does. A cover naming anything but a
  // file in covers/ or a picture beside the audio gets the drawn one (§7.9b).
  const file = coverFile(book.cover);
  if (!file) return drawn();
  // with the marker the URL names one picture, so it need not be asked for again
  return res.sendFile(file, req.query.v ? { maxAge: '7d', immutable: true } : {});
};

app.get('/api/cover/:id', (req, res) => sendCover(req, res, req.params.id));

// `/api/drawn-cover` was here: a drawn picture for a book that is *not* in the
// collection, because the volumes Wikidata says are missing used to be shown as
// full cards and a card with a hole where the picture goes reads as a broken
// shelf. Those cards are a list of lines now — several hundred cards is a page
// nobody scrolls — so nothing asks for a cover of a book that is not here, and a
// route nothing asks is a route to take out.

// --- playback ----------------------------------------------------------
// --- Home Assistant ----------------------------------------------------
// Two answers and no component: a JSON document to poll, and a playlist to hand
// to a media player. Both refuse when HA_TOKEN is set and not said.
const forHA = (req, res, next) => (tokenOk(req) || playerSigOk(req)
  ? next()
  : res.status(401).json({ error: 'HA_TOKEN is set on this container; pass it as ?token= or a Bearer header.' }));

app.get('/api/ha', forHA, (req, res) => res.json(haState(req, VERSION, whoReads(req))));

app.get('/api/ha/book/:id.m3u', forHA, (req, res) => {
  const from = Math.max(0, Number(req.query.from) || 0);
  const list = bookPlaylist(req, Number(req.params.id), from);
  if (!list) return res.status(404).type('text/plain').send('No such book, or no files in it.');
  // audio/x-mpegurl is what players expect of an .m3u; utf-8 for the titles
  res.type('audio/x-mpegurl; charset=utf-8').send(list);
});

// The book to carry on with, as one address that never changes: HA can point a
// media player at this and get whatever the listener is in the middle of.
app.get('/api/ha/continue.m3u', forHA, (req, res) => {
  const state = haState(req, VERSION, whoReads(req));
  const first = state.listening[0] || state.continue[0];
  if (!first) return res.status(404).type('text/plain').send('Nothing to continue.');
  const list = bookPlaylist(req, first.id, first.track - 1);
  if (!list) return res.status(404).type('text/plain').send('That book has no files.');
  res.type('audio/x-mpegurl; charset=utf-8')
    // so an automation can seek without asking the JSON as well
    .set('X-Audiobook-Id', String(first.id))
    .set('X-Audiobook-Seek', String(first.position))
    .send(list);
});

// Music Assistant, through its Audiobookshelf provider: server/routes/music-assistant.js
mountMusicAssistant(app, { VERSION, sendCover });


// --- the Home Assistant page -------------------------------------------
// This half talks to HA rather than waiting to be asked, so it is the admin's to
// set up: an address, a long-lived token from HA, and which listener to report on.
app.get('/api/ha/config', requireAdmin, (req, res) => {
  rememberRequest(req);
  res.json({
    ...haSettings(),
    lastPush,
    listeners: db.prepare('SELECT name FROM users ORDER BY name').all().map((u) => u.name),
    base: baseUrlOf(req),
    speakers: nowOnState(),
  });
});

app.post('/api/ha/config', requireAdmin, (req, res) => {
  const saved = saveHaSettings(req.body || {});
  rememberRequest(req);
  scheduleHaPush(VERSION);
  haConnect();
  res.json(saved);
});

// --- telling Discord ------------------------------------------------------
app.get('/api/notify', requireAdmin, (req, res) => res.json({ set: webhookSet(), last: lastSaid }));
app.post('/api/notify', requireAdmin, wrap(async (req, res) =>
  res.json(saveWebhook((req.body || {}).webhook))));
app.post('/api/notify/test', requireAdmin, wrap(async (req, res) => {
  if (!webhookSet()) throw new Error('No webhook address saved yet.');
  const { say } = await import('./notify.js');
  await say('🔔 My Audiobook Collection is set up to tell this channel about '
    + 'new account requests, sign-ins, and books starting and stopping.');
  res.json({ sent: !lastSaid.error, last: lastSaid });
}));

app.post('/api/ha/test', requireAdmin, wrap(async (req, res) => {
  const said = await haPing();
  await haConnect();
  res.json(said);
}));

// The speaker pulldown on the listening page, for anybody signed in: which players
// there are while HA answers, and nothing at all while it does not (2.14.248).
app.get('/api/ha/speakers', wrap(async (req, res) => {
  if (!haLink.connected) return res.json({ connected: false, players: [] });
  const players = await haPlayers().catch(() => null);
  if (!players) return res.json({ connected: false, players: [] });
  res.json({ connected: true, players: players.map(({ entity_id, name, state }) => ({ entity_id, name, state })) });
}));
app.get('/api/ha/speaker', wrap(async (req, res) => res.json(await haSpeaker(req.query.player))));
app.post('/api/ha/speaker/play', wrap(async (req, res) => {
  rememberRequest(req);
  const { player, bookId, from, seek, speed } = req.body || {};
  res.json(await haPlay(req, { player, bookId: Number(bookId), from, seek, speed, listener: whoWrites(req), version: VERSION }));
}));
// The speed a listener chose in the app (2.14.336): kept for books started from
// HA, and passed on at once to a speaker playing for them.
app.post('/api/speed', wrap(async (req, res) => {
  const listener = whoWrites(req);
  const { speed, apply, player } = req.body || {};
  if (!listener && !player) return res.status(400).json({ error: 'No user' });
  res.json(await haSetSpeed(req, { listener, player: String(player || ''), speed, apply: apply !== false, version: VERSION }));
}));
// a new speed while a speaker plays: the same book again, from where it got to
app.post('/api/ha/speaker/speed', wrap(async (req, res) => {
  const { player, speed } = req.body || {};
  res.json(await haSpeed(req, { player, speed, version: VERSION }));
}));
app.post('/api/ha/speaker/control', wrap(async (req, res) => {
  const { player, action, volume } = req.body || {};
  res.json(await haControl({ player, action, volume }));
}));
app.get('/api/ha/players', requireAdmin, wrap(async (req, res) => res.json(await haPlayers())));

// what would be written into HA, without writing it
app.get('/api/ha/entities', requireAdmin, (req, res) => res.json(
  haEntities(req, VERSION).map(([entity, state, attributes]) => ({ entity, state, attributes }))));

app.post('/api/ha/push', requireAdmin, wrap(async (req, res) => {
  rememberRequest(req);
  res.json(await haPush(req, VERSION));
}));

// Playing a book is the one of these an automation may want to call, so the token
// meant for Home Assistant is accepted here as well as an admin session. Only when
// one is actually set: an unset HA_TOKEN must not open this to the whole network.
const adminOrHA = (req, res, next) => (isAdmin(req) || (inboundToken() && tokenOk(req))
  ? next()
  : res.status(401).json({ error: 'Admin only, or set HA_TOKEN on the container and pass it as ?token=.' }));

app.post('/api/ha/play', adminOrHA, wrap(async (req, res) => {
  rememberRequest(req);
  res.json(await haPlay(req, { ...(req.body || {}), version: VERSION }));
}));
app.post('/api/ha/control', adminOrHA, wrap(async (req, res) => res.json(await haControl(req.body || {}))));

// The whole book, as one archive. The browser's own player offered a download of
// the single track that happened to be playing; a book is not one track, so this
// is all of its files. Stored rather than deflated, so the length is known and the
// browser can show how far along it is.
app.get('/api/download/:id', wrap(async (req, res) => {
  const book = db.prepare('SELECT id, title, author FROM books WHERE id = ?').get(Number(req.params.id));
  if (!book) return res.status(404).json({ error: 'Book not found' });
  // Taking a whole book away is the one thing here that has to be earned: the
  // top level, or the admin handing it over. The page hides the button below
  // that, and hiding is not what protects it — this is.
  const who = req.listener || '';
  if (!mayTakeABook(who, req.isAdmin)) {
    const level = levelOf(finishedCount(who));
    const earn = `${LEVELS[0].name}${level.next
      ? `, and you are ${level.next.at - level.finished} book(s) from ${level.next.name}`
      : ''}`;
    return res.status(403).json({
      error: `Downloading a whole book is ${earn}. ${req.isAdmin
        ? 'Your own row on the accounts page is where to turn it on.'
        : 'Ask the administrator if you would like it sooner.'}`,
    });
  }
  const files = db.prepare('SELECT path FROM tracks WHERE book_id = ? ORDER BY idx').all(book.id)
    .map((t) => t.path)
    .filter((f) => fs.existsSync(f));
  if (!files.length) return res.status(404).json({ error: 'None of this book’s files are on disk.' });
  // Written down for whoever it is, the administrator included: the row that
  // decides is now theirs too, so what it allowed should be as visible. Only
  // once there is something to hand over (2.15.183): it was written, and told to
  // Discord, before the files were looked for, so a book with none on disk was
  // logged as taken while the reader got a 404.
  tookABook(who, book.id, book.title);
  tookTheBook(who, book.title, book.author);
  const names = uniqueNames(files);
  const entries = files.map((file, i) => ({
    name: names[i], path: file, size: fs.statSync(file).size,
  }));
  // a file name Windows and macOS will both accept
  const stem = [book.author, book.title].filter(Boolean).join(' - ')
    .replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || `book-${book.id}`;
  res.set({
    'Content-Type': 'application/zip',
    'Content-Length': String(zipLength(entries)),
    // both spellings: the plain one for old clients, the encoded one for accents
    'Content-Disposition': `attachment; filename="${stem.replace(/[^ -~]/g, '_')}.zip"; `
      + `filename*=UTF-8''${encodeURIComponent(stem)}.zip`,
    'Cache-Control': 'no-store',
  });
  await writeZipTo(res, entries);
}));

app.get('/api/stream/:trackId', (req, res) => {
  const track = db.prepare('SELECT path FROM tracks WHERE id = ?').get(Number(req.params.trackId));
  if (!track || !fs.existsSync(track.path)) return res.status(404).end();
  // A speaker cannot be told how fast to play, so a speed other than 1× is played
  // here (2.14.325): the file through ffmpeg's atempo, which keeps the pitch, as
  // MP3, from `at` seconds in. No Range on that — it is made as it is sent.
  const speed = tempo(req.query.speed);
  if (speed === 1) return res.sendFile(track.path); // sendFile handles Range requests
  const at = Math.max(0, Math.floor(Number(req.query.at) || 0));
  res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
  const ff = spawn(toolAt('ffmpeg'), ['-hide_banner', '-nostdin', '-loglevel', 'error',
    ...(at ? ['-ss', String(at)] : []), '-i', track.path, '-vn', '-filter:a', `atempo=${speed}`,
    '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  ff.stdout.on('error', () => {});
  ff.stdout.pipe(res);
  ff.on('error', () => (res.headersSent ? res.destroy() : res.status(500).end()));
  res.on('close', () => ff.kill('SIGKILL'));
});

const tickIt = db.prepare('UPDATE progress SET done = 1 WHERE user = ? AND book_id = ?');

app.post('/api/progress', (req, res) => {
  const user = whoWrites(req);
  const bookId = Number(req.body.bookId);
  const trackIdx = Number(req.body.trackIdx);
  const position = Number(req.body.position);
  if (!user) return res.status(400).json({ error: 'No user' });
  if (!Number.isInteger(bookId) || !Number.isInteger(trackIdx) || trackIdx < 0
    || !Number.isFinite(position) || position < 0) {
    return res.status(400).json({ error: 'A place in a book is a book, a track and a position.' });
  }
  // a row about a book that is not there is a row nothing will ever read, and it
  // outlives the book it names: the trigger only fires on a book that existed
  if (!db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId)) {
    return res.status(404).json({ error: 'No such book' });
  }
  // `started` on the insert only: the first place kept in a book is when this
  // listener began it, and every place after that is them getting on with it.
  // The UPDATE deliberately leaves it alone — touching it would make 'how long
  // did they take' mean 'how long since they last picked it up'.
  db.prepare(`INSERT INTO progress (user, book_id, track_idx, position, updated, via, started)
      VALUES (?, ?, ?, ?, datetime('now'), ?, datetime('now'))
    ON CONFLICT(user, book_id) DO UPDATE SET track_idx = excluded.track_idx,
      position = excluded.position, updated = excluded.updated, via = excluded.via`)
    .run(user, bookId, trackIdx, position, cameFrom(req));
  if (playing.get(user) === bookId) heard.set(user, Date.now());
  // A place at the end of the last track means the book has been listened to, so
  // the tick says so — whoever moved it there, the player or Home Assistant. It is
  // only ever set here: taking it off again is unticking it, or starting the book
  // over, both of which say so outright.
  const kept = keptOne.get(user, Number(bookId));
  if (kept && !kept.done && countsAsRead(kept)) {
    tickIt.run(user, Number(bookId));
    // the place arrived at the end of the last track: the app watched this book
    // finish, which is what a level is made of
    finishedABook(user, Number(bookId));
  }
  haPushSoon(); // HA hears of a new place in seconds, not at the next interval (2.14.325)
  res.json({ ok: true, done: !!(kept && (kept.done || countsAsRead(kept))) });
});

// Metadata lookup and writing it: server/routes/lookup.js
mountLookup(app, { wrap, ensureGenre });



// --- book popularity (Google Books / Open Library) -------------------------
// Above the error handler, like every route (2.15.183): they sat below it, where
// a throw went to Express's own handler and its stack-trace page.
app.get('/api/popularity/status', requireAdmin, (req, res) => {
  res.json(popularityStatus());
});

app.post('/api/popularity/update', requireAdmin, (req, res) => {
  const status = popularityStatus();
  if (status.running) return res.json({ ok: false, message: 'Already running' });
  updateAllPopularity().catch((e) => console.error('[popularity]', e));
  res.json({ ok: true });
});

app.post('/api/popularity/stop', requireAdmin, (req, res) => {
  stopPopularityUpdate();
  res.json({ ok: true });
});

// --- anything thrown that nothing caught --------------------------------
// Last of all, and it has to be last: Express only treats a four-argument
// middleware as an error handler, and only reaches it after every route.
//
// `wrap` catches the routes it is put on, which is 44 of about 130. For the
// rest, a throw fell through to Express's own handler — which answers with the
// stack trace as an HTML page: the server's absolute paths, the line numbers,
// the lot, to whoever asked. `GET /api/books` with no genre threw a SQLite bind
// error, and any approved listener could read
// `file:///…/My Audiobook Collection/server/index.js:742` out of the reply.
//
// So the reason is written to the log, where the owner can read it, and never
// to the asker. A refusal thrown on purpose still carries its own words and its
// own status — that is what `wrap` sends and what the pages show — but an error
// with neither is a bug in this app, and a stranger is told only that.
// eslint-disable-next-line no-unused-vars -- four arguments is what makes it an error handler
app.use((err, req, res, next) => {
  const deliberate = !!(err && (err.status || err.retryAfter));
  if (!deliberate) console.error(`[${req.method} ${req.originalUrl}]`, err);
  // the answer has already started — a download that broke off half way — and
  // nothing more can be said into it; setting a status now would throw again
  if (res.headersSent) return res.destroyed ? undefined : res.destroy();
  if (err && err.retryAfter) res.set('Retry-After', String(err.retryAfter));
  const status = (err && err.status) || (err && err.retryAfter ? 429 : 500);
  return res.status(status).json({
    error: deliberate ? err.message
      : 'Something went wrong in the app. The server log says what.',
  });
});

// drop whatever outstayed its keep-days, at startup and once a day after that,
// so a container that runs for months still clears its trash
settleTagAll();
purgeExpired(Date.now());
setInterval(() => purgeExpired(Date.now()), 24 * 60 * 60 * 1000).unref();
setInterval(() => lookAgain(), 5 * 60 * 1000).unref();

// A copy of the database, beside it, once a day. The books survive anything;
// where everybody is in them does not, and lived in one file with no second
// copy anywhere.
scheduleBackups();

// Places that were already at the end of a last track before the tick was set
// for them: those books have been listened to, and every count and list reads the
// tick, so it has to say so.
for (const row of db.prepare(`SELECT p.user, p.book_id, p.track_idx, p.position, p.done,
      (SELECT COUNT(*) FROM tracks t WHERE t.book_id = p.book_id) AS tracks,
      (SELECT t.duration FROM tracks t WHERE t.book_id = p.book_id AND t.idx = p.track_idx) AS trackSeconds
    FROM progress p WHERE p.done = 0`).all()) {
  if (countsAsRead(row)) tickIt.run(row.user, row.book_id);
}

// a container that was already set up keeps pushing to Home Assistant on its own,
// and connects to it at once rather than when somebody next opens a page
scheduleHaPush(VERSION);
keepHaLinked();

const port = process.env.PORT || 8523;
app.listen(port, () => {
  console.log(`My Audiobook Collection on :${port} (data: ${DATA_DIR})`);
  reportDaily(VERSION);
  if (weakContainerPassword()) {
    console.warn(`ADMIN_PASSWORD is shorter than ${PASSWORD_FLOOR} characters — every other password here `
      + 'must be at least that. Set a longer one on the container and restart.');
  }
});
