// Regression tests for backend/Code.gs, run locally under Node against in-memory
// fakes of the Apps Script services (SpreadsheetApp, CacheService, LockService,
// UrlFetchApp/ESPN, ...). Nothing here touches the real league spreadsheet.
//
// Usage: node tools/backend-tests.js
// Exits non-zero if any test fails, so it can gate commits / CI.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------------------------------------------------------------- fakes
function makeSheet(name) {
  const data = []; // array of row arrays (1-indexed rows map to data[r-1])
  const lastRow = () => { let r = data.length; while (r > 0 && data[r - 1].every(v => v === '' || v == null)) r--; return r; };
  const lastCol = () => data.reduce((m, row) => { let c = row.length; while (c > 0 && (row[c - 1] === '' || row[c - 1] == null)) c--; return Math.max(m, c); }, 0);
  const cell = (r, c) => (data[r - 1] && data[r - 1][c - 1] !== undefined ? data[r - 1][c - 1] : '');
  const range = (r, c, nr, nc) => ({
    getValue: () => cell(r, c),
    getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => cell(r + i, c + j))),
    setValues: (vals) => {
      if (vals.length !== nr || vals.some(v => v.length !== nc)) throw new Error('setValues dimension mismatch on ' + name);
      vals.forEach((row, i) => { while (data.length < r + i) data.push([]); row.forEach((v, j) => { data[r + i - 1][c + j - 1] = v; }); });
      return range(r, c, nr, nc);
    },
    setValue: (v) => { while (data.length < r) data.push([]); data[r - 1][c - 1] = v; },
    clearContent: () => { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (data[r + i - 1]) data[r + i - 1][c + j - 1] = ''; },
    setFontFamily: () => range(r, c, nr, nc)
  });
  const sheet = {
    _data: data,
    getName: () => name,
    getLastRow: lastRow,
    getLastColumn: lastCol,
    getMaxRows: () => Math.max(lastRow(), 1000),
    getMaxColumns: () => Math.max(lastCol(), 26),
    getRange: (r, c, nr = 1, nc = 1) => range(r, c, nr, nc),
    getDataRange: () => range(1, 1, Math.max(lastRow(), 1), Math.max(lastCol(), 1)),
    appendRow: (row) => { const r = lastRow(); data.splice(r, data.length - r); data.push(row.slice()); counters.appendRow++; },
    deleteRow: (r) => { data.splice(r - 1, 1); counters.deleteRow++; },
    deleteRows: (r, n) => {
      if (r < 2 && n >= lastRow()) throw new Error('cannot delete all rows');
      data.splice(r - 1, n); counters.deleteRows++;
    },
    setFrozenRows: () => {}, clear: () => { data.length = 0; }, clearContents: () => { data.length = 0; }, setColumnWidth: () => {}
  };
  return sheet;
}
function makeSpreadsheet() {
  const sheets = {};
  return {
    _sheets: sheets,
    getSheetByName: n => sheets[n] || null,
    insertSheet: n => (sheets[n] = makeSheet(n)),
    deleteSheet: s => { delete sheets[s.getName()]; },
    getSheets: () => Object.values(sheets)
  };
}
function makeCache() {
  const m = new Map();
  return {
    _m: m,
    get: k => (m.has(k) ? m.get(k) : null),
    put: (k, v) => { if (String(v).length > 100000) throw new Error('Argument too large'); m.set(k, String(v)); },
    putAll: (o) => Object.keys(o).forEach(k => { if (String(o[k]).length > 100000) throw new Error('Argument too large'); m.set(k, String(o[k])); }),
    getAll: ks => { const o = {}; ks.forEach(k => { if (m.has(k)) o[k] = m.get(k); }); return o; },
    remove: k => m.delete(k),
    removeAll: ks => ks.forEach(k => m.delete(k))
  };
}
const counters = { appendRow: 0, deleteRow: 0, deleteRows: 0, fetch: 0, fetchAll: 0, mails: 0 };
const sentRequests = []; // every request passed to UrlFetchApp.fetchAll (pushes included)
const fetchLog = [];     // every UrlFetchApp.fetch call: { url, opts }
let mockWeekday = null;   // Utilities.formatDate(..., 'u') override: 1=Mon .. 7=Sun
let mailQuota = 100;      // MailApp.getRemainingDailyQuota()
const sentMails = [];     // every MailApp.sendEmail call
const pushes = () => sentRequests.filter(r => String(r.url).indexOf('fcm.googleapis.com') >= 0).map(r => JSON.parse(r.payload).message);

// ESPN fake: events keyed by date; tests mutate espnEvents
let espnEvents = [];
function espnResponse() {
  return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ events: espnEvents }) };
}
function mkEvent(id, away, home, opts = {}) {
  return {
    id: String(id), date: opts.date,
    competitions: [{
      date: opts.date, startDate: opts.date,
      status: { type: { completed: !!opts.final, name: opts.final ? 'STATUS_FINAL' : opts.period ? 'STATUS_IN_PROGRESS' : 'STATUS_SCHEDULED' }, period: opts.period || 0, displayClock: opts.clock || '' },
      odds: opts.odds ? [{ details: opts.odds }] : [],
      competitors: [
        { homeAway: 'home', score: opts.homeScore != null ? String(opts.homeScore) : '', team: { displayName: home, abbreviation: home.slice(0, 3).toUpperCase(), logo: 'http://x/' + home + '.png' } },
        { homeAway: 'away', score: opts.awayScore != null ? String(opts.awayScore) : '', team: { displayName: away, abbreviation: away.slice(0, 3).toUpperCase(), logo: 'http://x/' + away + '.png' } }
      ]
    }]
  };
}

function loadBackend() {
  const ss = makeSpreadsheet();
  const cache = makeCache();
  const props = {};
  const triggers = [];
  sentRequests.length = 0;
  fetchLog.length = 0;
  const ctx = {
    console,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush: () => {} },
    CacheService: { getScriptCache: () => cache },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); } }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, tryLock: () => true, releaseLock: () => {} }) },
    Utilities: {
      getUuid: () => require('crypto').randomUUID(),
      formatDate: (d, tz, fmt) => fmt === 'u' ? String(mockWeekday != null ? mockWeekday : ((d.getDay() + 6) % 7) + 1) : d.toISOString().slice(0, 10).replace(/-/g, '')
    },
    Session: { getScriptTimeZone: () => 'America/New_York', getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    UrlFetchApp: {
      fetch: (url, opts) => {
        counters.fetch++; fetchLog.push({ url: String(url), opts: opts || {} });
        if (String(url).indexOf('frontdoor.example') >= 0) return { getResponseCode: () => 200, getContentText: () => '{"ok":true}' };
        return espnResponse();
      },
      fetchAll: reqs => { counters.fetchAll++; sentRequests.push(...reqs); return reqs.map(() => espnResponse()); }
    },
    MailApp: { sendEmail: m => { counters.mails++; sentMails.push(m); }, getRemainingDailyQuota: () => mailQuota },
    ScriptApp: (() => {
      const chain = { create() { triggers.push({ getHandlerFunction: () => chain._fn }); return chain; } };
      ['timeBased', 'everyDays', 'atHour', 'everyMinutes', 'everyHours', 'onWeekDay', 'at', 'forSpreadsheet', 'onChange'].forEach(m => { chain[m] = () => chain; });
      return {
        WeekDay: { MONDAY: 'MONDAY', SUNDAY: 'SUNDAY' },
        getProjectTriggers: () => triggers.slice(),
        newTrigger: fn => { chain._fn = fn; return chain; },
        deleteTrigger: t => { const i = triggers.indexOf(t); if (i >= 0) triggers.splice(i, 1); }
      };
    })(),
    Logger: { log: () => {} },
    ContentService: { createTextOutput: s => ({ _s: s, setMimeType() { return this; } }), MimeType: { JSON: 'json' } }
  };
  vm.createContext(ctx);
  // Apps Script shares one global scope across every file in the project -- load them all
  const dir = path.join(__dirname, '..', 'backend');
  ['Code.gs'].concat(fs.readdirSync(dir).filter(f => f.endsWith('.gs') && f !== 'Code.gs').sort()).forEach(f => {
    vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), ctx, { filename: f });
  });
  const call = (action, payload = {}) => JSON.parse(ctx.handle({ parameter: {}, postData: { contents: JSON.stringify(Object.assign({ action }, payload)) } })._s);
  return { ctx, ss, cache, props, call, triggers };
}

// ---------------------------------------------------------------- tiny test runner
const results = [];
function test(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n    ') : String(e)]); }
}
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || 'mismatch') + ': expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a)); }
function ok(v, msg) { if (!v) throw new Error(msg || 'expected truthy'); }

// ---------------------------------------------------------------- fixtures
const DAY = 86400000;
function seedLeague(env, opts = {}) {
  const { ctx, ss, call } = env;
  call('getState'); // triggers ensureSheets -> creates every tab + default season + admin p1
  const players = ss.getSheetByName('Players');
  const hdr = players._data[0];
  const addPlayer = (id, name, team) => players.appendRow(hdr.map(h => ({ id, name, teamName: team, pin: '2222', isAdmin: false, active: true, joinedSeason: 2026 })[h] ?? ''));
  addPlayer('p2', 'Pat Two', 'TEAM2');
  addPlayer('p3', 'Sam Three', 'TEAM3');

  const kickoff = new Date(Date.now() + (opts.kickoffOffset != null ? opts.kickoffOffset : 2 * DAY)).toISOString();
  const games = ss.getSheetByName('Games');
  const ghdr = games._data[0];
  for (let i = 1; i <= 10; i++) {
    games.appendRow(ghdr.map(h => ({ week: 1, gameId: 'g' + i, espnEventId: 'E' + i, awayTeam: 'Away' + i, homeTeam: 'Home' + i, favorite: 'Home' + i, spread: 3, source: 'espn', kickoff, locked: true, isFinal: false })[h] ?? ''));
  }
  const snap = ss.getSheetByName('LineSnapshot');
  const shdr = snap._data[0];
  snap.appendRow(shdr.map(h => ({ week: 1, espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', favorite: 'Fav U', spread: 14, kickoff })[h] ?? ''));
  // PerfectWeeks / CareerHistory aren't in HEADERS (created by hand in the real spreadsheet)
  ss.insertSheet('PerfectWeeks').appendRow(['playerId', 'teamName', 'week', 'year', 'totalGames']);
  ss.insertSheet('CareerHistory').appendRow(['playerId', 'name', 'teamName', 'year', 'points']);
  // season currentWeek = 1 (default)
  env.ctx.invalidateStateCache();
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff }));
  espnEvents.push(mkEvent('E100', 'Dog U', 'Fav U', { date: kickoff }));
  return { kickoff };
}
function picksPayload(playerId, upset) {
  const picks = [];
  for (let i = 1; i <= 10; i++) picks.push({ gameId: 'g' + i, pickedTeam: 'Home' + i, isUpset: false });
  picks.push(Object.assign({ isUpset: true }, upset));
  return { week: 1, playerId, picks };
}
const rowsOf = (env, name) => { env.ctx._sheetDataCache = {}; return env.ctx.sheetToObjects(name); };

// ---------------------------------------------------------------- tests
test('getState returns full state and is served from cache on the 2nd call', () => {
  const env = loadBackend(); seedLeague(env);
  const a = env.call('getState');
  ok(a.ok, a.error); eq(a.players.length, 3, 'players'); eq(a.games.length, 10, 'games');
  const b = env.call('getState');
  eq(b.players.length, 3); eq(b._version, a._version);
  ok(env.cache.get('appState_v3_n'), 'state cache should be populated');
});

test('state cache survives >100KB payloads via chunking', () => {
  const env = loadBackend();
  const big = 'x'.repeat(250000);
  ok(env.ctx.cachePutChunked_(env.cache, 'k', big, 60), 'put');
  eq(env.ctx.cacheGetChunked_(env.cache, 'k').length, 250000);
  env.cache.remove('k_1');
  eq(env.ctx.cacheGetChunked_(env.cache, 'k'), null, 'missing chunk must be a miss');
});

test('a write action invalidates the state cache (router-level)', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('getState');
  const r = env.call('adminOverrideLine', { adminId: 'p1', gameId: 'g1', favorite: 'Away1', spread: 7 });
  ok(r.ok, r.error);
  const s = env.call('getState');
  eq(s.games.find(g => g.gameId === 'g1').favorite, 'Away1', 'override must be visible immediately');
});

test('read-only actions do NOT invalidate the state cache', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('getState');
  const gen = env.cache.get('appStateGen');
  env.call('getStandings'); env.call('getMessages', { type: 'general' });
  eq(env.cache.get('appStateGen'), gen);
});

test('submitPicks writes 11 picks; resubmitting replaces instead of duplicating', () => {
  const env = loadBackend(); seedLeague(env);
  let r = env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  ok(r.ok, r.error);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2').length, 11);
  r = env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  ok(r.ok, r.error);
  const mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2');
  eq(mine.length, 11, 'no duplicates after resubmit');
  eq(mine.filter(p => p.isUpset === true).length, 1);
  eq(rowsOf(env, 'Games').filter(g => g.source === 'external').length, 1, 'external game created once');
});

test('submitPicks leaves other players\' picks untouched', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  env.call('submitPicks', picksPayload('p3', { gameId: 'g2', pickedTeam: 'Away2' }));
  env.call('submitPicks', picksPayload('p2', { gameId: 'g3', pickedTeam: 'Away3' }));
  const all = rowsOf(env, 'Picks');
  eq(all.filter(p => p.playerId === 'p3').length, 11);
  eq(all.filter(p => p.playerId === 'p2' && p.isUpset === true)[0].gameId, 'g3');
});

test('submitPicks reads only the saver\'s rows and rewrites them in place (no whole-tab read, no row shifting on a re-save)', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  env.call('submitPicks', picksPayload('p3', { gameId: 'g2', pickedTeam: 'Away2' }));
  // an older week's rows for p2 sit below p3's (interleaved, as on the real sheet)
  const ps = env.ss.getSheetByName('Picks'); const h = ps._data[0];
  ps.appendRow(h.map(k => ({ week: 0, playerId: 'p2', gameId: 'old', pickedTeam: 'X', isUpset: false })[k] ?? ''));
  const before = ps._data.map(r => r.slice());
  const real = env.ctx.sheetToObjects; let wholeTabReads = 0;
  env.ctx.sheetToObjects = n => { if (n === 'Picks') wholeTabReads++; return real(n); };
  const deletesBefore = counters.deleteRows;
  // same 11 picks, one changed: overwritten in place
  const again = picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }); again.picks[4].pickedTeam = 'Away5';
  ok(env.call('submitPicks', again).ok);
  eq(wholeTabReads, 0, 'whole Picks tab not read'); eq(counters.deleteRows, deletesBefore, 'no rows deleted');
  eq(ps._data.length, before.length, 'no rows added');
  ps._data.forEach((r, i) => { if (r[h.indexOf('playerId')] !== 'p2' || r[h.indexOf('week')] !== 1) eq(r, before[i], 'other rows untouched at row ' + (i + 1)); });
  env.ctx.sheetToObjects = real;
  let mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2' && p.week === 1);
  eq(mine.length, 11); eq(mine.find(p => p.gameId === 'g5').pickedTeam, 'Away5');
  // grow: leave only 3 of p2's week-1 rows, then save 11 -> 3 overwritten + 8 appended
  const keep = []; ps._data.forEach((r, i) => { if (i && r[h.indexOf('playerId')] === 'p2' && r[h.indexOf('week')] === 1) keep.push(i); });
  keep.slice(3).reverse().forEach(i => ps._data.splice(i, 1)); env.ctx._sheetDataCache = {};
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g3', pickedTeam: 'Away3' })).ok);
  mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2' && p.week === 1);
  eq(mine.length, 11, 'grew back to 11'); eq(mine.filter(p => p.isUpset === true).map(p => p.gameId), ['g3']);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p3').length, 11, 'p3 untouched');
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2' && p.week === 0).length, 1, 'old week untouched');
  // shrink: 13 rows on file (2 stray duplicates) -> 11 written, 2 deleted
  const extra = ps._data.find((r, i) => i && r[h.indexOf('playerId')] === 'p2' && r[h.indexOf('week')] === 1);
  ps.appendRow(extra.slice()); ps.appendRow(extra.slice()); env.ctx._sheetDataCache = {};
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g3', pickedTeam: 'Away3' })).ok);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2' && p.week === 1).length, 11, 'strays removed');
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p3').length, 11, 'p3 still untouched');
  // the app sees the save at once (picks bundle busted)
  eq(env.call('getState').picks.filter(p => p.playerId === 'p2' && p.week === 1).length, 11);
});

test('submitPicks: plain refusals come back without taking the lock; busy lock names the real reason', () => {
  const env = loadBackend(); seedLeague(env);
  let locks = 0; env.ctx.LockService.getScriptLock = () => ({ waitLock: () => { locks++; throw new Error('busy'); }, tryLock: () => true, releaseLock: () => {} });
  const two = picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }); two.picks.push({ gameId: 'g2', pickedTeam: 'Away2', isUpset: true });
  ok(/Only one Upset Special/.test(env.call('submitPicks', two).error));
  ok(/at least one/.test(env.call('submitPicks', { week: 1, playerId: 'p2', picks: [] }).error));
  eq(locks, 0, 'no lock wait for a refusal');
  ok(/league is busy saving other picks/.test(env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' })).error));
});

test('photos: getState carries a per-player avatarVer that changes with the photo and matches the app\'s own', () => {
  const env = loadBackend(); seedLeague(env);
  const ps = env.ss.getSheetByName('Players'); const h = ps._data[0];
  ps._data[2][h.indexOf('avatar')] = 'data:image/jpeg;base64,AAAA'; env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
  let p = env.call('getState', { compact: 1 }).players;
  const v1 = p.find(x => x.id === 'p2').avatarVer;
  ok(v1 && p.find(x => x.id === 'p3').avatarVer === '', 'no photo = empty version');
  ok(p.find(x => x.id === 'p2').hasAvatar, 'hasAvatar kept for older apps');
  ps._data[2][h.indexOf('avatar')] = 'data:image/jpeg;base64,AAAB'; env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
  p = env.call('getState', { compact: 1 }).players;
  ok(p.find(x => x.id === 'p2').avatarVer !== v1, 'changes with the photo');
  // the app computes the same fingerprint for a photo it just uploaded
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('function avatarVer_('), html.indexOf('function loadAvatarStore_('));
  const ctx = {}; vm.createContext(ctx); vm.runInContext(src, ctx);
  const big = 'data:image/jpeg;base64,' + require('crypto').randomBytes(9000).toString('base64');
  eq(ctx.avatarVer_(big), env.ctx.avatarVer_(big)); eq(ctx.avatarVer_(''), '');
});

test('plain (old-app) getState requests are counted per day for the nightly report; compact ones are not', () => {
  const env = loadBackend(); seedLeague(env);
  const base = env.ctx.dailyCountTotal_('getStatePlain', 7); // seedLeague's own plain call
  env.call('getState', { compact: 1 }); env.call('getState', { compact: 1 });
  eq(env.ctx.dailyCountTotal_('getStatePlain', 7), base);
  env.call('getState'); env.call('getState');
  eq(env.ctx.dailyCountTotal_('getStatePlain', 7), base + 2);
});

test('BUG FIX: Upset Special on the favorite of a NEW external game is rejected', () => {
  const env = loadBackend(); seedLeague(env);
  const r = env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Fav U' }));
  eq(r.ok, false); ok(/underdog/.test(r.error), r.error);
});

test('Upset Special on a game with NO frozen line is rejected (no client-supplied spreads)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  espnEvents.push(mkEvent('E999', 'Nobody', 'Someone', { date: kickoff }));
  const r = env.call('submitPicks', picksPayload('p2', { espnEventId: 'E999', awayTeam: 'Nobody', homeTeam: 'Someone', pickedTeam: 'Nobody', favorite: 'Someone', spread: 40 }));
  eq(r.ok, false); ok(/frozen line/.test(r.error), r.error);
  eq(rowsOf(env, 'Games').filter(g => g.source === 'external').length, 0, 'no game row created');
});

test('REGRESSION (Uncle D, wk4): can change a later game after his board-game Upset Special kicked off', () => {
  const env = loadBackend(); seedLeague(env);
  // g1 = his Upset Special AND straight pick (same team, board mode), later games still open
  const upset = { gameId: 'g1', pickedTeam: 'Away1' };
  const first = picksPayload('p2', upset);
  first.picks[0].pickedTeam = 'Away1';
  let r = env.call('submitPicks', first);
  ok(r.ok, r.error);
  // g1 kicks off (noon); g9 still hours away
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i && row[h.indexOf('gameId')] === 'g1') row[h.indexOf('kickoff')] = new Date(Date.now() - 3600000).toISOString(); });
  env.ctx.invalidateStateCache();
  const second = picksPayload('p2', upset);
  second.picks[0].pickedTeam = 'Away1';
  second.picks[8].pickedTeam = 'Away9'; // the "Alabama -> South Carolina" change
  r = env.call('submitPicks', second);
  ok(r.ok, 'change should be accepted: ' + r.error);
  eq(rowsOf(env, 'Picks').find(p => p.playerId === 'p2' && p.gameId === 'g9' && p.isUpset !== true).pickedTeam, 'Away9');
});

test('submitPicks rejects a changed pick on a locked game', () => {
  const env = loadBackend(); seedLeague(env, { kickoffOffset: -3600000 });
  const r = env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  eq(r.ok, false); ok(/locked/.test(r.error), r.error);
});

test('deleteRowsByMatch removes exactly the matching rows (grouped deletes)', () => {
  const env = loadBackend(); seedLeague(env);
  const sh = env.ss.getSheetByName('Ledger');
  const hdr = sh._data[0];
  const who = ['a', 'b', 'b', 'a', 'b', 'b', 'b', 'a'];
  who.forEach((p, i) => sh.appendRow(hdr.map(h => ({ playerId: p, season: 2026, type: 't', amount: i })[h] ?? '')));
  env.ctx._sheetDataCache = {};
  env.ctx.deleteRowsByMatch('Ledger', r => r.playerId === 'b');
  eq(rowsOf(env, 'Ledger').map(r => r.amount), [0, 3, 7]);
});

test('appendObjects_ maps by the LIVE header order, not HEADERS', () => {
  const env = loadBackend(); seedLeague(env);
  const sh = env.ss.getSheetByName('BowlWinners');
  sh._data[0] = ['year', 'playerId', 'name', 'teamName', 'position', 'points']; // reordered
  env.ctx.appendObjects_('BowlWinners', [{ playerId: 'p9', name: 'N', teamName: 'T', year: 2025, position: 1, points: 10 }]);
  eq(sh._data[1], [2025, 'p9', 'N', 'T', 1, 10]);
});

test('updateRowsByMatchBatch_ updates first match per change and only dirty rows', () => {
  const env = loadBackend(); seedLeague(env);
  const n = env.ctx.updateRowsByMatchBatch_('Games', [
    { match: r => r.gameId === 'g2', updates: { spread: 9 } },
    { match: r => r.gameId === 'g5', updates: { spread: 1, bogusColumn: 'x' } }
  ]);
  eq(n, 2);
  const g = rowsOf(env, 'Games');
  eq(g.find(x => x.gameId === 'g2').spread, 9); eq(g.find(x => x.gameId === 'g5').spread, 1); eq(g.find(x => x.gameId === 'g1').spread, 3);
});

test('adminFetchResults marks games final in one pass and auto-archives a perfect week', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  // every favorite (home) wins by 10 > spread 3, so p2 (picked all homes) is perfect
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, final: true, homeScore: 20, awayScore: 10 }));
  const r = env.call('adminFetchResults', { adminId: 'p1', week: 1 });
  ok(r.ok, r.error);
  eq(r.updates.filter(u => u.final).length, 10);
  eq(rowsOf(env, 'Games').filter(g => g.week === 1 && g.isFinal === true).length, 10);
  const pw = rowsOf(env, 'PerfectWeeks');
  eq(pw.map(r => r.playerId), ['p2'], 'perfect week must auto-archive (was silently failing)');
  const st = env.call('getStandings');
  eq(st.standings.find(s => s.playerId === 'p2').correct, 10);
});

test('live-game auto default picks: batched, no duplicates on repeat', () => {
  const env = loadBackend(); seedLeague(env, { kickoffOffset: -3600000 });
  env.props.lastAutoScoreFetch = '0';
  env.call('getState');
  const first = rowsOf(env, 'Picks').filter(p => p.isAutoDefault === true).length;
  eq(first, 3 * 10, '3 active players x 10 kicked-off games');
  env.props.lastAutoScoreFetch = '0';
  env.call('getState');
  eq(rowsOf(env, 'Picks').filter(p => p.isAutoDefault === true).length, first, 'second run adds nothing');
});

test('REGRESSION (wk4): automatic score updates also finalize Upset Special games outside the board', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  // everything kicks off and ends; only the automatic path runs (no admin Fetch Results)
  const past = new Date(Date.now() - 5 * 3600000).toISOString();
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i) row[h.indexOf('kickoff')] = past; });
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: past, final: true, homeScore: 30, awayScore: 20 }));
  espnEvents.push(mkEvent('E100', 'Dog U', 'Fav U', { date: past, final: true, homeScore: 10, awayScore: 24 }));
  env.props.lastAutoScoreFetch = '0';
  env.ctx.invalidateStateCache();
  env.call('getState');
  const ext = rowsOf(env, 'Games').find(g => g.source === 'external');
  eq(ext.isFinal, true, 'external Upset Special game must be scored automatically');
  eq(env.call('getStandings').standings.find(s => s.playerId === 'p2').upsetWins, 1);
  eq(rowsOf(env, 'Picks').filter(p => p.isAutoDefault === true && p.gameId === ext.gameId).length, 0, 'never auto-default an external game');
});

test('ESPN date ranges are fetched in parallel (fetchAll), deduped', () => {
  const env = loadBackend();
  espnEvents = [mkEvent('1', 'A', 'B', {}), mkEvent('2', 'C', 'D', {})];
  const before = counters.fetchAll;
  const evs = env.ctx.fetchEspnScoreboardRange('20260901', '20260911');
  eq(evs.length, 2, 'same events every day must dedupe');
  eq(counters.fetchAll - before, 1, 'one fetchAll call for 11 days');
});

test('submitSlate requires the assigned picker or an admin', () => {
  const env = loadBackend(); seedLeague(env);
  const games = [{ awayTeam: 'X', homeTeam: 'Y', espnEventId: 'E100' }];
  let r = env.call('submitSlate', { week: 2, games, playerId: 'p3' });
  eq(r.ok, false);
  r = env.call('submitSlate', { week: 2, games });
  eq(r.ok, false);
  r = env.call('submitSlate', { week: 2, games, playerId: 'p1' });
  ok(r.ok, r.error);
});

test('admin name-claim endpoints now require admin (accept adminId or playerId)', () => {
  const env = loadBackend(); seedLeague(env);
  eq(env.call('adminGetNameClaims', { playerId: 'p2' }).ok, false);
  ok(env.call('adminGetNameClaims', { playerId: 'p1' }).ok);
  eq(env.call('adminReviewNameClaim', { playerId: 'p2', claimId: 'x', decision: 'approved' }).ok, false);
});

test('postMessage sends pushes in one parallel batch', () => {
  const env = loadBackend(); seedLeague(env);
  const pl = env.ss.getSheetByName('Players');
  const hdr = pl._data[0];
  pl._data.slice(1).forEach(row => { row[hdr.indexOf('fcmToken')] = 'tokA,tokB'; });
  env.props.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: 'proj' });
  env.cache.put('fcm_access_token', 'at');
  const before = counters.fetchAll, beforeFetch = counters.fetch;
  const r = env.call('postMessage', { playerId: 'p1', type: 'general', message: 'hello' });
  ok(r.ok, r.error);
  eq(counters.fetchAll - before, 1, 'one fetchAll'); eq(counters.fetch - beforeFetch, 0, 'no serial fetches');
  const m = env.call('getMessages', { type: 'general' });
  eq(m.messages.length, 1, 'new message visible immediately');
});

test('re-running the snapshot never overwrites a frozen line, only adds new games', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  // ESPN now shows E100 at a DIFFERENT line, plus a brand-new game E200
  espnEvents = [
    mkEvent('E100', 'Dog U', 'Fav U', { date: kickoff, odds: 'FAV -3' }),
    mkEvent('E200', 'New A', 'New B', { date: kickoff, odds: 'NEW -7' })
  ];
  env.ctx._sheetDataCache = {};
  const added = env.ctx.snapshotWeeklyLines(1);
  eq(added, 1, 'only the new game is added');
  const snap = rowsOf(env, 'LineSnapshot').filter(r => r.week === 1);
  const e100 = snap.filter(r => String(r.espnEventId) === 'E100');
  eq(e100.length, 1, 'no duplicate row for the frozen game');
  eq(e100[0].spread, 14, 'frozen spread untouched');
  eq(e100[0].favorite, 'Fav U', 'frozen favorite untouched');
  ok(snap.some(r => String(r.espnEventId) === 'E200'), 'new game captured');
});

// ---------------------------------------------------------------- Notifications.gs
function enablePush(env) {
  const pl = env.ss.getSheetByName('Players');
  const hdr = pl._data[0];
  pl._data.slice(1).forEach((row, i) => { row[hdr.indexOf('fcmToken')] = 'tok' + i + 'a,tok' + i + 'b'; });
  env.props.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: 'proj' });
  env.cache.put('fcm_access_token', 'at');
}
// home (favorite, -3) wins by `margin`; E100 external upset: Dog U beats Fav U
function finishWeek(env, kickoff, margin) {
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, final: true, homeScore: 20 + margin, awayScore: 20 }));
  espnEvents.push(mkEvent('E100', 'Dog U', 'Fav U', { date: kickoff, final: true, homeScore: 10, awayScore: 24 }));
  const r = env.call('adminFetchResults', { adminId: 'p1', week: 1 });
  ok(r.ok, r.error);
}

test('week-final job scores straight picks AGAINST THE SPREAD and counts external Upset Specials', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  finishWeek(env, kickoff, 2); // favorites win by 2 but the spread is 3 -> underdogs cover
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  const uh = rowsOf(env, 'UpsetHistory').find(r => r.teamName === 'TEAM2');
  eq(uh.correctCount, 0, 'picked all favorites, none covered');
  eq(uh.hit, true, 'external Upset Special counted');
  eq(uh.upsetPts, 14); eq(uh.weekPts, 14);
  const st = env.call('getStandings').standings.find(s => s.playerId === 'p2');
  eq(st.points, uh.weekPts, 'UpsetHistory must match the standings');
  const finals = pushes().filter(m => /Final/.test(m.notification.title));
  eq(finals.length, 10 * 3 * 2, '10 games x 3 players x 2 devices, each token separately');
  ok(/Away1 covered — 0\/1 players correct/.test(finals[0].notification.body), finals[0].notification.body);
});

test('Upset Alert: an Upset Special underdog leading in the 4th pushes ONLY the players who picked it, once', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  env.call('submitPicks', picksPayload('p3', { gameId: 'g1', pickedTeam: 'Away1' }));
  // every game kicked off an hour ago
  const games = env.ss.getSheetByName('Games'), gh = games._data[0];
  const past = new Date(Date.now() - 3600000).toISOString();
  games._data.slice(1).forEach(r => { r[gh.indexOf('kickoff')] = past; });
  env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
  env.call('getState'); // the alert check reads the cached state
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: past, period: 3, awayScore: 14, homeScore: 7 }));
  espnEvents.push(mkEvent('E100', 'Dog U', 'Fav U', { date: past, period: 4, clock: '6:12', awayScore: 24, homeScore: 10 }));
  [...env.cache._m.keys()].filter(k => k.indexOf('allEspnScores') === 0).forEach(k => env.cache.remove(k)); // the shared 45s ESPN copy
  env.ctx.checkGameFinalNotifications();
  let alerts = pushes().filter(m => /Upset Alert/.test(m.notification.title));
  eq(alerts.length, 2, 'p2 only (2 devices) -- Away1 leads but only in the 3rd');
  ok(alerts.every(m => /tok1/.test(m.token)), 'p2 is the 2nd player row');
  ok(/Dog U 24, Fav U 10 in the 4th \(6:12\)\. Your Upset Special pays \+14/.test(alerts[0].notification.body), alerts[0].notification.body);
  eq(alerts[0].data.tag, 'upset-' + rowsOf(env, 'Games').find(g => g.espnEventId === 'E100').gameId);

  env.ctx.checkGameFinalNotifications();
  eq(pushes().filter(m => /Upset Alert/.test(m.notification.title)).length, 2, 'same lead is never re-sent');

  // Away1 (p3's upset) now leads in the 4th; Home2 (a favorite) leading never alerts
  espnEvents[0] = mkEvent('E1', 'Away1', 'Home1', { date: past, period: 4, awayScore: 21, homeScore: 17 });
  espnEvents[1] = mkEvent('E2', 'Away2', 'Home2', { date: past, period: 4, awayScore: 3, homeScore: 30 });
  [...env.cache._m.keys()].filter(k => k.indexOf('allEspnScores') === 0).forEach(k => env.cache.remove(k)); // the shared 45s ESPN copy
  env.ctx.checkGameFinalNotifications();
  alerts = pushes().filter(m => /Upset Alert/.test(m.notification.title));
  eq(alerts.length, 4, 'p3 now, on both devices');
  ok(alerts.slice(2).every(m => /tok2/.test(m.token) && /Away1 leads/.test(m.notification.title)));

  // score pushes off -> no alert
  const ups = env.ctx.upsetAlertLeads_([{ gameId: 'x', espnEventId: 'X', awayTeam: 'A', homeTeam: 'B', favorite: 'B' }],
    [{ espnEventId: 'X', status: 'live', period: 5, awayScore: '31', homeScore: '28' }], {});
  eq(ups.length, 1, 'overtime counts'); eq(ups[0].team, 'A');
  eq(env.ctx.upsetAlertLeads_([{ gameId: 'x', espnEventId: 'X', awayTeam: 'A', homeTeam: 'B', favorite: 'B' }],
    [{ espnEventId: 'X', status: 'live', period: 4, awayScore: '28', homeScore: '28' }], {}).length, 0, 'a tie is not a lead');
});

test('scores are matched to the board row BY TEAM when ESPN lists home/away the other way (neutral site)', () => {
  // 2026 Week 14: board Indiana @ UCLA, ESPN UCLA @ Indiana -- UCLA was credited with Indiana's 31
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, final: true, homeScore: 30, awayScore: 20 }));
  espnEvents[0] = mkEvent('E1', 'Home1', 'Away1', { date: kickoff, final: true, homeScore: 31, awayScore: 21 }); // reversed: Away1 won 31-21
  espnEvents.push(mkEvent('E100', 'Fav U', 'Dog U', { date: kickoff, final: true, homeScore: 10, awayScore: 31 })); // reversed: Fav U won
  ok(env.call('adminFetchResults', { adminId: 'p1', week: 1 }).ok);
  env.ctx._sheetDataCache = {};
  const g1 = rowsOf(env, 'Games').find(g => g.espnEventId === 'E1');
  eq([Number(g1.finalAwayScore), Number(g1.finalHomeScore)], [31, 21], 'Away1 keeps its own 31');
  const g2 = rowsOf(env, 'Games').find(g => g.espnEventId === 'E2');
  eq([Number(g2.finalAwayScore), Number(g2.finalHomeScore)], [20, 30], 'same orientation is untouched');
  const dog = rowsOf(env, 'Games').find(g => g.espnEventId === 'E100');
  eq([Number(dog.finalAwayScore), Number(dog.finalHomeScore)], [10, 31], 'Dog U lost 10-31 -> no Upset Special hit');
  env.ctx.checkGameFinalNotifications();
  eq(rowsOf(env, 'UpsetHistory').find(r => r.teamName === 'TEAM2').hit, false);

  // the 5-minute auto score sync takes the same path
  const env2 = loadBackend(); const k2 = seedLeague(env2, { kickoffOffset: -3 * 3600000 }).kickoff;
  espnEvents = [mkEvent('E3', 'Home3', 'Away3', { date: k2, final: true, homeScore: 27, awayScore: 24 })];
  env2.ctx._sheetDataCache = {}; env2.ctx.autoFetchScoresForWeek(1); env2.ctx._sheetDataCache = {};
  const g3 = rowsOf(env2, 'Games').find(g => g.espnEventId === 'E3');
  eq([Number(g3.finalAwayScore), Number(g3.finalHomeScore)], [27, 24]);

  // the live Upset Alert feed too: the feed says home 'A' leads, and A is the board's AWAY underdog
  const leads = env.ctx.upsetAlertLeads_([{ gameId: 'x', espnEventId: 'X', awayTeam: 'A', homeTeam: 'B', favorite: 'B' }],
    [{ espnEventId: 'X', status: 'live', period: 4, awayTeam: 'B', homeTeam: 'A', awayScore: '10', homeScore: '17' }], {});
  eq(leads.length, 1); eq(leads[0].team, 'A'); eq([leads[0].awayScore, leads[0].homeScore], [17, 10]);
});

test('admin result override after the week wrapped up re-writes that week UpsetHistory', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  finishWeek(env, kickoff, 2); // Dog U wins 24-10
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  eq(rowsOf(env, 'UpsetHistory').find(r => r.teamName === 'TEAM2').hit, true);
  const gid = rowsOf(env, 'Games').find(g => g.espnEventId === 'E100').gameId;
  ok(env.call('adminOverrideResult', { adminId: 'p1', gameId: gid, awayScore: 10, homeScore: 24 }).ok);
  env.ctx._sheetDataCache = {};
  const uh = rowsOf(env, 'UpsetHistory').filter(r => r.teamName === 'TEAM2');
  eq(uh.length, 1, 'replaced, not duplicated'); eq(uh[0].hit, false); eq(Number(uh[0].upsetPts), 0);
});

test('Bowl Bonanza end to end: every round against the line, variable size, reversed ESPN listing, straight + upset rows, locks, champion, winners', () => {
  const env = loadBackend(); seedLeague(env);
  const ko = new Date(Date.now() + 10 * DAY).toISOString();
  const bowlRows = () => rowsOf(env, 'BowlGames');
  // round 1 has no fixed size (3 games here); quarter must be exactly 4
  ok(env.call('adminSetBowlGames', { adminId: 'p1', phase: 'quarter', games: [{ awayTeam: 'A', homeTeam: 'B' }] }).ok === false, 'quarter needs 4');
  ok(env.call('adminSetBowlGames', { adminId: 'p1', phase: 'round1', games: [
    { awayTeam: 'Alabama', homeTeam: 'Michigan', espnEventId: 'B1', kickoff: ko, homeLogo: 'mlogo' },
    { awayTeam: 'Oregon', homeTeam: 'Texas', kickoff: ko },
    { awayTeam: 'Navy', homeTeam: 'Tulane' }
  ] }).ok);
  // a stray game (regular-season / later CFP round) can be removed before posting
  ok(env.call('adminSetBowlGames', { adminId: 'p1', phase: 'round1', games: [{ awayTeam: 'Alabama', homeTeam: 'Michigan', espnEventId: 'B1', kickoff: ko, homeLogo: 'mlogo' }, { awayTeam: 'Oregon', homeTeam: 'Texas', kickoff: ko }, { awayTeam: 'TBD', homeTeam: 'Utah' }, { awayTeam: 'Navy', homeTeam: 'Tulane' }] }).ok);
  const tbd = bowlRows().find(g => g.awayTeam === 'TBD');
  ok(env.call('adminRemoveBowlGame', { adminId: 'p1', gameId: tbd.gameId }).ok);
  ok(env.call('adminRemoveBowlGame', { adminId: 'p2', gameId: bowlRows()[0].gameId }).ok === false, 'admins only');
  let bg = bowlRows();
  eq(bg.length, 3); eq(bg[0].espnEventId, 'B1'); eq(bg[0].homeLogo, 'mlogo');
  // ESPN lists the Oregon game the other way round, with longer names
  espnEvents = [
    mkEvent('B1', 'Alabama', 'Michigan', { date: ko, odds: 'MIC -3.5' }),
    mkEvent('B2', 'Texas Longhorns', 'Oregon Ducks', { date: ko, odds: 'ORE -7' }),
    mkEvent('B3', 'Navy', 'Tulane', { date: ko, odds: 'TUL -2.5' })
  ];
  ok(env.call('adminFetchBowlEspnLines', { adminId: 'p1', phase: 'round1' }).ok);
  bg = bowlRows();
  const [gA, gB, gC] = bg;
  eq(gA.favorite, 'Michigan'); eq(Number(gA.spread), 3.5);
  eq(gB.favorite, 'Oregon', 'favorite mapped onto our name for a reversed listing'); eq(gB.espnEventId, 'B2');
  eq(gC.favorite, 'Tulane'); ok(gC.kickoff, 'kickoff filled from ESPN');
  // picks before posting are refused; posting locks the matchups in
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: [] }).ok === false);
  ok(env.call('adminPostBowlPhase', { adminId: 'p1', phase: 'round1' }).ok);
  ok(env.call('adminSetBowlGames', { adminId: 'p1', phase: 'round1', games: [{ awayTeam: 'X', homeTeam: 'Y' }] }).ok === false, 'posted phase cannot be replaced');
  ok(env.call('adminRemoveBowlGame', { adminId: 'p1', gameId: gC.gameId }).ok === false, 'posted games cannot be removed');
  const straight = (a, b, c) => [{ gameId: gA.gameId, pickedTeam: a }, { gameId: gB.gameId, pickedTeam: b }, { gameId: gC.gameId, pickedTeam: c }];
  const up = (g, team) => ({ gameId: g.gameId, pickedTeam: team, isUpset: true });
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Michigan', 'Oregon').slice(0, 2).concat([up(gA, 'Alabama'), up(gB, 'Texas')]) }).ok === false, 'missing a game');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Michigan', 'Oregon', 'Tulane').concat([up(gA, 'Alabama')]) }).ok === false, 'needs 2 upsets');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Michigan', 'Oregon', 'Tulane').concat([up(gA, 'Alabama'), up(gA, 'Alabama')]) }).ok === false, 'upsets on different games');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Michigan', 'Oregon', 'Tulane').concat([up(gA, 'Michigan'), up(gB, 'Texas')]) }).ok === false, 'upset must be the underdog');
  const p2picks = straight('Michigan', 'Oregon', 'Tulane').concat([up(gA, 'Alabama'), up(gB, 'Texas')]);
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: p2picks }).ok);
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: p2picks }).ok, 're-save');
  eq(rowsOf(env, 'BowlPicks').filter(p => p.playerId === 'p2').length, 5, 'no duplicate rows after a re-save');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p3', picks: straight('Alabama', 'Texas', 'Navy').concat([up(gB, 'Texas'), up(gC, 'Navy')]) }).ok);
  // getState compact sends bowl picks packed
  const st = env.call('getState', { compact: 1 });
  eq((st.bowlPicks || []).length, 0); eq(st.bowlPicksCompact.r.length, 10);
  const r0 = st.bowlPicksCompact.r.find(r => st.bowlPicksCompact.p[r[1]] === 'p2' && (r[4] & 1));
  ok(r0 && st.bowlPicksCompact.ph[r0[0]] === 'round1', 'upset flag + phase round-trip');
  // game A kicks off: its picks (straight AND upset row) are frozen, the others still change
  const bsheet = env.ss.getSheetByName('BowlGames'); const bh = bsheet._data[0];
  bsheet._data[1][bh.indexOf('kickoff')] = new Date(Date.now() - DAY).toISOString();
  env.ctx._sheetDataCache = {};
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Alabama', 'Oregon', 'Tulane').concat([up(gA, 'Alabama'), up(gB, 'Texas')]) }).ok === false, 'locked straight pick');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Michigan', 'Oregon', 'Tulane').concat([up(gC, 'Navy'), up(gB, 'Texas')]) }).ok === false, 'locked upset cannot be moved off');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: straight('Michigan', 'Oregon', 'Navy').concat([up(gA, 'Alabama'), up(gB, 'Texas')]) }).ok, 'open game still changes');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p2', picks: p2picks }).ok);
  // late entry (game A already locked): skip it, pick every open game, 2 upsets on open games
  const late = [{ gameId: gB.gameId, pickedTeam: 'Texas' }, { gameId: gC.gameId, pickedTeam: 'Navy' }, up(gB, 'Texas'), up(gC, 'Navy')];
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p1', picks: [{ gameId: gA.gameId, pickedTeam: 'Alabama' }].concat(late) }).ok === false, 'no new pick on a locked game');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p1', picks: late.filter(p => p.gameId !== gC.gameId || p.isUpset) }).ok === false, 'open games still required');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p1', picks: late }).ok, 'late entry accepted');
  ok(env.call('submitBowlPicks', { phase: 'round1', playerId: 'p1', picks: late }).ok, 'late entry re-save');
  eq(rowsOf(env, 'BowlPicks').filter(p => p.playerId === 'p1').length, 4);
  // finals: Alabama upsets Michigan; Oregon (ESPN home) beats Texas; Tulane (-2.5) wins by 2, so Navy covers
  espnEvents = [
    mkEvent('B1', 'Alabama', 'Michigan', { date: ko, final: true, awayScore: 24, homeScore: 20 }),
    mkEvent('B2', 'Texas Longhorns', 'Oregon Ducks', { date: ko, final: true, awayScore: 10, homeScore: 30 }),
    mkEvent('B3', 'Navy', 'Tulane', { date: ko, final: true, awayScore: 19, homeScore: 21 })
  ];
  ok(env.call('adminFetchBowlResults', { adminId: 'p1', phase: 'round1' }).ok);
  bg = bowlRows();
  eq(Number(bg[1].finalAwayScore), 30, 'Oregon is OUR away team'); eq(Number(bg[1].finalHomeScore), 10);
  // champion: opens only once the semis are posted, semifinal teams only, locks at the first semi
  ok(env.call('submitBowlChampion', { playerId: 'p2', teamPicked: 'Oregon' }).ok === false, 'semis not posted');
  const sko = new Date(Date.now() + 20 * DAY).toISOString();
  ok(env.call('adminSetBowlGames', { adminId: 'p1', phase: 'semi', games: [{ awayTeam: 'Oregon', homeTeam: 'Tulane', kickoff: sko }, { awayTeam: 'Alabama', homeTeam: 'Navy', kickoff: sko }] }).ok);
  bowlRows().filter(g => g.phase === 'semi').forEach(g => ok(env.call('adminOverrideBowlLine', { adminId: 'p1', gameId: g.gameId, favorite: g.homeTeam, spread: 3 }).ok));
  ok(env.call('adminPostBowlPhase', { adminId: 'p1', phase: 'semi' }).ok);
  ok(env.call('submitBowlChampion', { playerId: 'p2', teamPicked: 'Texas' }).ok === false, 'not a semifinalist');
  ok(env.call('submitBowlChampion', { playerId: 'p2', teamPicked: 'Oregon' }).ok);
  ok(env.call('submitBowlChampion', { playerId: 'p2', teamPicked: 'Oregon' }).ok);
  eq(rowsOf(env, 'BowlChampion').filter(c => c.playerId === 'p2').length, 1);
  ok(env.call('submitBowlChampion', { playerId: 'p3', teamPicked: 'Navy' }).ok);
  // semis are against the line too (both favorites -3): p2 takes the favorites, p3 the dogs
  const semis = bowlRows().filter(g => g.phase === 'semi');
  ok(env.call('submitBowlPicks', { phase: 'semi', playerId: 'p2', picks: semis.map(g => ({ gameId: g.gameId, pickedTeam: g.homeTeam })) }).ok);
  ok(env.call('submitBowlPicks', { phase: 'semi', playerId: 'p3', picks: semis.map(g => ({ gameId: g.gameId, pickedTeam: g.awayTeam })) }).ok);
  const bs = env.ss.getSheetByName('BowlGames');
  bs._data.slice(1).forEach(row => { if (row[bh.indexOf('phase')] === 'semi') row[bh.indexOf('kickoff')] = new Date(Date.now() - 60000).toISOString(); });
  env.ctx._sheetDataCache = {};
  ok(env.call('submitBowlChampion', { playerId: 'p2', teamPicked: 'Tulane' }).ok === false, 'champion locked at the first semi');
  ok(env.call('submitBowlChampion', { playerId: 'p2', teamPicked: 'Oregon' }).ok, 'unchanged re-send is fine');
  // standings + Trophy Room winners use the same scoring. Round 1 is against the line: p2 = 1 (Oregon covers;
  // Tulane didn't) + 3.5 upset + 4 (Navy semi) + 5 champion; p3 = 2 (Alabama, Navy cover) + 4 (Oregon semi)
  // Tulane wins by 1 (Oregon covers), Navy by 10 (Navy covers): 4 pts each
  ok(env.call('adminOverrideBowlResult', { adminId: 'p1', gameId: semis[0].gameId, awayScore: 20, homeScore: 21 }).ok);
  ok(env.call('adminOverrideBowlResult', { adminId: 'p1', gameId: semis[1].gameId, awayScore: 10, homeScore: 20 }).ok);
  env.ctx.setSeasonConfig('bowlChampionWinner', 'Oregon');
  env.ctx._sheetDataCache = {};
  const stand = env.ctx.computeBowlStandings();
  eq(stand[0].playerId, 'p2'); eq(stand[0].points, 13.5); eq(stand[0].semiCorrect, 1); eq(stand[0].round1Correct, 1);
  eq(stand.find(s => s.playerId === 'p3').points, 6); eq(stand.find(s => s.playerId === 'p3').round1Correct, 2);
  const rec = env.call('adminRecordBowlWinners', { adminId: 'p1', year: 2026 });
  ok(rec.ok); eq(rec.winners[0].teamName, 'TEAM2'); eq(rec.winners[0].points, 13.5); eq(rec.winners.length, 3); eq(stand.find(s => s.playerId === 'p1').points, 1, 'late entry: Navy covers, both upsets miss');
});

test('scheduled template email: waits for its time, goes only to players who have not entered the bowls, never over quota, pushes too, sends once', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  pl._data.slice(1).forEach(row => { row[h.indexOf('email')] = row[h.indexOf('id')] + '@x.com'; });
  // a friend who joined just for the bowls: never approved, still counts in the bowl standings
  pl.appendRow(h.map(k => ({ id: 'pf', name: 'Friend', teamName: 'FRIEND', pin: '3333', isAdmin: false, active: false, email: 'pf@x.com' })[k] ?? ''));
  env.ctx._sheetDataCache = {}; env.ctx.invalidateStateCache();
  env.ctx.DriveApp = { getFileById: () => ({ getName: () => 'bowl_reminder.html', getBlob: () => ({ getDataAsString: () => '<p>get your picks in</p>' }) }) };
  const bp = env.ss.getSheetByName('BowlPicks'); const bh = bp._data[0];
  bp.appendRow(bh.map(k => ({ phase: 'round1', playerId: 'p2', gameId: 'bgX', pickedTeam: 'A', isUpset: false })[k] ?? ''));
  env.ctx._sheetDataCache = {};
  ok(env.call('adminScheduleTemplateEmail', { adminId: 'p2', templateId: 't', subject: 'S', sendAt: new Date(Date.now() + 3600e3).toISOString() }).ok === false, 'admins only');
  ok(env.call('adminScheduleTemplateEmail', { adminId: 'p1', templateId: 't', subject: 'S', sendAt: new Date(Date.now() - 60e3).toISOString() }).ok === false, 'future only');
  const r = env.call('adminScheduleTemplateEmail', { adminId: 'p1', templateId: 't', subject: 'Bowl picks due', audience: 'bowlNotEntered', sendAt: new Date(Date.now() + 3600e3).toISOString(), pushText: 'Tap to pick' });
  ok(r.ok); eq(r.scheduled.length, 1); eq(r.scheduled[0].name, 'bowl_reminder');
  sentMails.length = 0; sentRequests.length = 0; mailQuota = 100;
  eq(env.ctx.runScheduledEmails_(), 0, 'not due yet'); eq(sentMails.length, 0);
  const list = JSON.parse(env.props.SCHEDULED_EMAILS); list[0].sendAt = new Date(Date.now() - 1000).toISOString(); env.props.SCHEDULED_EMAILS = JSON.stringify(list);
  mailQuota = 1;
  eq(env.ctx.runScheduledEmails_(), 1);
  eq(sentMails.length, 1, 'capped at the quota'); ok(sentMails[0].to !== 'p2@x.com', 'p2 already entered');
  const done = JSON.parse(env.props.SCHEDULED_EMAILS_DONE)[0];
  eq(done.sent, 1); eq(done.skippedForQuota, 1, 'p1 + p3 not entered (pending friend is not emailed)');
  ok(pushes().length > 0 && pushes().every(m => m.notification.body === 'Tap to pick'), 'pushed');
  eq(JSON.parse(env.props.SCHEDULED_EMAILS).length, 0, 'taken off the list');
  eq(env.ctx.runScheduledEmails_(), 0, 'never sent twice');
  // cancel
  const c = env.call('adminScheduleTemplateEmail', { adminId: 'p1', templateId: 't', subject: 'X', sendAt: new Date(Date.now() + 7200e3).toISOString() });
  eq(env.call('adminCancelScheduledEmail', { adminId: 'p1', id: c.scheduled[0].id }).scheduled.length, 0);
  // the template list shows the queue and what ran
  env.ctx.getEmailTemplateFolder_ = () => ({ getFiles: () => ({ hasNext: () => false }), getUrl: () => 'u' });
  eq(env.call('adminListEmailTemplates', { adminId: 'p1' }).scheduledDone.length, 1);
});

test('bowl email audiences: entrants (incl. pending friends) and entrants still missing picks in the latest round; unknown reaches nobody', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  pl._data.slice(1).forEach(row => { row[h.indexOf('email')] = row[h.indexOf('id')] + '@x.com'; });
  pl.appendRow(h.map(k => ({ id: 'pf', name: 'Friend', teamName: 'FRIEND', pin: '3333', isAdmin: false, active: false, email: 'pf@x.com' })[k] ?? ''));
  const add = (tab, o) => { const s = env.ss.getSheetByName(tab); s.appendRow(s._data[0].map(k => o[k] ?? '')); env.ctx._sheetDataCache = {}; };
  const at = hrs => new Date(Date.now() + hrs * 3600e3).toISOString();
  const who = a => env.ctx.getEmailRecipients_({ audience: a }, false).map(e => e.split('@')[0]).sort().join();
  const game = (phase, id, hrs) => add('BowlGames', { phase, gameId: id, awayTeam: 'A' + id, homeTeam: 'H' + id, favorite: 'H' + id, spread: 3, kickoff: at(hrs), locked: true, isFinal: false });
  const pick = (phase, playerId, gameId) => add('BowlPicks', { phase, playerId, gameId, pickedTeam: 'A' + gameId, isUpset: false });
  game('round1', 'r', 5); pick('round1', 'p2', 'r'); pick('round1', 'p3', 'r'); pick('round1', 'pf', 'r');
  eq(who('bowlEntered'), 'p2,p3,pf'); eq(who('bowlNotEntered'), 'p1'); eq(who('bowlMissingPicks'), '');
  game('quarter', 'q1', -1); game('quarter', 'q2', 5);
  eq(who('bowlMissingPicks'), 'p2,p3,pf', 'a new round: everyone who entered owes picks, p1 never entered');
  pick('quarter', 'p2', 'q2');
  eq(who('bowlMissingPicks'), 'p3,pf', 'p2 is done: the locked game can no longer be picked');
  game('semi', 's1', 48); game('semi', 's2', 72); pick('semi', 'p2', 's1'); pick('semi', 'p2', 's2');
  eq(who('bowlMissingPicks'), 'p2,p3,pf', 'p2 still owes the Champion pick');
  add('BowlChampion', { playerId: 'p2', teamPicked: 'As1' });
  eq(who('bowlMissingPicks'), 'p3,pf');
  eq(who('all'), 'p1,p2,p3'); eq(who('typo'), '', 'never falls back to everyone');
  env.ctx.DriveApp = { getFileById: () => ({ getName: () => 'x.html' }) };
  ok(env.call('adminScheduleTemplateEmail', { adminId: 'p1', templateId: 't', subject: 'S', audience: 'typo', sendAt: at(1) }).ok === false);
  eq(env.call('adminScheduleTemplateEmail', { adminId: 'p1', templateId: 't', subject: 'S', audience: 'bowlMissingPicks', sendAt: at(1) }).scheduled[0].audience, 'bowlMissingPicks');
});

test('season finale recap: a "Looking Ahead" section from the AI is removed, the rest is kept', () => {
  const env = loadBackend();
  const L = t => '<div style="font-size:11px;font-weight:800;">' + t + '</div>';
  const html = L('Week 14 Recap') + '<p>CADE won.</p><hr style="border:none;">' + L('Looking Ahead') + '<p>Next week somebody earns it.</p>' + L('Shout-outs') + '<p>kept</p>';
  const out = env.ctx.stripLookingAhead_(html);
  ok(out.indexOf('Looking Ahead') < 0 && out.indexOf('Next week') < 0, out);
  ok(out.indexOf('CADE won.') >= 0 && out.indexOf('kept') >= 0 && out.indexOf('Week 14 Recap') >= 0);
  eq(env.ctx.stripLookingAhead_(L('Winners') + '<p>a</p>' + L('Looking ahead') + '<p>b</p>'), L('Winners') + '<p>a</p>', 'at the end too');
});

test('season finale: champions + payouts from the full pot, ties pool and split their places, Bowl Bonanza teaser', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' })); // +14
  env.call('submitPicks', picksPayload('p3', { gameId: 'g1', pickedTeam: 'Away1' }));
  finishWeek(env, kickoff, 2); // underdogs cover: p3's straight Away picks score
  env.ctx._sheetDataCache = {};
  const d = env.ctx.seasonFinaleData_();
  const act = rowsOf(env, 'Players').filter(p => p.active === true || p.active === 'TRUE').length;
  eq(d.pot, 100 * act, 'entry fee x active players');
  eq(d.rows[0].team, 'TEAM2'); eq(d.rows[0].payout, Math.round(d.pot * 36.5) / 100);
  const byPts = {}; d.rows.forEach(r => (byPts[r.points] = byPts[r.points] || []).push(r));
  Object.values(byPts).filter(g => g.length > 1).forEach(g => {
    ok(g.every(r => r.tied && r.place === g[0].place && r.payout === g[0].payout), 'a tie shares the place and the prize');
  });
  const paid = d.rows.reduce((s, r) => s + r.payout, 0);
  ok(Math.abs(paid - d.prizes.reduce((a, b) => a + b, 0)) < 0.05, 'exactly the three prizes are paid out: ' + paid);
  const html = env.ctx.buildSeasonFinaleHtml_(d);
  ok(/Season Champions/.test(html) && /TEAM2/.test(html) && /Bowl Bonanza/.test(html) && html.includes('$25 to get in'), html.slice(0, 400));
  eq(d.weekly.length, 1); eq(d.weekly[0].week, 1); eq(d.weekly[0].teams, ['TEAM2']); eq(d.weekly[0].share, 100);
  const t2 = d.payouts.find(p => p.team === 'TEAM2');
  eq(t2.weeks, [1]); eq(t2.total, 100 + d.rows[0].payout, 'weekly prize + season prize');
  ok(/Weekly Winners/.test(html) && /Payout Summary/.test(html) && /1st place/.test(html));
  eq(env.ctx.fmtMoney_(2044), '$2,044'); eq(env.ctx.fmtMoney_(476.5), '$476.50');
});

test('results email shout-outs: Upset of the Week (biggest hit) and Faded the crowd (covered against 80%+)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  const pl = env.ss.getSheetByName('Players'), hdr = pl._data[0];
  ['p4', 'p5', 'p6'].forEach(id => pl.appendRow(hdr.map(h => ({ id, name: id, teamName: 'TEAM' + id.slice(1), pin: '2222', active: true, joinedSeason: 2026 })[h] ?? '')));
  env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
  env.call('submitPicks', picksPayload('p1', { gameId: 'g2', pickedTeam: 'Away2' }));
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  ['p3', 'p4', 'p5'].forEach(id => env.call('submitPicks', picksPayload(id, { gameId: 'g3', pickedTeam: 'Away3' })));
  const p6 = picksPayload('p6', { gameId: 'g3', pickedTeam: 'Away3' });
  p6.picks[0].pickedTeam = 'Away1'; // the lone Away1 pick
  env.call('submitPicks', p6);
  finishWeek(env, kickoff, 2); // favorites win by 2 of a 3-point spread: every underdog covers
  env.ctx._sheetDataCache = {};
  const s = env.ctx.weekShoutouts_(1);
  eq(s.upsetOfWeek.spread, 14); eq(s.upsetOfWeek.teams, ['Dog U']); eq(s.upsetOfWeek.players, ['TEAM2']);
  const g1 = s.faded.find(f => f.team === 'Away1');
  ok(g1, 'g1: 5 of 6 took Home1, TEAM6 took Away1 and covered'); eq(g1.players, ['TEAM6']); eq(g1.pct, 83);
  eq(s.faded.length, 1, 'g2/g3 are upset games for some players (5 straight picks, all on Home) -> nobody covered with them');
  ok(/Upset of the Week:<\/strong> Dog U \+14/.test(env.ctx.buildShoutoutsHtml_(1)));
});

test('week-final job notifies each game once and does nothing when nothing is new', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  finishWeek(env, kickoff, 10);
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  const n = pushes().length;
  ok(n > 0);
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  eq(pushes().length, n, 'second run sends nothing');
});

test('perfect weeks are recorded exactly once (Fetch Results + week-final job)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  finishWeek(env, kickoff, 10); // favorites cover -> p2 perfect
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  eq(rowsOf(env, 'PerfectWeeks').filter(r => r.playerId === 'p2').length, 1);
  eq(rowsOf(env, 'UpsetHistory').find(r => r.teamName === 'TEAM2').isPerfect, true);
});

test('season archive writes exactly the standings totals to CareerHistory', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  finishWeek(env, kickoff, 10);
  env.ctx._sheetDataCache = {};
  env.ctx.updateCareerHistoryForSeason(2026);
  const ch = rowsOf(env, 'CareerHistory').filter(r => r.year === 2026);
  const st = env.call('getStandings').standings;
  eq(ch.find(r => r.playerId === 'p2').points, st.find(s => s.playerId === 'p2').points);
  eq(ch.find(r => r.playerId === 'p2').points, 10 + 14);
});

test('season is never auto-finalized during the season (Sep-Dec)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  finishWeek(env, kickoff, 10);
  env.ctx._sheetDataCache = {};
  const realDate = env.ctx.Date;
  env.ctx.autoFinalizeSeasonIfComplete(); // test runs "today" -- guard only matters Aug-Jan 19
  const month = new Date().getMonth() + 1;
  if (month >= 8 || (month === 1 && new Date().getDate() < 20)) eq(env.props['season_finalized_2026'], undefined);
});

test('repairThisSeasonHistory rebuilds weeks and flags (not deletes) bad perfect weeks', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  finishWeek(env, kickoff, 2); // favorites don't cover -> p2 NOT perfect ATS
  const pw = env.ss.getSheetByName('PerfectWeeks'); // simulate a v1 (outright-winner) row
  pw.appendRow(['p2', 'TEAM2', 1, 2026, 10]);
  env.ctx._sheetDataCache = {};
  env.ctx.repairThisSeasonHistory();
  eq(rowsOf(env, 'UpsetHistory').find(r => r.teamName === 'TEAM2').correctCount, 0);
  eq(rowsOf(env, 'PerfectWeeks').length, 1, 'suspect row is listed, never deleted');
});

test('retired checkPickReminders removes its own trigger instead of sending', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  env.ctx.ScriptApp.newTrigger('checkPickReminders').timeBased().everyMinutes(15).create();
  const before = pushes().length;
  env.ctx.checkPickReminders();
  eq(env.triggers.filter(t => t.getHandlerFunction() === 'checkPickReminders').length, 0);
  eq(pushes().length, before);
});

test('only ONE apiRegisterFcmToken / apiGetCareerHistory exists across backend files', () => {
  const dir = path.join(__dirname, '..', 'backend');
  const all = fs.readdirSync(dir).filter(f => f.endsWith('.gs')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const names = [...all.matchAll(/^function\s+([A-Za-z0-9_$]+)\s*\(/gm)].map(m => m[1]);
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  eq([...new Set(dupes)], [], 'duplicate top-level functions across files silently override each other');
});

test('runDiagnostics completes and writes a report', () => {
  const env = loadBackend(); seedLeague(env);
  const rep = env.ctx.runDiagnostics();
  ok(rep.timings.length >= 7, 'timings');
  ok(rep.timings.every(t => t.ok), JSON.stringify(rep.timings.filter(t => !t.ok)));
  ok(env.ss.getSheetByName('DiagnosticsReport')._data.length > 10, 'report written');
  eq(env.ss.getSheetByName('DiagnosticsHistory')._data.length, 2);
});

test('client-side failures are recorded in PerfLog and surfaced by diagnostics', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('getStandings'); // ensure PerfLog exists (sample or not, create it)
  if (!env.ss.getSheetByName('PerfLog')) env.ss.insertSheet('PerfLog').appendRow(['timestamp', 'action', 'ms', 'ok', 'error', 'reason', 'notes']);
  const r = env.call('logClientError', { failedAction: 'submitPicks', message: 'timed out after 25s', playerId: 'p2', at: '2026-09-26T22:58:00Z' });
  ok(r.ok);
  const rows = env.ss.getSheetByName('PerfLog')._data;
  const row = rows.find(x => x[1] === 'client:submitPicks');
  ok(row, 'client row written'); eq(row[5], 'client'); ok(/TEAM2/.test(row[6]));
  const rep = env.ctx.runDiagnostics();
  ok(rep.warnings.some(w => /phones/.test(w) && /TEAM2/.test(w)), JSON.stringify(rep.warnings));
});

test('getDiagnosticsSummary serves the latest report with NO player names', () => {
  const env = loadBackend(); seedLeague(env);
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  pl._data.slice(1).forEach(row => { row[h.indexOf('pin')] = '1234'; }); // trigger the PIN warning
  env.ctx.runDiagnostics();
  const r = env.call('getDiagnosticsSummary');
  ok(r.ok && r.summary, 'summary present');
  ok(r.summary.timings.length >= 7);
  const text = JSON.stringify(r.summary);
  ok(/default PIN 1234/.test(text), 'PIN warning kept as a count');
  ok(!/TEAM2|TEAM3|VOLZ/.test(text), 'no team names leak: ' + text.slice(0, 300));
});

test('requests with no action are answered without touching the sheet or PerfLog', () => {
  const env = loadBackend(); seedLeague(env);
  const before = (env.ss.getSheetByName('PerfLog') || { _data: [] })._data.length;
  const r = JSON.parse(env.ctx.handle({ parameter: {} })._s);
  eq(r.ok, false); ok(r._version);
  eq((env.ss.getSheetByName('PerfLog') || { _data: [] })._data.length, before);
});

// ---------------------------------------------------------------- default-PIN email
function setupPins(env) {
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  const set = (id, pin, email, active) => pl._data.forEach((row, i) => { if (i && row[h.indexOf('id')] === id) { row[h.indexOf('pin')] = pin; row[h.indexOf('email')] = email; row[h.indexOf('active')] = active; } });
  set('p1', '9876', 'admin@example.com', true);   // changed PIN
  set('p2', '1234', 'pat@example.com', true);     // qualifies (numeric-looking string)
  set('p3', 1234, 'sam@example.com', true);       // qualifies (Sheets returns a number)
  const hdr = h;
  pl.appendRow(hdr.map(k => ({ id: 'p4', name: 'Old Timer', teamName: 'GONE', pin: '1234', active: false, email: 'gone@example.com' })[k] ?? '')); // inactive
  pl.appendRow(hdr.map(k => ({ id: 'p5', name: 'No Mail', teamName: 'NOMAIL', pin: '1234', active: true, email: '' })[k] ?? ''));           // no email
  env.ctx._sheetDataCache = {};
}

test('PIN email goes only to active players still on 1234 with an email, once per week', () => {
  const env = loadBackend(); seedLeague(env); setupPins(env);
  sentMails.length = 0; mailQuota = 100; mockWeekday = 2; // Tuesday
  const r = env.ctx.sendDefaultPinEmails();
  eq(r.sent, 2);
  eq(sentMails.map(m => m.to).sort(), ['pat@example.com', 'sam@example.com']);
  ok(/TEAM2/.test(sentMails.find(m => m.to === 'pat@example.com').htmlBody), 'personalized with their team name');
  ok(/choose your own PIN/i.test(sentMails[0].htmlBody) && /Save my PIN/.test(sentMails[0].htmlBody), 'has the how-to steps');
  eq(env.ctx.sendDefaultPinEmails().sent, 0, 'not re-sent within 6 days');
  mockWeekday = null;
});

test('PIN email refuses weekend/Monday sends and protects the daily quota', () => {
  const env = loadBackend(); seedLeague(env); setupPins(env);
  sentMails.length = 0;
  mockWeekday = 6; mailQuota = 100;  // Saturday -- pick-reminder day
  eq(env.ctx.sendDefaultPinEmails().skipped, 'day');
  mockWeekday = 3; mailQuota = 41;   // Wednesday but only 41 left: 2 + 40 reserve > 41
  eq(env.ctx.sendDefaultPinEmails().skipped, 'quota');
  eq(sentMails.length, 0);
  mockWeekday = null; mailQuota = 100;
});

test('changePin rejects 1234 and non-digit PINs', () => {
  const env = loadBackend(); seedLeague(env); setupPins(env);
  eq(env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: '1234' }).ok, false);
  eq(env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: 'abcd' }).ok, false);
  eq(env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: '1234567' }).ok, false);
  ok(/start with 0/.test(env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: '0123' }).error), 'leading 0 rejected');
  ok(/start with 0/.test(env.call('registerPlayer', { name: 'New Guy', teamName: 'NEWGUY', pin: '0456', email: 'n@example.com' }).error), 'leading 0 rejected at sign-up');
  eq(env.call('adminUpdatePlayer', { adminId: 'p1', id: 'p3', pin: '0999' }).ok, false);
  ok(env.call('adminUpdatePlayer', { adminId: 'p1', id: 'p3', active: true }).ok, 'admin edits without a PIN still work');
  ok(env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: '8642' }).ok);
});

// ---------------------------------------------------------------- AI results-email checker
// Modeled on the real Week 4 2026 recap (player names replaced): 3 false alarms
// the old checker raised, 4 real errors it missed.
function week4RecapFixture() {
  const game = (awayTeam, a, homeTeam, h, favorite, spread) => {
    const dog = favorite === homeTeam ? awayTeam : homeTeam;
    const favMargin = favorite === homeTeam ? h - a : a - h;
    return { awayTeam, homeTeam, awayScore: a, homeScore: h, favorite, dog, spread, winner: a > h ? awayTeam : homeTeam, coveringTeam: favMargin > spread ? favorite : dog };
  };
  const perf = (team, correct, upsetHit, weekPts) => ({ team, correct, total: 10, upsetHit, upsetMiss: null, weekPts, perfect: false });
  const performances = [
    perf('ALPHA', 8, 'Minnesota Golden Gophers +10', 18), perf('BRAVO', 7, 'Minnesota Golden Gophers +10', 17),
    perf('CHARLIE', 4, 'Wake Forest Demon Deacons +12.5', 16.5), perf('DELTA', 6, 'Wisconsin Badgers +9.5', 15.5),
    perf('ECHO', 8, 'Cincinnati Bearcats +6.5', 14.5), perf('FOXTROT', 7, 'UAB Blazers +7', 14),
    perf('GOLF', 7, 'Cincinnati Bearcats +6.5', 13.5), perf('HOTEL', 3, 'Minnesota Golden Gophers +10', 13),
    perf('INDIA', 8, 'Iowa Hawkeyes +5.5', 13.5), perf('JULIETT', 7, 'Iowa Hawkeyes +5.5', 12.5),
    perf('KILO', 6, 'Cincinnati Bearcats +6.5', 12.5), perf('LIMA', 6, 'Iowa Hawkeyes +5.5', 11.5)
  ];
  return {
    performances, upsetHitters: performances.filter(p => p.upsetHit), perfectWeeks: [], weekWinners: [performances[0]],
    gameResults: [
      game('Texas Longhorns', 20, 'Tennessee Volunteers', 17, 'Texas Longhorns', 5.5),
      game('Iowa Hawkeyes', 20, 'Michigan Wolverines', 19, 'Michigan Wolverines', 5.5),
      game('South Carolina Gamecocks', 18, 'Alabama Crimson Tide', 49, 'Alabama Crimson Tide', 12.5),
      game('Oklahoma Sooners', 13, 'Georgia Bulldogs', 41, 'Georgia Bulldogs', 14),
      game('Texas A&M Aggies', 6, 'LSU Tigers', 35, 'LSU Tigers', 8.5)
    ]
  };
}
const P = t => '<p style="margin-bottom:16px;">' + t + '</p>';
const WEEK4_GOOD = [
  P('Michigan didn\'t just lose the game — they failed to cover by a mile. Tennessee held <strong>Texas</strong> to a 3-point win, meaning the <strong>Volunteers</strong> covered too.'),
  P('<strong>ALPHA</strong> leads at 18 pts. <strong>BRAVO</strong> (17 pts, 7/10) also hit the Minnesota ticket. Close behind: <strong>CHARLIE</strong> at 16.5 pts, <strong>DELTA</strong> cashes at 15.5 pts, and <strong>ECHO</strong> lands at 14.5 pts.'),
  '<ul style="list-style:none;"><li>&rarr; ALPHA — 18 pts</li><li>&rarr; CHARLIE — 16.5 pts</li></ul>',
  P('The <strong>Minnesota Golden Gophers</strong> +10 rewarded ALPHA, BRAVO, and HOTEL. The <strong>Cincinnati Bearcats</strong> +6.5 paid out ECHO, GOLF, and KILO. The Iowa Hawkeyes +5.5 made INDIA, JULIETT, and LIMA look smart. FOXTROT rode UAB alone.'),
  P('Alabama did the same to South Carolina, 49–18, a 31-point margin. Georgia covered the 14 with ease.')
].join('');

test('recap checker: no false alarms on a correct recap (points, "failed to cover", underdog covering)', () => {
  const env = loadBackend();
  eq(env.ctx.validateRecapAccuracy_(WEEK4_GOOD, week4RecapFixture()), []);
});

test('recap checker: catches the real Week 4 mistakes (wrong group, margin, "most popular", wrong cover, cut-off)', () => {
  const env = loadBackend();
  const bad = WEEK4_GOOD
    .replace('The <strong>Minnesota Golden Gophers</strong> +10 rewarded', 'The <strong>Minnesota Golden Gophers</strong> +10 was the most popular ticket, rewarding')
    .replace('paid out ECHO, GOLF, and KILO', 'paid out ECHO, FOXTROT, GOLF, and KILO')
    .replace('a 31-point margin', 'a 36-point margin')
    .replace('Georgia covered the 14 with ease.', 'Georgia covered the 14 with ease. Texas covered the 5.5.')
    + '<hr style="border:none;border-top:1px solid #ebe5d8;margin:';
  const errs = env.ctx.validateRecapAccuracy_(bad, week4RecapFixture());
  const has = re => ok(errs.some(e => re.test(e)), 'expected ' + re + ' in:\n  ' + errs.join('\n  '));
  has(/FOXTROT is grouped with the Cincinnati Bearcats.*UAB Blazers/);
  has(/most popular.*tied at 3/);
  has(/margin as 36.*31-point/);
  has(/says Texas Longhorns covered, but Tennessee Volunteers/);
  has(/cut off/);
  ok(!errs.some(e => /credited with/.test(e)), 'no false point-total alarms: ' + errs.join(' | '));
  ok(!errs.some(e => /Michigan Wolverines covered/.test(e)), 'no false Michigan alarm');
});

test('REGRESSION (wk5 recap): crowning the 2nd-best score as week winner is caught; the real winner is stated to the AI', () => {
  const env = loadBackend();
  const fx = week4RecapFixture();
  const LABEL = '<div style="font-size:11px;">WINNERS</div>';
  // Week 5's mistake: BRAVO (17) "wins the week" while ALPHA (18) out-pointed them
  const bad = P('Chaos everywhere.') + LABEL +
    '<div style="border-left:4px solid #F2B632;"><p style="margin:0;"><strong>BRAVO</strong> wins the week at 17 pts — 7/10 straight.</p></div>' +
    '<ul style="list-style:none;"><li>&rarr; <strong>ALPHA</strong> — 18 pts, UPSET HIT on Minnesota.</li></ul>';
  const errs = env.ctx.validateRecapAccuracy_(bad, fx);
  ok(errs.some(e => /BRAVO won the week, but the week winner is ALPHA with 18 pts/.test(e)), errs.join(' | '));
  ok(errs.some(e => /Winners section opens with BRAVO/.test(e)), errs.join(' | '));
  // correct versions raise nothing new
  const good = P('Chaos everywhere.') + LABEL + P('<strong>ALPHA</strong> wins the week at 18 pts. <strong>BRAVO</strong> fell 1 short of winning the week at 17 pts.');
  eq(env.ctx.validateRecapAccuracy_(good, fx).filter(e => /week|Winners/.test(e)), []);
  ok(env.ctx.validateRecapAccuracy_(P('Nothing here.'), fx).some(e => /ALPHA won the week with 18 pts but is not mentioned/.test(e)), 'winner must be named');
  // ties: both named winners are fine, a third isn't
  const tie = Object.assign({}, fx, { weekWinners: [fx.performances[0], Object.assign({}, fx.performances[1], { weekPts: 18 })] });
  eq(env.ctx.validateRecapAccuracy_(P('ALPHA and BRAVO split the week.') + LABEL + P('BRAVO takes the week too.'), tie).filter(e => /week/.test(e)), []);
  // buildWeekRecap_ + the prompt: highest points wins, and the AI is told so
  env.ctx.sheetToObjects = name => ({
    Season: [{ key: 'year', value: 2026 }],
    Games: [{ week: 5, gameId: 'a', awayTeam: 'Dog', homeTeam: 'Fav', favorite: 'Fav', spread: 10, isFinal: true, finalAwayScore: 30, finalHomeScore: 20, source: 'espn' },
            { week: 5, gameId: 'b', awayTeam: 'Pup', homeTeam: 'Big', favorite: 'Big', spread: 5.5, isFinal: true, finalAwayScore: 31, finalHomeScore: 28, source: 'espn' }],
    Picks: [{ week: 5, playerId: 'x', gameId: 'a', pickedTeam: 'Dog', isUpset: true }, { week: 5, playerId: 'x', gameId: 'b', pickedTeam: 'Pup', isUpset: false },
            { week: 5, playerId: 'y', gameId: 'b', pickedTeam: 'Pup', isUpset: true }, { week: 5, playerId: 'y', gameId: 'a', pickedTeam: 'Dog', isUpset: false }],
    Players: [{ id: 'x', teamName: 'TEN DOG', active: true }, { id: 'y', teamName: 'FIVE DOG', active: true }]
  })[name] || [];
  const recap = env.ctx.buildWeekRecap_(5);
  eq(recap.weekWinners.map(p => p.team), ['TEN DOG']); eq(recap.weekWinners[0].weekPts, 11);
  ok(/Week 5 winner:<\/strong> <strong>TEN DOG<\/strong> — 11 pts/.test(env.ctx.buildOfficialBoxScoreHtml_(recap)), 'box score names the winner');
  let sent = '';
  env.props.ANTHROPIC_API_KEY = 'k';
  env.ctx.requireAdmin = () => {};
  env.ctx.UrlFetchApp.fetch = (u, o) => { sent = JSON.parse(o.payload).messages[0].content; return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ content: [{ type: 'text', text: P('TEN DOG wins the week at 11 pts.') }], stop_reason: 'end_turn' }) }; };
  const d = env.ctx.apiAdminGenerateResultsEmail({ week: 5 });
  ok(/WEEK WINNER .*: TEN DOG with 11 pts/.test(sent), sent.slice(0, 300));
  ok(d.ok, JSON.stringify(d));
});

test('REGRESSION (wk5): ESPN odds using a shorter team code still find the favorite ("AF -3.5" vs abbr AFA)', () => {
  const env = loadBackend();
  const ev = { id: '401862791', date: '2026-10-03T16:00Z', competitions: [{ odds: [{ details: 'AF -3.5' }], competitors: [
    { homeAway: 'home', team: { displayName: 'Air Force Falcons', abbreviation: 'AFA' } },
    { homeAway: 'away', team: { displayName: 'Navy Midshipmen', abbreviation: 'NAVY' } }] }] };
  const c = ev.competitions[0];
  const line = env.ctx.extractEspnLine(ev, c, c.competitors[0], c.competitors[1]);
  eq(line.favorite, 'Air Force Falcons'); eq(line.spread, 3.5);
  // unchanged behavior for the normal case
  const ev2 = { id: '2', competitions: [{ odds: [{ details: 'ALA -12.5' }], competitors: [
    { homeAway: 'home', team: { displayName: 'Alabama Crimson Tide', abbreviation: 'ALA' } },
    { homeAway: 'away', team: { displayName: 'South Carolina Gamecocks', abbreviation: 'SC' } }] }] };
  const c2 = ev2.competitions[0];
  eq(env.ctx.extractEspnLine(ev2, c2, c2.competitors[0], c2.competitors[1]).favorite, 'Alabama Crimson Tide');
});

test('compact picks: server packing + the app\'s own unpackPicks() round-trip exactly, and much smaller', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  env.call('submitPicks', picksPayload('p3', { gameId: 'g1', pickedTeam: 'Away1' }));
  const full = env.call('getState');
  const packed = env.call('getState', { compact: 1 });
  ok(Array.isArray(full.picks) && !full.picksCompact, 'old app versions still get plain picks');
  ok(packed.picksCompact && !packed.picks, 'new app versions get packed picks');
  // run the REAL unpackPicks from index.html
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('function unpackPicks('), html.indexOf('function seasonArrToObj('));
  const ctx = {}; vm.createContext(ctx); vm.runInContext(src, ctx);
  const round = ctx.unpackPicks(JSON.parse(JSON.stringify(packed)));
  eq(JSON.parse(JSON.stringify(round)), JSON.parse(JSON.stringify(full.picks)), 'identical after unpacking');
  eq(ctx.unpackPicks({ picks: [{ week: 1 }] }), [{ week: 1 }], 'an older cached copy with plain picks still loads');
  ok(JSON.stringify(packed.picksCompact).length < JSON.stringify(full.picks).length / 2, 'at least 2x smaller even on tiny data');
});

// ---------------------------------------------------------------- Post Week line check
function seedUnpostedWeek2(env, flipFavoriteOn) {
  const kickoff = new Date(Date.now() + 2 * DAY).toISOString();
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  espnEvents = [];
  for (let i = 1; i <= 3; i++) {
    const fav = (flipFavoriteOn === i) ? 'W2Away' + i : 'W2Home' + i; // board favorite
    gs.appendRow(h.map(k => ({ week: 2, gameId: 'w2g' + i, espnEventId: 'W2E' + i, awayTeam: 'W2Away' + i, homeTeam: 'W2Home' + i, favorite: fav, spread: 3, source: 'espn', kickoff, locked: false, isFinal: false })[k] ?? ''));
    // ESPN: home team favored by 3 (odds code = home abbreviation)
    espnEvents.push(mkEvent('W2E' + i, 'W2Away' + i, 'W2Home' + i, { date: kickoff, odds: 'W2H -3' }));
  }
  env.props.lastAutoScoreFetch = String(Date.now());
  env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
}
const w2Locked = env => rowsOf(env, 'Games').filter(g => g.week === 2 && g.locked === true).length;

test('Post Week: a favorite that differs from ESPN\'s opening line needs confirmation', () => {
  const env = loadBackend(); seedLeague(env); seedUnpostedWeek2(env, 2);
  let r = env.call('adminPostWeek', { adminId: 'p1', week: 2, checkLines: true });
  ok(r.ok && r.needsConfirm && r.posted === false, JSON.stringify(r));
  eq(r.mismatches.length, 1); eq(r.mismatches[0].kind, 'favorite');
  ok(/W2Away2 by 3/.test(r.mismatches[0].board) && /W2Home2 by 3/.test(r.mismatches[0].espn), JSON.stringify(r.mismatches[0]));
  eq(w2Locked(env), 0, 'nothing posted yet');
  r = env.call('adminPostWeek', { adminId: 'p1', week: 2, checkLines: true, confirmLineMismatches: true });
  ok(r.ok && !r.needsConfirm); eq(w2Locked(env), 3, 'posted after confirming');
});

test('Post Week: matching lines post straight away; older apps (no checkLines) post as before', () => {
  let env = loadBackend(); seedLeague(env); seedUnpostedWeek2(env, null);
  let r = env.call('adminPostWeek', { adminId: 'p1', week: 2, checkLines: true });
  ok(r.ok && !r.needsConfirm, JSON.stringify(r)); eq(w2Locked(env), 3);
  env = loadBackend(); seedLeague(env); seedUnpostedWeek2(env, 1);
  r = env.call('adminPostWeek', { adminId: 'p1', week: 2 });
  ok(r.ok && !r.needsConfirm); eq(w2Locked(env), 3, 'old app behavior unchanged');
});

test('Post Week refusal names EVERY incomplete game and what it lacks', () => {
  const env = loadBackend(); seedLeague(env); seedUnpostedWeek2(env, null);
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach(row => {
    if (row[h.indexOf('gameId')] === 'w2g1') row[h.indexOf('kickoff')] = '';
    if (row[h.indexOf('gameId')] === 'w2g3') { row[h.indexOf('spread')] = ''; row[h.indexOf('favorite')] = ''; }
  });
  env.ctx._sheetDataCache = {};
  const r = env.call('adminPostWeek', { adminId: 'p1', week: 2, checkLines: true });
  ok(!r.ok, 'refused');
  eq(r.incomplete.map(x => x.gameId), ['w2g1', 'w2g3']);
  eq(r.incomplete[1].missing, ['favorite', 'spread']);
  ok(/W2Away1 @ W2Home1 \(no kickoff\)/.test(r.error) && /W2Away3 @ W2Home3 \(no favorite, no spread\)/.test(r.error), r.error);
  eq(w2Locked(env), 0, 'nothing posted');
});

// ---------------------------------------------------------------- ledger batch (Week N prizes)
test('ledger batch: records all rows in one write; a repeat (double tap / lost reply) never pays twice', () => {
  const env = loadBackend(); seedLeague(env);
  const entries = [
    { playerId: 'p2', type: 'weekly_prize', amount: 50, note: 'Week 1' },
    { playerId: 'p3', type: 'weekly_prize', amount: 50, note: 'Week 1' },
    { playerId: 'p1', type: 'weekly_prize', amount: 33.33, note: 'Week 1' }
  ];
  let r = env.call('adminLedgerBatch', { adminId: 'p1', entries });
  ok(r.ok, JSON.stringify(r)); eq(r.recorded, 3); eq(r.skipped, 0);
  r = env.call('adminLedgerBatch', { adminId: 'p1', entries });
  eq([r.recorded, r.skipped], [0, 3], 'second tap records nothing');
  r = env.call('adminLedgerBatch', { adminId: 'p1', entries: [{ playerId: 'p2', type: 'weekly_prize', amount: 50, note: 'Week 2' }] });
  eq(r.recorded, 1, 'a different week is a new payout');
  const rows = rowsOf(env, 'Ledger');
  eq(rows.length, 4); eq(rows.filter(x => x.note === 'Week 1').length, 3);
  eq(env.call('getState', { compact: 1 }).ledger.length, 4, 'visible on the next app load');
  ok(!env.call('adminLedgerBatch', { adminId: 'p1', entries: [{ playerId: 'p2', type: 'weekly_prize', amount: 0, note: 'Week 3' }] }).ok, 'zero amount rejected');
  ok(!env.call('adminLedgerBatch', { adminId: 'p1', entries: [{ playerId: 'p2', type: 'bogus', amount: 5, note: 'Week 3' }] }).ok, 'unknown type rejected');
  ok(!env.call('adminLedgerBatch', { adminId: 'p1', entries: [{ playerId: 'p2', type: 'perfect_bonus', amount: 100, note: 'Week 3' }] }).ok, 'the retired perfect-week bonus is not paid');
  ok(!env.call('adminLedgerBatch', { adminId: 'p2', entries }).ok, 'non-admin rejected');
});

// ---------------------------------------------------------------- AI recap draft + check log
function stubRecap(env, texts) {
  const fx = week4RecapFixture();
  Object.assign(fx, { week: 4, year: 2026, gameLines: fx.gameResults.map(g => g.awayTeam + ' @ ' + g.homeTeam) });
  env.ctx.buildWeekRecap_ = () => fx;
  env.ctx.buildOfficialBoxScoreHtml_ = () => '<div>BOX</div>';
  env.props.ANTHROPIC_API_KEY = 'test-key';
  let n = 0;
  env.ctx.UrlFetchApp.fetch = () => {
    const text = texts[Math.min(n++, texts.length - 1)];
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }) };
  };
  return () => n;
}
const recapRows = env => { const s = env.ss.getSheetByName('PerfLog'); return s ? s._data.filter(r => r[1] === 'recapCheck') : []; };

test('recap: the draft is saved server-side and can be loaded again (lost reply / closed tab)', () => {
  const env = loadBackend(); seedLeague(env);
  const calls = stubRecap(env, [WEEK4_GOOD]);
  eq(env.call('adminGetResultsDraft', { adminId: 'p1', week: 4 }).draft, null, 'nothing saved yet');
  const d = env.call('adminGenerateResultsEmail', { adminId: 'p1', week: 4 });
  ok(d.ok && d.verified, JSON.stringify(d.validationIssues)); eq(d.attempts, 1); eq(calls(), 1, 'one AI call when the check passes');
  const saved = env.call('adminGetResultsDraft', { adminId: 'p1', week: 4 }).draft;
  eq(saved.bodyHtml, d.bodyHtml); eq(saved.verified, true); ok(saved.html && saved.generatedAt);
  ok(/BOX/.test(saved.bodyHtml), 'box score kept');
  eq(env.call('adminGetResultsDraft', { adminId: 'p1', week: 5 }).draft, null, 'per week');
  ok(!env.call('adminGetResultsDraft', { adminId: 'p2', week: 4 }).ok, 'admins only');
  const rows = recapRows(env); eq(rows.length, 1); eq(rows[0][3], true); eq(rows[0][4], '', 'no issues logged on a clean first pass');
});

test('recap: every attempt\'s accuracy issues are logged to PerfLog (recapCheck) so the repeat failure can be fixed', () => {
  const env = loadBackend(); seedLeague(env);
  const bad = WEEK4_GOOD.replace('a 31-point margin', 'a 36-point margin');
  const calls = stubRecap(env, [bad]);
  const d = env.call('adminGenerateResultsEmail', { adminId: 'p1', week: 4 });
  ok(d.ok && !d.verified); eq(d.attempts, 3); eq(calls(), 3);
  const rows = recapRows(env); eq(rows.length, 1);
  eq(rows[0][3], false); ok(/36/.test(rows[0][4]), 'first attempt issue in the error column: ' + rows[0][4]);
  eq(JSON.parse(rows[0][6]).attempts.length, 3);
  ok(env.call('adminGetResultsDraft', { adminId: 'p1', week: 4 }).draft.validationIssues.length > 0, 'unverified draft is still saved');
});

test('recap sent: a real send tagged with the week is remembered for the admin to-do strip; tests are not', () => {
  const env = loadBackend(); seedLeague(env);
  const players = env.ss.getSheetByName('Players'); const h = players._data[0];
  players._data.forEach((row, i) => { if (i > 0) row[h.indexOf('email')] = 'x' + i + '@example.com'; });
  env.ctx._sheetDataCache = {};
  const season = () => { const s = {}; env.call('getState').season.forEach(r => s[r.key] = r.value); return s; };
  const mail = { adminId: 'p1', subject: 'S', title: 'T', subtitle: '', bodyHtml: '<p>b</p>' };
  ok(env.call('adminSendCustomEmail', Object.assign({ testOnly: true, recapWeek: 3 }, mail)).ok);
  ok(!season().recapSentWeeks, 'a test send is not a recap send');
  env.call('adminSendCustomEmail', Object.assign({ recapWeek: 3 }, mail));
  env.call('adminSendCustomEmail', Object.assign({ recapWeek: 1 }, mail));
  env.call('adminSendCustomEmail', Object.assign({ recapWeek: 3 }, mail));
  eq(season().recapSentWeeks, 'y' + season().year + ':1,3', 'visible in the next getState (cache busted), deduped and sorted');
});

// ---------------------------------------------------------------- picks cache
test('picks cache: repeat app loads skip the sheet; submissions and ledger entries show up immediately', () => {
  const env = loadBackend(); seedLeague(env);
  const unpack = d => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const ctx = {}; vm.createContext(ctx);
    vm.runInContext(html.slice(html.indexOf('function unpackPicks('), html.indexOf('function seasonArrToObj(')), ctx);
    return ctx.unpackPicks(d);
  };
  eq(unpack(env.call('getState', { compact: 1 })).length, 0);
  ok(env.cache.get('picksBundle_v2_n'), 'picks bundle cached');
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  eq(unpack(env.call('getState', { compact: 1 })).filter(p => p.playerId === 'p2').length, 11, 'new picks visible on the next load');
  env.call('adminLedgerEntry', { adminId: 'p1', playerId: 'p2', type: 'payout', amount: 100 });
  eq(env.call('getState', { compact: 1 }).ledger.length, 1, 'ledger entry visible on the next load');
  // a direct (non-app) write through the helpers busts it too
  env.ctx.appendObjects_('Picks', [{ week: 1, playerId: 'p3', gameId: 'g2', pickedTeam: 'Home2', isUpset: false, isAutoDefault: true }]);
  eq(unpack(env.call('getState', { compact: 1 })).filter(p => p.playerId === 'p3').length, 1);
});

test('GET requests are recorded (action + parameter names only) in the diagnostics summary', () => {
  const env = loadBackend(); seedLeague(env);
  env.ctx.handle({ parameter: {} });
  env.ctx.handle({ parameter: { action: 'getState', playerId: 'p_secret123' } });
  const r = env.call('getDiagnosticsSummary');
  eq(r.getRequests.length, 2);
  eq(r.getRequests[1].action, 'getState'); eq(r.getRequests[1].params, 'playerId');
  ok(!JSON.stringify(r.getRequests).includes('p_secret123'), 'parameter values never recorded');
});

// ---------------------------------------------------------------- owner's digest email
function digestFixture() {
  return {
    generatedAt: '2026-10-22T08:50:32Z', codeVersion: 'vX',
    warnings: [
      '20 active player(s) still use the default PIN 1234 (anyone can log in as them): ALPHA, BRAVO',
      '3 failure(s) reported from players\' phones in the last 24h: ALPHA client:getState "timed out after 25s"',
      'adminGenerateResultsEmail: at least one request took 35s in the last 7 days (the app gives up at 25s).'
    ],
    timings: [{ name: 'getState (cache warm)', ms: 158, ok: true }],
    frontDoor: { reads: 205, writes: 10, failed: 0, writesFailed: 0, stale: 0 },
    phoneTrouble: { failures: 3, byTeam: { ALPHA: 3 } },
    weekStatus: { week: 8, boardGames: 10, posted: true, frozenLines: 56, picksIn: 41, activePlayers: 56, final: 0, started: 0 }
  };
}

test('owner digest: plain-language verdict, action items with a to-do, technical notes only counted', () => {
  const env = loadBackend();
  const r = digestFixture();
  const c = env.ctx.classifyDiagnostics_(r);
  eq(c.attention.map(a => a.key), ['pin']);
  eq(c.technical.length, 1, 'the 35s admin request is a technical note, not an owner action');
  const d = env.ctx.buildOwnerDigest_(r, c.attention, c.technical, {});
  eq(d.subject, 'Upset Special: 1 thing needs you');
  ok(/Nudge them/.test(d.html), 'tells the owner what to do');
  ok(/Only ALPHA&#39;s phone had trouble|Only ALPHA's phone had trouble/.test(d.html) && /their connection/.test(d.html), 'one player\'s timeouts explained');
  ok(/41 of 56 players have submitted picks/.test(d.html) && /56 opening lines frozen/.test(d.html), 'week status in plain words');
  ok(!/p95|keepWarm|front door/i.test(d.html.replace(/front-door/g, '')), 'no raw technical tables');
});

test('owner digest: an unchanged item is not re-emailed the next day (except Mondays)', () => {
  const env = loadBackend(); seedLeague(env);
  sentMails.length = 0; mockWeekday = 3; // Wednesday
  env.ctx.emailDiagnostics_(digestFixture());
  eq(sentMails.length, 1, 'first time: emailed');
  env.ctx.emailDiagnostics_(digestFixture());
  eq(sentMails.length, 1, 'same items next day: not emailed');
  const changed = digestFixture(); changed.warnings[0] = changed.warnings[0].replace('20 active', '19 active').replace(', BRAVO', '');
  env.ctx.emailDiagnostics_(changed);
  eq(sentMails.length, 2, 'the list changed: emailed again');
  mockWeekday = 1; // Monday
  env.ctx.emailDiagnostics_(changed);
  eq(sentMails.length, 3, 'Monday: weekly summary even with nothing new');
  ok(/still|no change/i.test(sentMails[2].htmlBody), 'unchanged items marked as no change');
  mockWeekday = null;
});

test('forced PIN change: login and pinStatus tell the app a player is still on 1234', () => {
  const env = loadBackend(); seedLeague(env); setupPins(env);
  const r = env.call('login', { name: 'TEAM2', pin: '1234' });
  ok(r.ok); eq(r.mustChangePin, true);
  eq(env.call('login', { name: 'VOLZ', pin: '9876' }).mustChangePin, false);
  eq(env.call('pinStatus', { playerId: 'p2' }).mustChangePin, true);
  eq(env.call('pinStatus', { playerId: 'p1' }).mustChangePin, false);
  ok(env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: '7531' }).ok);
  eq(env.call('pinStatus', { playerId: 'p2' }).mustChangePin, false, 'cleared once changed');
});

test('PIN follow-ups: every other day (Tue/Thu), and the trigger removes itself when nobody is left', () => {
  const env = loadBackend(); seedLeague(env); setupPins(env);
  sentMails.length = 0; mailQuota = 100;
  env.ctx.installPinReminderTrigger();
  eq(env.triggers.filter(t => t.getHandlerFunction() === 'sendDefaultPinEmails').length, 1);
  mockWeekday = 4; eq(env.ctx.sendDefaultPinEmails().sent, 2, 'Thursday: sent');
  mockWeekday = 2; eq(env.ctx.sendDefaultPinEmails().sent, 0, 'within 40 hours: skipped');
  ok(/choose your own PIN/i.test(sentMails[0].htmlBody), 'email says the app will ask for a new PIN');
  env.call('changePin', { playerId: 'p2', currentPin: '1234', newPin: '7531' });
  env.call('changePin', { playerId: 'p3', currentPin: '1234', newPin: '8642' });
  env.ctx._sheetDataCache = {};
  eq(env.ctx.sendDefaultPinEmails().done, true);
  eq(env.triggers.filter(t => t.getHandlerFunction() === 'sendDefaultPinEmails').length, 0, 'trigger removed');
  mockWeekday = null;
});

test('requests no longer write a DebugLog row each', () => {
  const env = loadBackend(); seedLeague(env);
  for (let i = 0; i < 5; i++) env.call('getStandings');
  eq(env.ss.getSheetByName('DebugLog'), null);
});

// ---------------------------------------------------------------- keepWarm / caches (2026-09-27)
function countBuilds(env) {
  const orig = env.ctx.buildSharedState_;
  const c = { n: 0 };
  env.ctx.buildSharedState_ = function() { c.n++; return orig(); };
  return c;
}

test('keepWarm without the onSheetChange trigger still rebuilds every run (old behavior)', () => {
  const env = loadBackend(); seedLeague(env);
  const b = countBuilds(env);
  env.ctx.keepWarm(); env.ctx.keepWarm();
  eq(b.n, 2);
});

test('keepWarm skips the rebuild when watched and nothing changed; rebuilds after writes, manual edits, or the hourly check', () => {
  const env = loadBackend(); seedLeague(env);
  env.ctx.installSheetChangeTrigger();
  ok(env.triggers.some(t => t.getHandlerFunction() === 'onSheetChange'), 'trigger installed');
  const b = countBuilds(env);
  env.ctx.keepWarm(); eq(b.n, 1, 'cold cache -> build');
  env.ctx.keepWarm(); env.ctx.keepWarm(); eq(b.n, 1, 'fresh cache -> no rebuild');
  // app write -> handle() busts the cache
  ok(env.call('adminOverrideLine', { adminId: 'p1', gameId: 'g1', favorite: 'Away1', spread: 7 }).ok);
  env.ctx.keepWarm(); eq(b.n, 2, 'rebuilt after a write');
  eq(env.call('getState').games.find(g => g.gameId === 'g1').favorite, 'Away1');
  // manual edit in the sheet UI -> onSheetChange
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i && row[h.indexOf('gameId')] === 'g2') row[h.indexOf('spread')] = 11; });
  env.ctx.onSheetChange({ changeType: 'EDIT' });
  eq(env.call('getState').games.find(g => g.gameId === 'g2').spread, 11, 'manual edit visible immediately');
  const n = b.n;
  env.ctx.keepWarm(); eq(b.n, n, 'getState already rebuilt it');
  // safety net: an old build is always re-read (hourly; 15 min is no longer enough)
  env.cache.put('appState_v3_builtAt', String(Date.now() - 16 * 60000));
  env.ctx.keepWarm(); eq(b.n, n, 'not after 15 min');
  env.cache.put('appState_v3_builtAt', String(Date.now() - 61 * 60000));
  env.ctx.keepWarm(); eq(b.n, n + 1, 're-read after an hour');
});

test('keepWarm during live games fetches scores and re-caches them', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env, { kickoffOffset: -3600000 });
  env.ctx.installSheetChangeTrigger();
  env.ctx.keepWarm();
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, homeScore: 7, awayScore: 3 }));
  env.props.lastAutoScoreFetch = '0';
  env.ctx.keepWarm();
  const cached = JSON.parse(env.ctx.cacheGetChunked_(env.cache, 'appState_v3'));
  eq(String(cached.games.find(g => g.gameId === 'g1').finalHomeScore), '7', 'fresh scores in the cache');
});

test('diagnostics keeps the sheetChangeTrigger flag in sync with the real trigger list', () => {
  const env = loadBackend(); seedLeague(env);
  env.ctx.installSheetChangeTrigger();
  eq(env.props.sheetChangeTrigger, '1');
  env.ctx.ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'onSheetChange').forEach(t => env.ctx.ScriptApp.deleteTrigger(t));
  env.ctx.runDiagnostics();
  eq(env.props.sheetChangeTrigger, '', 'flag cleared when the trigger is gone');
  const b = countBuilds(env);
  env.ctx.keepWarm(); env.ctx.keepWarm();
  eq(b.n, 2, 'falls back to rebuilding every run');
});

test('the Monday snapshot / missing-lines jobs bust the cached snapshotCount', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  eq(env.call('getState').snapshotCount, 1);
  espnEvents.push(mkEvent('E300', 'Late A', 'Late B', { date: kickoff, odds: 'LAT -4' }));
  env.ctx._sheetDataCache = {};
  env.ctx.autoBackfillMissingLines();
  eq(env.call('getState').snapshotCount, 2);
});

test('career history cache: served from cache, and adminFixCareerMapping updates rows + busts it', () => {
  const env = loadBackend(); seedLeague(env);
  const ch = env.ss.getSheetByName('CareerHistory');
  ch._data.length = 0;
  ch.appendRow(['playerId', 'name', 'teamName', 'year', 'points', 'matched']);
  ch.appendRow(['legacy', '', 'Old Team2', 2019, 50, 'NO']);
  ch.appendRow(['legacy', '', 'Old Team2', 2020, 60, 'NO']);
  ch.appendRow(['legacy', '', 'Someone Else', 2020, 70, 'NO']);
  ch.appendRow(['legacy', '', 'OLD TEAM2', 2021, 80, 'NO']);
  env.ctx._sheetDataCache = {};
  env.ctx.clearCareerCache(); // seeding's getState cached the empty sheet
  eq(env.ctx.getCareerHistoryCached().length, 4);
  ch.appendRow(['legacy', '', 'Sneaky', 2022, 1, 'NO']); // script-side write with no invalidation
  env.ctx._sheetDataCache = {};
  eq(env.ctx.getCareerHistoryCached().length, 4, 'second read comes from cache');
  const r = env.call('adminFixCareerMapping', { adminId: 'p1', teamName: 'old team2', playerId: 'p2' });
  ok(r.ok, r.error); eq(r.updated, 3);
  env.ctx._sheetDataCache = {};
  const rows = env.ctx.getCareerHistoryCached();
  eq(rows.length, 5, 'cache was busted');
  eq(rows.filter(x => x.playerId === 'p2').map(x => x.year), [2019, 2020, 2021]);
  eq(rows.find(x => x.teamName === 'Someone Else').matched, 'NO', 'other rows untouched');
  eq(env.call('getState').players.find(p => p.id === 'p2').memberSince, 2019, 'memberSince refreshed too');
});

test('getState payload: no _row anywhere; submittedAt dropped only for weeks before last week', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  const pk = env.ss.getSheetByName('Picks'); const h = pk._data[0];
  const old = h.map(c => ({ week: 1, playerId: 'p3', gameId: 'gOld', pickedTeam: 'X', isUpset: false, isAutoDefault: false, submittedAt: '2026-09-01T00:00:00Z' })[c] ?? '');
  pk.appendRow(old);
  env.ctx._sheetDataCache = {};
  env.ctx.setSeasonConfig('currentWeek', 3); env.ctx.invalidateStateCache();
  pk._data.forEach((row, i) => { if (i && row[h.indexOf('gameId')] !== 'gOld') row[h.indexOf('week')] = 2; });
  const s = env.call('getState');
  ok(!/"_row"/.test(JSON.stringify(s)), '_row leaked');
  const mine = s.picks.filter(p => p.playerId === 'p2');
  eq(mine.length, 11); ok(mine.every(p => p.submittedAt), 'last week keeps submittedAt');
  const o = s.picks.find(p => p.gameId === 'gOld');
  eq(o.submittedAt, undefined); eq(o.pickedTeam, 'X'); eq(o.isUpset, false);
  eq(env.call('getStandings').ok, true);
});

test('diagnostics summary stays valid JSON even when the report is huge', () => {
  const env = loadBackend(); seedLeague(env);
  const rep = env.ctx.runDiagnostics();
  for (let i = 0; i < 40; i++) rep.publicWarnings.push('warning number ' + i + ' ' + 'x'.repeat(400));
  for (let i = 0; i < 30; i++) rep.perf.push({ action: 'act' + i, logged: 9, p50: 1, p95: 2, max: 3, slow: 0, errors: 1, topError: 'e'.repeat(300) });
  env.ctx.saveDiagnosticsSummary_(rep);
  const r = env.call('getDiagnosticsSummary');
  ok(r.summary && r.summary.generatedAt, 'summary parsed: ' + JSON.stringify(r).slice(0, 200));
  ok(env.props.lastDiagnosticsSummary.length <= 8500);
  eq(rep.perf[rep.perf.length - 1].topError.length, 300, 'report itself (emailed later) not modified');
});

// ---- partial pick saves
const straightOnly = (playerId, nums, team = 'Home') => ({ week: 1, playerId, picks: nums.map(i => ({ gameId: 'g' + i, pickedTeam: team + i, isUpset: false })) });

test('submitPicks accepts a partial board and reports what is still missing', () => {
  const env = loadBackend(); seedLeague(env);
  const r = env.call('submitPicks', straightOnly('p2', [1, 2, 3, 4, 5, 6]));
  ok(r.ok, r.error); eq(r.missing, 4); eq(r.hasUpset, false);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2').length, 6);
});

test('a later partial save adds to earlier picks instead of erasing them', () => {
  const env = loadBackend(); seedLeague(env);
  env.call('submitPicks', straightOnly('p2', [1, 2, 3]));
  const second = straightOnly('p2', [4, 5, 6, 7, 8, 9, 10]);
  second.picks.push({ gameId: 'g2', pickedTeam: 'Away2', isUpset: true });
  second.picks.push({ gameId: 'g2', pickedTeam: 'Away2', isUpset: false }); // board upset: straight = same underdog
  const r = env.call('submitPicks', second);
  ok(r.ok, r.error); eq(r.missing, 0); eq(r.hasUpset, true);
  const mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2');
  eq(mine.length, 11);
  eq(mine.find(p => p.gameId === 'g1').pickedTeam, 'Home1', 'first save kept');
  eq(mine.find(p => p.gameId === 'g2' && p.isUpset !== true).pickedTeam, 'Away2', 'resent game updated');
  // saving straight picks only keeps the saved Upset Special
  ok(env.call('submitPicks', straightOnly('p2', [5], 'Away')).ok);
  const after = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2');
  eq(after.length, 11); eq(after.filter(p => p.isUpset === true).map(p => p.gameId), ['g2']);
  eq(after.find(p => p.gameId === 'g5').pickedTeam, 'Away5');
});

test('partial save leaves a locked game\'s saved pick alone and still saves the open ones', () => {
  const env = loadBackend(); seedLeague(env);
  ok(env.call('submitPicks', straightOnly('p2', [1, 2])).ok);
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i && row[h.indexOf('gameId')] === 'g1') row[h.indexOf('kickoff')] = new Date(Date.now() - 3600000).toISOString(); });
  env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
  const r = env.call('submitPicks', straightOnly('p2', [3, 4]));
  ok(r.ok, r.error);
  const mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2');
  eq(mine.map(p => p.gameId).sort(), ['g1', 'g2', 'g3', 'g4']);
  eq(env.call('submitPicks', straightOnly('p2', [1], 'Away')).ok, false, 'changing the locked game is still refused');
});

test('submitPicks rejects empty, off-board and duplicate picks', () => {
  const env = loadBackend(); seedLeague(env);
  eq(env.call('submitPicks', { week: 1, playerId: 'p2', picks: [] }).ok, false);
  eq(env.call('submitPicks', { week: 1, playerId: 'p2', picks: [{ gameId: 'nope', pickedTeam: 'X', isUpset: false }] }).ok, false);
  eq(env.call('submitPicks', { week: 1, playerId: 'p2', picks: [{ gameId: 'g1', pickedTeam: 'Home1', isUpset: false }, { gameId: 'g1', pickedTeam: 'Away1', isUpset: false }] }).ok, false);
  eq(rowsOf(env, 'Picks').length, 0);
});

test('pick reminders tell a partial saver exactly what is left', () => {
  const env = loadBackend(); seedLeague(env); setupPins(env);
  env.call('submitPicks', straightOnly('p2', [1, 2, 3, 4, 5, 6, 7]));   // 3 games + upset left
  env.call('submitPicks', picksPayload('p3', { gameId: 'g1', pickedTeam: 'Away1' })); // complete
  env.ctx._sheetDataCache = {};
  sentMails.length = 0; mailQuota = 100;
  env.ctx.sendPickReminders();
  const toPat = sentMails.filter(m => m.to === 'pat@example.com');
  eq(toPat.length, 1); ok(/3 games and your Upset Special/.test(toPat[0].htmlBody), 'says what is left');
  eq(sentMails.filter(m => m.to === 'sam@example.com').length, 0, 'complete player not reminded');
  ok(/5 minutes before/.test(toPat[0].htmlBody) && !/10 minutes/.test(toPat[0].htmlBody), 'lock time is 5 minutes');
});

// ---------------------------------------------------------------- 2026-09-29 pass
function countSheetReads(env) {
  const orig = env.ctx.sheetToObjects;
  const c = {};
  env.ctx.sheetToObjects = function(name) { if (!env.ctx._sheetDataCache[name]) c[name] = (c[name] || 0) + 1; return orig(name); };
  return c;
}

test('BUG FIX: Trophy Room counts this season\'s Upset Specials once (not again after the week wrap-up)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  const pl = env.ss.getSheetByName('Players'); const ph = pl._data[0];
  pl._data.forEach((row, i) => { if (i && row[ph.indexOf('id')] === 'p2') row[ph.indexOf('avatar')] = 'data:image/png;base64,AAA'; });
  env.ctx.invalidateStateCache();
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  finishWeek(env, kickoff, 2);
  const room = () => { env.cache.remove('trophy_v5_p2'); return env.call('getTrophyRoom', { playerId: 'p2' }); };
  let t = room();
  ok(t.ok, t.error);
  eq([t.upsetAttempts, t.upsetHits, t.totalUpsetPts], [1, 1, 14], 'before the wrap-up: counted from picks');
  eq(t.biggestUpset.spread, 14);
  eq(t.player.avatar, 'data:image/png;base64,AAA', 'own avatar still returned');
  eq(t.player.teamName, 'TEAM2');
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications(); // writes week 1 to UpsetHistory
  t = room();
  eq([t.upsetAttempts, t.upsetHits, t.totalUpsetPts], [1, 1, 14], 'after the wrap-up: counted once (was 2/2/28)');
  // older seasons from UpsetHistory still add up, biggest hit wins; other teams ignored
  const uh = env.ss.getSheetByName('UpsetHistory'); const uhh = uh._data[0];
  const add = o => uh.appendRow(uhh.map(h => o[h] ?? ''));
  add({ year: 2019, week: 3, teamName: 'TEAM2', upsetPick: 'Old Dog', spread: 20, attempted: true, hit: true, upsetPts: 20 });
  add({ year: 2019, week: 4, teamName: 'TEAM2', upsetPick: 'Miss', spread: 5, attempted: true, hit: false, upsetPts: 0 });
  add({ year: 2019, week: 3, teamName: 'TEAM3', upsetPick: 'Huge', spread: 40, attempted: true, hit: true, upsetPts: 40 });
  env.ctx.onSheetChange({ changeType: 'EDIT' });
  t = room();
  eq([t.upsetAttempts, t.upsetHits, t.totalUpsetPts], [3, 2, 34]);
  eq(t.biggestUpset, { team: 'Old Dog', spread: 20, year: 2019, week: 3 });
  // a repeat visit reads neither the whole Picks nor UpsetHistory nor Players tab
  const reads = countSheetReads(env);
  env.ctx._sheetDataCache = {};
  t = room();
  ok(t.ok); eq([reads.Picks, reads.UpsetHistory, reads.Players], [undefined, undefined, undefined], JSON.stringify(reads));
});

test('keepWarm keeps the picks cache as long as the state cache when watched; the hourly check refreshes it', () => {
  const env = loadBackend(); seedLeague(env);
  const ttls = {};
  const putAll = env.cache.putAll;
  env.cache.putAll = (o, ttl) => { Object.keys(o).forEach(k => { ttls[k.replace(/_(\d+|n)$/, '')] = ttl; }); return putAll(o, ttl); };
  env.ctx.keepWarm();
  eq(ttls.picksBundle_v2, 600, 'unwatched: unchanged 10 min');
  env.ctx.installSheetChangeTrigger();
  env.ctx.invalidateStateCache();
  env.ctx.keepWarm();
  eq(ttls.picksBundle_v2, 4200, 'watched: outlives the hourly safety net');
  // a raw script write that bypassed the helpers shows up after the hourly check
  const pk = env.ss.getSheetByName('Picks'); const h = pk._data[0];
  pk.appendRow(h.map(c => ({ week: 1, playerId: 'p3', gameId: 'g2', pickedTeam: 'Home2', isUpset: false })[c] ?? ''));
  env.ctx.keepWarm();
  eq(env.call('getState', { compact: 1 }).picksCompact.r.length, 0, 'still cached (fresh)');
  env.cache.put('appState_v3_builtAt', String(Date.now() - 61 * 60000));
  env.ctx.keepWarm();
  eq(env.call('getState', { compact: 1 }).picksCompact.r.length, 1, 'refreshed with the state');
});

test('live games: players\' getState leaves the score fetch to keepWarm unless keepWarm missed a run', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env, { kickoffOffset: -3600000 });
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, homeScore: 7, awayScore: 3 }));
  const ago = min => String(Date.now() - min * 60000);
  env.props.lastAutoScoreFetch = ago(4.5);
  env.call('getState');
  ok(Number(env.props.lastAutoScoreFetch) < Date.now() - 4 * 60000, 'user did not fetch');
  env.ctx.keepWarm();
  ok(Number(env.props.lastAutoScoreFetch) > Date.now() - 60000, 'keepWarm fetched');
  env.props.lastAutoScoreFetch = ago(8);
  const s = env.call('getState');
  ok(Number(env.props.lastAutoScoreFetch) > Date.now() - 60000, 'user fetched after keepWarm missed a run');
  eq(String(s.games.find(g => g.gameId === 'g1').finalHomeScore), '7', 'and got the fresh scores');
});

test('approving a name claim links CareerHistory in one write per column, touching only matching rows', () => {
  const env = loadBackend(); seedLeague(env);
  const ch = env.ss.getSheetByName('CareerHistory');
  ch._data.length = 0;
  ch.appendRow(['playerId', 'name', 'teamName', 'year', 'points', 'matched']);
  ch.appendRow(['', '', 'Old Team2', 2019, 50, 'NO']);
  ch.appendRow(['x9', '', 'Someone Else', 2020, 70, 'NO']);
  ch.appendRow(['', '', 'OLD TEAM2', 2021, 80, 'NO']);
  const nc = env.ss.getSheetByName('NameClaims'); const nh = nc._data[0];
  nc.appendRow(nh.map(h => ({ claimId: 'c1', playerId: 'p2', claimedTeamName: 'old team2', status: 'pending' })[h] ?? ''));
  env.ctx._sheetDataCache = {};
  let setValueCalls = 0;
  const getRange = ch.getRange;
  ch.getRange = (...a) => { const r = getRange(...a); const sv = r.setValue; r.setValue = v => { setValueCalls++; return sv(v); }; return r; };
  const r = env.call('adminReviewNameClaim', { adminId: 'p1', claimId: 'c1', decision: 'approved' });
  ok(r.ok, r.error);
  eq(setValueCalls, 0, 'no per-cell writes');
  const rows = rowsOf(env, 'CareerHistory');
  eq(rows.map(x => [x.playerId, x.matched]), [['p2', 'YES'], ['x9', 'NO'], ['p2', 'YES']]);
  eq(rows.map(x => x.points), [50, 70, 80], 'other columns untouched');
});

// ---------------------------------------------------------------- Cloudflare front door (phase 2)
const staleSignals = () => fetchLog.filter(c => c.url.indexOf('frontdoor.example') >= 0);
function enableFrontDoor(env) {
  env.props.FRONT_DOOR_URL = 'https://frontdoor.example/';
  env.props.FRONT_DOOR_SECRET = 'test-secret';
}

test('front door: nothing is sent until FRONT_DOOR_URL and FRONT_DOOR_SECRET are set', () => {
  const env = loadBackend(); seedLeague(env);
  ok(env.call('adminOverrideLine', { adminId: 'p1', gameId: 'g1', favorite: 'Away1', spread: 7 }).ok);
  env.ctx.onSheetChange({});
  eq(staleSignals().length, 0);
});

test('front door: a web write sends ONE stale signal (with the secret), after the change; a plain read sends none', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  env.call('getState'); env.call('getStandings');
  eq(staleSignals().length, 0, 'reads that change nothing');
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' })).ok);
  eq(staleSignals().length, 1, 'several caches busted, one signal');
  const sig = staleSignals()[0];
  eq(JSON.parse(sig.opts.payload), { action: 'frontDoorStale', secret: 'test-secret', parts: ['state'] });
  eq(sig.opts.method, 'post');
  ok(env.call('adminOverrideLine', { adminId: 'p1', gameId: 'g1', favorite: 'Away1', spread: 7 }).ok);
  ok(env.call('postMessage', { playerId: 'p2', type: 'general', message: 'hi' }).ok);
  eq(staleSignals().length, 3, 'admin write and chat post each signal once');
});

test('front door: triggers and hand edits signal straight away (no web request to wait for)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env, { kickoffOffset: -3600000 }); enableFrontDoor(env);
  env.ctx.onSheetChange({});
  ok(staleSignals().length >= 1, 'hand edit');
  const n = staleSignals().length;
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, homeScore: 7, awayScore: 3 }));
  env.props.lastAutoScoreFetch = '0';
  env.ctx.keepWarm();
  ok(staleSignals().length > n, 'live score fetch on the keepWarm trigger');
});

test('front door: a failing Worker never breaks the request', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  const orig = env.ctx.UrlFetchApp.fetch;
  env.ctx.UrlFetchApp.fetch = (url, opts) => { if (String(url).indexOf('frontdoor') >= 0) throw new Error('DNS failure'); return orig(url, opts); };
  const r = env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' }));
  ok(r.ok, r.error);
});

// v21: past seasons get their own signal scope, so the Worker keeps its career-history copy
// through pick saves and live scores (S-018).
test('front door: career-history changes send ONE signal with scope "history"; pick saves and triggers send none', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  const payloads = () => staleSignals().map(s => JSON.parse(s.opts.payload));
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' })).ok);
  eq(payloads().map(p => p.scope), [undefined], 'a pick save: ordinary signal');
  env.ctx.onSheetChange({});                                  // a hand edit (could be CareerHistory)
  eq(payloads().slice(1).map(p => p.scope), ['history'], 'hand edit: one signal, history scope');
  env.ctx.clearCareerCache();
  eq(payloads().slice(2).map(p => p.scope), ['history'], 'editor clearCareerCache: history scope');
  env.ctx.invalidateStateCache();
  eq(payloads().slice(3).map(p => p.scope), [undefined], 'the flag does not leak into later signals');
});

test('front door: approving a name claim (a CareerHistory write) signals with scope "history", once', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  env.ss.insertSheet('CareerHistory').appendRow(['playerId', 'name', 'teamName', 'year', 'points', 'matched']);
  env.ss.getSheetByName('CareerHistory').appendRow(['', 'Old', 'OLDTEAM', 2019, 50, 'NO']);
  env.ss.insertSheet('NameClaims').appendRow(['claimId', 'playerId', 'teamName', 'status', 'submittedAt', 'reviewedAt', 'reviewedBy']);
  env.ss.getSheetByName('NameClaims').appendRow(['c1', 'p2', 'OLDTEAM', 'pending', '2026-09-01', '', '']);
  const before = staleSignals().length;
  const r = env.call('adminReviewNameClaim', { adminId: 'p1', claimId: 'c1', decision: 'approved' });
  ok(r.ok, r.error);
  const sigs = staleSignals().slice(before).map(s => JSON.parse(s.opts.payload));
  eq(sigs.map(p => p.scope), ['history']);
});

test('phone failure reports keep app version / route / tries / online / front door, and diagnostics group them', () => {
  const env = loadBackend(); seedLeague(env);
  if (!env.ss.getSheetByName('PerfLog')) env.ss.insertSheet('PerfLog').appendRow(['timestamp', 'action', 'ms', 'ok', 'error', 'reason', 'notes']);
  const rep1 = { failedAction: 'getState', message: 'timed out after 25s', playerId: 'p2', appVersion: 'v14.5', via: 'worker', tries: 1, online: true, frontDoor: 'copy' };
  ok(env.call('logClientError', rep1).ok);
  ok(env.call('logClientError', Object.assign({}, rep1, { playerId: 'p3' })).ok);
  ok(env.call('logClientError', { failedAction: 'getState', message: 'timed out after 25s', playerId: 'p2' }).ok); // old app
  const notes = JSON.parse(env.ss.getSheetByName('PerfLog')._data.find(x => x[1] === 'client:getState')[6]);
  eq([notes.app, notes.via, notes.tries, notes.online, notes.fd], ['v14.5', 'worker', 1, 'yes', 'copy']);
  const rep = env.ctx.runDiagnostics();
  eq(rep.clientFailures.map(g => [g.count, g.action, g.app, g.via, g.online, g.fd]),
    [[2, 'getState', 'v14.5', 'worker', 'yes', 'copy'], [1, 'getState', '?', '?', '?', '-']]);
  ok(/PHONE FAILURES/.test(env.ss.getSheetByName('DiagnosticsReport')._data.map(r => r[0]).join('\n')));
  const s = env.call('getDiagnosticsSummary').summary;
  eq(s.clientFailures.length, 2);
  ok(!/TEAM2|TEAM3/.test(JSON.stringify(s.clientFailures)), 'no team names in the grouped failures');
});

test('diagnostics read the Worker\'s per-day counts from its /health page', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  const orig = env.ctx.UrlFetchApp.fetch;
  let asked = '';
  env.ctx.UrlFetchApp.fetch = (url, opts) => {
    if (String(url).indexOf('/health') >= 0) {
      asked = String(url);
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, version: 'us4', daily: [
        { day: '2026-09-30', totals: { copy: 1 }, actions: {} },
        { day: '2026-09-29', totals: { copy: 80, google: 15, stale: 3, failed: 2, write: 40 }, actions: { getState: { copy: 70, google: 10, stale: 3, failed: 2 } } }] }) };
    }
    return orig(url, opts);
  };
  const rep = env.ctx.runDiagnostics();
  eq(asked, 'https://frontdoor.example/health', 'no double slash');
  eq([rep.frontDoor.day, rep.frontDoor.reads, rep.frontDoor.copyPct, rep.frontDoor.stale, rep.frontDoor.failed], ['2026-09-29', 100, 80, 3, 2]);
  eq(rep.frontDoor.busiest[0], { action: 'getState', copy: 70, google: 10, stale: 3, failed: 2 });
  ok(rep.info.some(i => /80% from copies/.test(i)), JSON.stringify(rep.info));
  eq(env.call('getDiagnosticsSummary').summary.frontDoor.reads, 100);
});

test('diagnostics survive a Worker that is down or older (no daily counts)', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  let rep = env.ctx.runDiagnostics();                       // fake answers {"ok":true}: an older Worker
  eq(rep.frontDoor, null);
  ok(rep.info.some(i => /no per-day counts yet/.test(i)), JSON.stringify(rep.info));
  const orig = env.ctx.UrlFetchApp.fetch;
  env.ctx.UrlFetchApp.fetch = (url, opts) => String(url).indexOf('/health') >= 0 ? { getResponseCode: () => 502, getContentText: () => '' } : orig(url, opts);
  rep = env.ctx.runDiagnostics();
  ok(rep.warnings.some(w => /Front door \/health answered 502/.test(w)), JSON.stringify(rep.warnings));
});

// The owner checks what's pasted in the Apps Script editor by its first line.
test('line 1 of every backend .gs file shows the current CODE_VERSION', () => {
  const dir = path.join(__dirname, '..', 'backend');
  const code = fs.readFileSync(path.join(dir, 'Code.gs'), 'utf8');
  const v = (code.match(/var CODE_VERSION = '([^']+)'/) || [])[1];
  ok(v, 'CODE_VERSION not found');
  fs.readdirSync(dir).filter(f => f.endsWith('.gs')).forEach(f => {
    const first = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)[0];
    ok(first.startsWith('// ' + v + ' '), f + ' line 1 should start with "// ' + v + '" but is: ' + first);
  });
});

// ---------------------------------------------------------------- phase 3: safe pick-save retries
test('a repeated submitPicks (same player + requestId) gets the first answer back and saves NOTHING', () => {
  const env = loadBackend(); seedLeague(env);
  const first = env.call('submitPicks', Object.assign(straightOnly('p2', [1, 2, 3]), { requestId: 'req-A1' }));
  ok(first.ok, first.error); eq(first.missing, 7);
  // the resend carries the same id -- even if its body somehow differed, nothing is written
  const again = env.call('submitPicks', Object.assign(straightOnly('p2', [4, 5], 'Away'), { requestId: 'req-A1' }));
  eq(again.missing, first.missing, 'same answer as the first save');
  const mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2');
  eq(mine.map(p => p.gameId).sort(), ['g1', 'g2', 'g3'], 'the repeat changed nothing');
});

test('a NEW requestId (the player tapping Save again) saves normally; ids never cross players', () => {
  const env = loadBackend(); seedLeague(env);
  ok(env.call('submitPicks', Object.assign(straightOnly('p2', [1]), { requestId: 'same-id' })).ok);
  ok(env.call('submitPicks', Object.assign(straightOnly('p2', [2]), { requestId: 'next-id' })).ok);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2').length, 2);
  ok(env.call('submitPicks', Object.assign(straightOnly('p3', [1]), { requestId: 'same-id' })).ok);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p3').length, 1, 'p3 is not answered with p2\'s save');
});

test('submitPicks without a requestId (old app copies) works exactly as before; junk ids are ignored', () => {
  const env = loadBackend(); seedLeague(env);
  ok(env.call('submitPicks', straightOnly('p2', [1])).ok);
  ok(env.call('submitPicks', Object.assign(straightOnly('p2', [2]), { requestId: 'bad id with spaces' })).ok);
  ok(env.call('submitPicks', Object.assign(straightOnly('p2', [3]), { requestId: 'bad id with spaces' })).ok);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2').length, 3, 'an invalid id is treated as no id');
});

// ---------------------------------------------------------------- v17: lean triggers + chat
test('chat: with the state cached, posting/reading/reporting reads neither Players (avatars) nor Season; pushes unchanged', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  pl._data.forEach((row, i) => { if (i && row[h.indexOf('id')] === 'p3') row[h.indexOf('chatNotif')] = 'off'; });
  env.ctx.invalidateStateCache();
  env.call('getState'); // the app (or keepWarm) has the state cached
  if (!env.ss.getSheetByName('PerfLog')) env.ss.insertSheet('PerfLog').appendRow(['timestamp', 'action', 'ms', 'ok', 'error', 'reason', 'notes']);
  const reads = countSheetReads(env);
  env.ctx._sheetDataCache = {};
  const before = pushes().length;
  const r = env.call('postMessage', { playerId: 'p2', type: 'general', message: 'hello' });
  ok(r.ok, r.error);
  eq(pushes().slice(before).map(m => m.token).sort(), ['tok0a', 'tok0b'], 'p1 only: not the poster, not p3 (chat off)');
  const m = env.call('getMessages', { type: 'general' });
  eq(m.messages.map(x => [x.message, x.teamName, String(x.season)]), [['hello', 'TEAM2', '2026']], 'new message visible at once');
  ok(env.call('logClientError', { failedAction: 'getState', message: 'x', playerId: 'p2' }).ok);
  ok(/TEAM2/.test(env.ss.getSheetByName('PerfLog')._data.find(x => x[1] === 'client:getState')[6]), 'team still recorded');
  eq([reads.Players, reads.Season], [undefined, undefined], JSON.stringify(reads));
  // a non-member still can't post, and only admins use the commissioner channel
  eq(env.call('postMessage', { playerId: 'nobody', message: 'x' }).ok, false);
  eq(env.call('postMessage', { playerId: 'p2', type: 'commissioner', message: 'x' }).ok, false);
  const b2 = pushes().length;
  ok(env.call('postMessage', { playerId: 'p1', type: 'commissioner', message: 'league news' }).ok);
  eq(pushes().length - b2, 6, 'commissioner post still reaches every device');
});

test('final-score check: "nothing new" is answered from the cached state -- no sheet reads, no script lock', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  finishWeek(env, kickoff, 10);
  env.call('getState'); // cache now holds the finals
  let locks = 0;
  const gl = env.ctx.LockService.getScriptLock;
  env.ctx.LockService.getScriptLock = () => { locks++; return gl(); };
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  const n = pushes().length;
  ok(n > 0 && locks === 1, 'new finals: full run (lock + pushes)');
  ok(rowsOf(env, 'UpsetHistory').length > 0, 'week wrapped up');
  env.call('getState');
  const reads = countSheetReads(env);
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  eq([reads.Games, reads.Season, locks, pushes().length], [undefined, undefined, 1, n], 'quiet run: nothing read, locked or sent');
  // without a cached state it falls back to the sheets (and still sends nothing twice)
  env.ctx.invalidateStateCache();
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  eq([reads.Games > 0, pushes().length], [true, n]);
});

test('front door: a live-score keepWarm sends exactly ONE stale signal, after its cache rebuild', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env, { kickoffOffset: -3600000 }); enableFrontDoor(env);
  env.call('submitPicks', straightOnly('p2', [1, 2])); // p3 has no picks -> auto defaults get written too
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, homeScore: 7, awayScore: 3 }));
  env.props.lastAutoScoreFetch = '0';
  const n = staleSignals().length;
  let warmAtSignal = null;
  const f = env.ctx.UrlFetchApp.fetch;
  env.ctx.UrlFetchApp.fetch = (url, opts) => { if (String(url).indexOf('frontdoor') >= 0) warmAtSignal = !!env.cache.get('appState_v3_n'); return f(url, opts); };
  env.ctx.keepWarm();
  ok(Number(env.props.lastAutoScoreFetch) > Date.now() - 60000, 'scores were fetched');
  eq(staleSignals().length - n, 1, 'one signal for the whole run');
  eq(warmAtSignal, true, 'sent after the state was rebuilt');
  env.ctx.keepWarm(); // nothing changed since -> no signal
  eq(staleSignals().length - n, 1);
  // a web request inside is unaffected: still one signal per write
  ok(env.call('adminOverrideLine', { adminId: 'p1', gameId: 'g1', favorite: 'Away1', spread: 7 }).ok);
  eq(staleSignals().length - n, 2);
});

test('game summary: ESPN fetched once per game while cached (60s live, 6h final); failures are not cached', () => {
  const env = loadBackend(); seedLeague(env);
  const ttls = {};
  const put = env.cache.put;
  env.cache.put = (k, v, ttl) => { ttls[k] = ttl; return put(k, v, ttl); };
  const summaryFetches = () => fetchLog.filter(c => c.url.indexOf('summary?event=') >= 0).length;
  const a = env.call('getGameSummary', { espnEventId: '401', awayTeam: 'A', homeTeam: 'B' });
  const b = env.call('getGameSummary', { espnEventId: '401', awayTeam: 'A', homeTeam: 'B' });
  ok(a.ok && b.ok, a.error || b.error);
  eq(summaryFetches(), 1, 'second viewer served from cache');
  eq(Object.keys(a).sort(), ['_version', 'boxscore', 'leaders', 'ok', 'recap', 'scoringPlays', 'situation', 'winProbability'], 'same reply shape');
  eq(JSON.stringify(b), JSON.stringify(a));
  eq(ttls.gamesummary_v1_401, 60, 'live game');
  const f = env.ctx.UrlFetchApp.fetch;
  env.ctx.UrlFetchApp.fetch = (url, opts) => String(url).indexOf('event=402') >= 0
    ? { getResponseCode: () => 200, getContentText: () => JSON.stringify({ header: { competitions: [{ status: { type: { completed: true, detail: 'Final' } } }] } }) }
    : f(url, opts);
  ok(env.call('getGameSummary', { espnEventId: '402' }).ok);
  eq(ttls.gamesummary_v1_402, 21600, 'final game');
  env.ctx.UrlFetchApp.fetch = () => ({ getResponseCode: () => 503, getContentText: () => '' });
  eq(env.call('getGameSummary', { espnEventId: '403' }).ok, false);
  eq(env.cache.get('gamesummary_v1_403'), null, 'an ESPN error is not cached');
});

test('diagnostics: PerfLog rows carry the code version; the report splits THIS version\'s keepWarm/getState numbers', () => {
  const env = loadBackend(); seedLeague(env);
  env.cache.remove('perfLogRecent');
  env.ctx._perfNotes = { keepWarm: 'fresh' };
  env.ctx.logPerf_('keepWarm', 4500, { ok: true });
  const pl = env.ss.getSheetByName('PerfLog');
  const v = env.ctx.CODE_VERSION;
  eq(JSON.parse(pl._data[pl._data.length - 1][6]), { v, keepWarm: 'fresh' });
  const now = new Date().toISOString();
  pl.appendRow([now, 'keepWarm', 9000, true, '', 'slow', JSON.stringify({ v, keepWarm: 'rebuilt' })]);
  pl.appendRow([now, 'keepWarm', 7000, true, '', 'slow', JSON.stringify({ v: 'v1-old', keepWarm: 'rebuilt' })]);
  pl.appendRow([now, 'getState', 5000, true, '', 'slow', JSON.stringify({ v, stateCache: 'hit', picksCache: 'miss' })]);
  pl.appendRow([now, 'getState', 6000, true, '', 'slow', '']); // logged before versions were recorded
  const rep = env.ctx.runDiagnostics();
  const cur = {}; rep.perfCurrent.forEach(p => { cur[p.action] = [p.logged, p.p50]; });
  eq(cur['keepWarm [fresh]'], [1, 4500]);
  eq(cur['keepWarm [rebuilt]'], [1, 9000], 'the old version\'s row is left out');
  eq(cur['getState [state hit, picks miss]'], [1, 5000]);
  ok(rep.perf.find(p => p.action === 'keepWarm').logged >= 3, '7-day totals still include every row');
  const s = env.call('getDiagnosticsSummary').summary;
  ok(s.perfCurrent.length >= 3 && s.perfCurrentSince, 'in the summary');
});

// ---------------------------------------------------------------- v18: community pass
function setKickoff(env, gameId, iso) {
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i && row[h.indexOf('gameId')] === gameId) row[h.indexOf('kickoff')] = iso; });
  env.ctx._sheetDataCache = {};
  env.ctx.invalidateStateCache();
}

test('Upset Special locks at the week\'s FIRST kickoff: no new one, no switching; an unchanged re-send still saves straight picks', () => {
  const env = loadBackend(); seedLeague(env);
  // p2 set g9's underdog before the week started; p3 never set one
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g9', pickedTeam: 'Away9' })).ok);
  ok(env.call('submitPicks', straightOnly('p3', [1, 2, 3])).ok);
  setKickoff(env, 'g1', new Date(Date.now() - 3600000).toISOString()); // first game kicked off, g9 still days away
  let r = env.call('submitPicks', { week: 1, playerId: 'p3', picks: [{ gameId: 'g9', pickedTeam: 'Away9', isUpset: true }] });
  eq(r.ok, false, 'no new Upset Special after the first kickoff'); ok(/first kickoff/.test(r.error), r.error);
  r = env.call('submitPicks', { week: 1, playerId: 'p2', picks: [{ gameId: 'g8', pickedTeam: 'Away8', isUpset: true }] });
  eq(r.ok, false, 'no switching game');
  r = env.call('submitPicks', { week: 1, playerId: 'p2', picks: [{ gameId: 'g9', pickedTeam: 'Home9', isUpset: true }] });
  eq(r.ok, false, 'no switching team');
  r = env.call('submitPicks', { week: 1, playerId: 'p3', picks: [{ espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U', isUpset: true }] });
  eq(r.ok, false, 'no new external Upset Special either');
  eq(rowsOf(env, 'Games').filter(g => g.source === 'external').length, 0, 'and no game row was created for it');
  // what the app sends after the lock: the saved Upset Special unchanged + a changed open game
  r = env.call('submitPicks', { week: 1, playerId: 'p2', picks: [{ gameId: 'g5', pickedTeam: 'Away5', isUpset: false }, { gameId: 'g9', pickedTeam: 'Away9', isUpset: true }] });
  ok(r.ok, r.error);
  const mine = rowsOf(env, 'Picks').filter(p => p.playerId === 'p2');
  eq(mine.find(p => p.gameId === 'g5' && p.isUpset !== true).pickedTeam, 'Away5');
  eq(mine.filter(p => p.isUpset === true).map(p => p.gameId + ':' + p.pickedTeam), ['g9:Away9']);
  // straight picks alone (no Upset Special in the request) keep the saved one
  ok(env.call('submitPicks', straightOnly('p2', [6])).ok);
  eq(rowsOf(env, 'Picks').filter(p => p.playerId === 'p2' && p.isUpset === true).length, 1);
});

test('Upset Special: an unchanged EXTERNAL upset re-sent by espnEventId after the lock is accepted', () => {
  const env = loadBackend(); seedLeague(env);
  ok(env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' })).ok);
  setKickoff(env, 'g1', new Date(Date.now() - 3600000).toISOString());
  const r = env.call('submitPicks', { week: 1, playerId: 'p2', picks: [{ espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U', isUpset: true }] });
  ok(r.ok, r.error);
  eq(rowsOf(env, 'Games').filter(g => g.source === 'external').length, 1);
});

test('push notifications carry their own tag + a tab to open (chat / commissioner / reminders / finals)', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env); setupPins(env);
  let b = pushes().length;
  ok(env.call('postMessage', { playerId: 'p1', type: 'general', message: 'hi' }).ok);
  const chat = pushes().slice(b);
  ok(chat.length && chat.every(m => m.data.tag === 'chat' && /\?view=chat&chat=general$/.test(m.data.url)), JSON.stringify(chat[0].data));
  b = pushes().length;
  ok(env.call('postMessage', { playerId: 'p1', type: 'commissioner', message: 'news' }).ok);
  const comm = pushes().slice(b);
  ok(comm.length && comm.every(m => /^commissioner-msg_/.test(m.data.tag) && /view=chat&chat=commissioner/.test(m.data.url)), JSON.stringify(comm[0].data));
  b = pushes().length;
  env.ctx._sheetDataCache = {};
  env.ctx.sendPickReminders();
  const rem = pushes().slice(b);
  ok(rem.length && rem.every(m => m.data.tag === 'reminder-w1' && /view=slate/.test(m.data.url)), JSON.stringify(rem[0] && rem[0].data));
  b = pushes().length;
  finishWeek(env, kickoff, 10);
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  const fin = pushes().slice(b).filter(m => /^final-/.test(m.data.tag));
  ok(fin.length && fin.every(m => /view=scores/.test(m.data.url)), 'finals open the Scores tab');
});

test('dead push registrations (404 / UNREGISTERED) are removed from the player; other failures never are', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  env.ctx.UrlFetchApp.fetchAll = reqs => {
    counters.fetchAll++; sentRequests.push(...reqs);
    return reqs.map(r => {
      const tok = JSON.parse(r.payload).message.token;
      if (tok === 'tok1a') return { getResponseCode: () => 404, getContentText: () => '{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}' };
      if (tok === 'tok2a') return { getResponseCode: () => 503, getContentText: () => '{"error":{"status":"UNAVAILABLE"}}' };
      return { getResponseCode: () => 200, getContentText: () => '{}' };
    });
  };
  env.call('getState');
  ok(env.call('postMessage', { playerId: 'p1', type: 'general', message: 'hi' }).ok);
  const tokens = () => { const o = {}; rowsOf(env, 'Players').forEach(p => { o[p.id] = String(p.fcmToken); }); return o; };
  const t = tokens();
  eq([t.p1, t.p2, t.p3], ['tok0a,tok0b', 'tok1b', 'tok2a,tok2b'], 'only the dead one goes; a 503 is kept');
  eq(env.call('getState').players.find(p => p.id === 'p2').fcmToken, 'tok1b', 'the cached player list is refreshed');
  const stats = JSON.parse(env.props.PUSH_STATS)[new Date().toISOString().slice(0, 10)];
  eq(stats, { sent: 2, failed: 2, removed: 1 });
  const rep = env.ctx.runDiagnostics();
  const chk = {}; rep.integrity.forEach(r => { chk[r.check] = r.count; });
  eq([chk['Push messages sent (7 days)'], chk['Push messages failed (7 days)'], chk['Dead push registrations removed (7 days)']], [2, 2, 1]);
});

test('Upset Hall of Fame: players who played in 2026+ (any year\'s hits, kept after they leave); others only once claimed', () => {
  const env = loadBackend(); seedLeague(env);
  // two former players: GONE left before 2026; LEFTER played in 2026, then left
  const pl = env.ss.getSheetByName('Players'); const ph = pl._data[0];
  pl.appendRow(ph.map(h => ({ id: 'p4', name: 'Gone', teamName: 'GONE', active: false })[h] ?? ''));
  pl.appendRow(ph.map(h => ({ id: 'p5', name: 'Lefter', teamName: 'LEFTER', active: false })[h] ?? ''));
  const uh = env.ss.getSheetByName('UpsetHistory'); const uhh = uh._data[0];
  const add = o => uh.appendRow(uhh.map(h => o[h] ?? ''));
  add({ year: 2019, week: 3, teamName: 'TEAM2', upsetPick: 'Old Dog', spread: 20, attempted: true, hit: true, upsetPts: 20 });
  for (let w = 1; w <= 19; w++) add({ year: 2018, week: w, teamName: 'TEAM2', upsetPick: 'Miss', spread: 5, attempted: true, hit: false, upsetPts: 0 });
  add({ year: 2017, week: 5, teamName: 'TEAM3', upsetPick: 'Huge', spread: 40, attempted: true, hit: true, upsetPts: 40 });
  add({ year: 2016, week: 8, teamName: 'Old Name', upsetPick: 'Middle', spread: 30, attempted: true, hit: true, upsetPts: 30 });
  add({ year: 2016, week: 9, teamName: 'Ghost Team', upsetPick: 'Spooky', spread: 25, attempted: true, hit: true, upsetPts: 25 });
  add({ year: 2019, week: 4, teamName: 'GONE', upsetPick: 'Long Gone', spread: 35, attempted: true, hit: true, upsetPts: 35 });
  for (let w = 1; w <= 24; w++) add({ year: 2020, week: w % 14 + 1, teamName: 'GONE', upsetPick: 'Hit', spread: 5, attempted: true, hit: true, upsetPts: 5 });
  add({ year: 2018, week: 6, teamName: 'LEFTER', upsetPick: 'Kept', spread: 33, attempted: true, hit: true, upsetPts: 33 });
  add({ year: 2026, week: 1, teamName: 'LEFTER', upsetPick: '', spread: 0, attempted: false, hit: false, upsetPts: 0 });
  add({ year: 2026, week: 2, teamName: 'Renamed Crew', upsetPick: 'New Dog', spread: 22, attempted: true, hit: true, upsetPts: 22 });
  const nc = env.ss.getSheetByName('NameClaims'); const nch = nc._data[0];
  nc.appendRow(nch.map(h => ({ claimId: 'c1', playerId: 'p3', claimedTeamName: 'OLD NAME', status: 'approved' })[h] ?? ''));
  env.ctx.invalidateSheetCache('UpsetHistory');
  let r = env.call('getAllTimeLeaderboard');
  ok(r.ok, r.error); ok(r.upsetHall, 'upsetHall returned');
  eq(r.upsetHall.biggest.map(x => [x.pts, x.team, x.teamName, x.playerId]), [
    [40, 'Huge', 'TEAM3', 'p3'],          // active player, 2017 hit
    [33, 'Kept', 'LEFTER', 'p5'],         // played in 2026 then left: stays, even a 2018 hit
    [30, 'Middle', 'TEAM3', 'p3'],        // old name claimed by an active player
    [22, 'New Dog', 'Renamed Crew', ''],  // a 2026 team name no longer on anyone: stays
    [20, 'Old Dog', 'TEAM2', 'p2']
  ], 'GONE (left before 2026) and the unclaimed Ghost Team are left out');
  eq(r.upsetHall.hitRate.map(x => [x.playerId, x.attempts, x.hits, x.pct]), [['p2', 20, 1, 5]], 'min 20 attempts; GONE excluded');
  ok(Array.isArray(r.leaderboard), 'leaderboard unchanged');
  // a current player claims the old Ghost Team name -> it comes back, under their name
  nc.appendRow(nch.map(h => ({ claimId: 'c2', playerId: 'p2', claimedTeamName: 'GHOST TEAM', status: 'approved' })[h] ?? ''));
  env.ctx._sheetDataCache = {};
  r = env.call('getAllTimeLeaderboard');
  ok(r.upsetHall.biggest.some(x => x.team === 'Spooky' && x.teamName === 'TEAM2' && x.playerId === 'p2'), 'restored by the claim');
  ok(!r.upsetHall.biggest.some(x => x.team === 'Long Gone'), 'GONE still out');
});

test('Upset Hall of Fame: opponent + final score (one-time fill, shared by everyone who hit the game) and ties at 10th', () => {
  const env = loadBackend(); seedLeague(env);
  const uh = env.ss.getSheetByName('UpsetHistory');
  env.ctx.reconcileHeaders(uh, env.ctx.UPSET_HISTORY_COLUMNS);
  const uhh = uh._data[0];
  const add = o => uh.appendRow(uhh.map(h => o[h] ?? ''));
  add({ year: 2021, week: 11, teamName: 'TEAM2', upsetPick: 'Kansas', spread: 29.5, attempted: true, hit: true, upsetPts: 29.5 });
  add({ year: 2020, week: 14, teamName: 'TEAM2', upsetPick: 'LSU', spread: 24, attempted: true, hit: true, upsetPts: 24 });
  add({ year: 2020, week: 14, teamName: 'TEAM3', upsetPick: 'LSU', spread: 24, attempted: true, hit: true, upsetPts: 24 });
  for (let w = 1; w <= 9; w++) add({ year: 2019, week: w, teamName: w % 2 ? 'TEAM2' : 'TEAM3', upsetPick: 'Dog ' + w, spread: 10, attempted: true, hit: true, upsetPts: 10 });
  const msg = env.ctx.fillUpsetHallGames();
  eq(msg, 'Filled opponent + score on 3 UpsetHistory row(s).', 'Kansas 2021 + both LSU 2020 rows');
  const r = env.call('getAllTimeLeaderboard');
  const b = r.upsetHall.biggest;
  eq([b[0].team, b[0].opponent, b[0].dogScore, b[0].oppScore], ['Kansas', 'Texas', 57, 56]);
  ok(b.filter(x => x.team === 'LSU').every(x => x.opponent === 'Florida' && x.dogScore === 37 && x.oppScore === 34), 'both LSU hitters get the game');
  eq(b.length, 12, 'the 9 hits tied at +10 for 10th all stay (3 + 9)');
  ok(b.filter(x => x.team.indexOf('Dog') === 0).every(x => x.opponent === '' && x.dogScore === null), 'unknown games show no opponent');
  eq(env.ctx.fillUpsetHallGames(), 'Filled opponent + score on 0 UpsetHistory row(s).', 'a second run changes nothing');
});

test('week wrap-up records who each Upset Special played and the final score', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' }));
  finishWeek(env, kickoff, 2); // Dog U (away) 24, Fav U 10
  env.ctx._sheetDataCache = {};
  env.ctx.checkGameFinalNotifications();
  const row = rowsOf(env, 'UpsetHistory').find(x => x.teamName === 'TEAM2');
  eq([row.upsetPick, row.opponent, row.dogScore, row.oppScore], ['Dog U', 'Fav U', 24, 10]);
  eq(rowsOf(env, 'UpsetHistory').find(x => x.teamName === 'TEAM3').opponent, '', 'no Upset Special, no opponent');
  const hall = env.call('getAllTimeLeaderboard').upsetHall.biggest;
  eq([hall[0].team, hall[0].opponent, hall[0].dogScore, hall[0].oppScore], ['Dog U', 'Fav U', 24, 10]);
});

test('keepWarm hourly check: unchanged data keeps the caches and the Worker copies; a change replaces both and signals once', () => {
  const env = loadBackend(); seedLeague(env); enableFrontDoor(env);
  env.ctx.installSheetChangeTrigger();
  env.ctx.keepWarm(); // cold -> builds both caches
  const old = () => env.cache.put('appState_v3_builtAt', String(Date.now() - 61 * 60000));
  const gens = () => [env.cache.get('appStateGen'), env.cache.get('picksBundleGen')];
  let n = staleSignals().length, g = gens();
  // hour passes, nothing changed
  old(); env.ctx._sheetDataCache = {};
  env.ctx.keepWarm();
  eq(staleSignals().length - n, 0, 'no stale signal when nothing changed');
  eq(gens(), g, 'no generation bump');
  ok(Number(env.cache.get('appState_v3_builtAt')) > Date.now() - 60000, 'build time renewed (next check in an hour)');
  ok(env.cache.get('appState_v3_n') && env.cache.get('picksBundle_v2_n'), 'both caches still there');
  const reads = countSheetReads(env); env.ctx._sheetDataCache = {};
  env.ctx.keepWarm();
  eq(reads.Picks, undefined, 'next run is a plain cache hit again');
  // a raw script write to Games (bypassing the helpers) -> picked up within the hour
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i && row[h.indexOf('gameId')] === 'g3') row[h.indexOf('spread')] = 9; });
  old(); env.ctx._sheetDataCache = {};
  env.ctx.keepWarm();
  eq(staleSignals().length - n, 1, 'one signal for the change');
  ok(gens()[0] !== g[0], 'generation bumped');
  eq(env.call('getState').games.find(x => x.gameId === 'g3').spread, 9, 'new data served');
  // a raw write to Picks only is caught too
  n = staleSignals().length;
  const pk = env.ss.getSheetByName('Picks'); const ph = pk._data[0];
  pk.appendRow(ph.map(c => ({ week: 1, playerId: 'p3', gameId: 'g2', pickedTeam: 'Home2', isUpset: false })[c] ?? ''));
  old(); env.ctx._sheetDataCache = {};
  env.ctx.keepWarm();
  eq(staleSignals().length - n, 1);
  eq(env.call('getState', { compact: 1 }).picksCompact.r.length, 1);
});

// ---------------------------------------------------------------- admin's week (S-026..S-028)
test('ESPN day copies: a search reuses a fresh copy (no ESPN call); scores/snapshot callers always fetch live', () => {
  const env = loadBackend(); seedLeague(env);
  espnEvents = [mkEvent('1', 'Dog U', 'Fav U', { odds: 'FAV -7' })];
  let before = counters.fetchAll;
  const first = env.ctx.fetchEspnScoreboardRange('20260901', '20260902', { maxAgeSec: 600 });
  eq(counters.fetchAll - before, 1, 'cold copy -> one fetchAll');
  espnEvents = [mkEvent('1', 'Dog U', 'Fav U', { odds: 'FAV -10' })];
  before = counters.fetchAll;
  const again = env.ctx.fetchEspnScoreboardRange('20260901', '20260902', { maxAgeSec: 600 });
  eq(counters.fetchAll - before, 0, 'fresh copy -> no ESPN call');
  const line = ev => { const c = ev.competitions[0]; return env.ctx.extractEspnLine(ev, c, c.competitors.find(x => x.homeAway === 'home'), c.competitors.find(x => x.homeAway === 'away')); };
  eq(line(again[0]).favorite, line(first[0]).favorite, 'slim copy gives the same favorite');
  eq(line(again[0]).spread, 7);
  eq(line(again[0]).homeLogo, 'https://x/Fav U.png', 'logo survives slimming');
  before = counters.fetchAll;
  const live = env.ctx.fetchEspnScoreboardRange('20260901', '20260902');
  eq(counters.fetchAll - before, 1, 'no maxAgeSec -> live');
  eq(line(live[0]).spread, 10);
  // a copy older than maxAgeSec is not used
  const k = 'espnDay2_20260901'; const v = JSON.parse(env.cache.get(k)); v.at = Date.now() - 700000; env.cache.put(k, JSON.stringify(v));
  before = counters.fetchAll;
  env.ctx.fetchEspnScoreboardRange('20260901', '20260901', { maxAgeSec: 600 });
  eq(counters.fetchAll - before, 1, 'old copy -> refetch');
});

test('Upset Special search: 2nd search within 10 min makes no ESPN call and still shows today\'s line', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  espnEvents = [mkEvent('E100', 'Dog U', 'Fav U', { date: kickoff, odds: 'FAV -10' })];
  const a = env.call('searchSnapshotGames', { week: 1, query: 'dog' });
  ok(a.ok, a.error); eq(a.results.length, 1); eq(a.results[0].spread, 14, 'frozen line'); eq(a.results[0].currentSpread, 10);
  const before = counters.fetchAll;
  const b = env.call('searchSnapshotGames', { week: 1, query: 'fav' });
  eq(counters.fetchAll - before, 0, 'no ESPN fetch'); eq(b.results[0].currentSpread, 10);
});

test('slate submitted -> one push to admins only (tag slate-w<week>, opens Admin); picker assignment pushes the picker', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  env.call('adminAssignPicker', { adminId: 'p1', week: 2, playerId: 'p3' });
  let ps = pushes();
  ok(ps.length > 0, 'picker push sent');
  ok(ps.every(m => m.data.tag === 'picker-w2' && /view=slate/.test(m.data.url)), 'picker push tag/url');
  ok(ps.every(m => /^tok2/.test(m.token)), 'only the picker (p3 = row 2) gets it: ' + ps.map(m => m.token));
  const n = pushes().length;
  const r = env.call('submitSlate', { week: 2, games: [{ awayTeam: 'X', homeTeam: 'Y', espnEventId: 'E100' }], playerId: 'p3' });
  ok(r.ok, r.error);
  ps = pushes().slice(n);
  ok(ps.length > 0, 'admins pushed');
  ok(ps.every(m => /^tok0/.test(m.token)), 'admin p1 (row 0) only: ' + ps.map(m => m.token));
  ok(ps.every(m => m.data.tag === 'slate-w2' && /view=admin/.test(m.data.url)), 'slate push tag/url');
});

test('slate push failure never fails the slate save', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  env.props.FCM_SERVICE_ACCOUNT_JSON = '{not json';
  const r = env.call('submitSlate', { week: 2, games: [{ awayTeam: 'X', homeTeam: 'Y', espnEventId: 'E100' }], playerId: 'p1' });
  ok(r.ok, r.error);
});

function seedClaims(env, rows) {
  const nc = env.ss.getSheetByName('NameClaims'); const nh = nc._data[0];
  rows.forEach(c => nc.appendRow(nh.map(h => c[h] ?? '')));
  env.ss.getSheetByName('CareerHistory').appendRow(['', '', 'OLD TIMERS', 2018, 50]);
  env.ctx._sheetDataCache = {}; env.ctx.invalidateStateCache();
}

test('name claims: approving one of two claims for the same name rejects the other; a taken name cannot be approved again', () => {
  const env = loadBackend(); seedLeague(env);
  seedClaims(env, [
    { claimId: 'c1', playerId: 'p2', claimedTeamName: 'OLD TIMERS', status: 'pending' },
    { claimId: 'c2', playerId: 'p3', claimedTeamName: 'old timers ', status: 'pending' }
  ]);
  const list = env.call('adminGetNameClaims', { adminId: 'p1' }).claims;
  eq(list.map(c => c.competing), [1, 1], 'each sees the competing claim');
  eq(env.call('getState').pendingNameClaims, 2, 'pending count in state');
  ok(env.call('adminReviewNameClaim', { adminId: 'p1', claimId: 'c1', decision: 'approved' }).ok);
  eq(rowsOf(env, 'NameClaims').map(c => c.status), ['approved', 'rejected'], 'competing claim closed');
  eq(rowsOf(env, 'CareerHistory').find(r => r.teamName === 'OLD TIMERS').playerId, 'p2');
  eq(env.call('getState').pendingNameClaims, 0, 'count drops after review');
  // a later claim for the same name by someone else is refused at submit and at approve
  eq(env.call('submitNameClaim', { playerId: 'p3', claimedTeamName: 'Old Timers' }).ok, false, 'submit refused');
  seedClaims(env, [{ claimId: 'c3', playerId: 'p3', claimedTeamName: 'OLD TIMERS', status: 'pending' }]);
  ok(env.call('adminGetNameClaims', { adminId: 'p1' }).claims.find(c => c.claimId === 'c3').taken, 'flagged as taken');
  const r = env.call('adminReviewNameClaim', { adminId: 'p1', claimId: 'c3', decision: 'approved' });
  eq(r.ok, false, 'second approval refused');
  eq(rowsOf(env, 'CareerHistory').find(r => r.teamName === 'OLD TIMERS').playerId, 'p2', 'history NOT relinked');
});

test('name claim submitted -> admins get a push opening Admin -> Name Claims; no hidden admin_alert row', () => {
  const env = loadBackend(); seedLeague(env); enablePush(env);
  const msgsBefore = rowsOf(env, 'Messages').length;
  const n = pushes().length;
  const r = env.call('submitNameClaim', { playerId: 'p2', claimedTeamName: 'Old Timers' });
  ok(r.ok, r.error);
  const ps = pushes().slice(n);
  ok(ps.length > 0 && ps.every(m => /^tok0/.test(m.token)), 'admins only');
  ok(ps.every(m => m.data.tag === 'claim' && /view=admin&atab=nameclaims/.test(m.data.url)), 'tag/url');
  eq(rowsOf(env, 'Messages').length, msgsBefore, 'no admin_alert row');
  eq(env.call('getState').pendingNameClaims, 1);
});

test('approving a claim relinks UpsetHistory in one column write and refreshes the Trophy Room index', () => {
  const env = loadBackend(); seedLeague(env);
  const uh = env.ss.getSheetByName('UpsetHistory'); uh._data[0].push('playerId'); const uhh = uh._data[0]; // the real tab has a playerId column
  uh.appendRow(uhh.map(h => ({ teamName: 'OLD TIMERS', year: 2018, week: 3 })[h] ?? ''));
  uh.appendRow(uhh.map(h => ({ teamName: 'SOMEONE', year: 2018, week: 3, playerId: 'x' })[h] ?? ''));
  seedClaims(env, [{ claimId: 'c1', playerId: 'p2', claimedTeamName: 'OLD TIMERS', status: 'pending' }]);
  let busted = 0; const orig = env.ctx.invalidateUpsetHistoryIndex_; env.ctx.invalidateUpsetHistoryIndex_ = () => { busted++; return orig(); };
  let setValueCalls = 0; const gr = uh.getRange;
  uh.getRange = (...a) => { const r = gr(...a); const sv = r.setValue; r.setValue = v => { setValueCalls++; return sv(v); }; return r; };
  ok(env.call('adminReviewNameClaim', { adminId: 'p1', claimId: 'c1', decision: 'approved' }).ok);
  eq(setValueCalls, 0, 'no per-cell writes');
  const rows = rowsOf(env, 'UpsetHistory');
  eq(rows.map(r => r.playerId), ['p2', 'x']);
  ok(busted > 0, 'UpsetHistory index busted');
});

// ---------------------------------------------------------------- v25: lean reads (2026-10-06)
test('Trophy Room: history tabs come from one shared cached copy; same answers; bio email never sent; writes and hand edits show at once', () => {
  const env = loadBackend(); seedLeague(env);
  const add = (name, o) => { const s = env.ss.getSheetByName(name); s.appendRow(s._data[0].map(h => o[h] ?? '')); };
  add('SeasonTrophies', { playerId: 'p2', teamName: 'TEAM2', year: 2021, position: 2, points: 90 });
  add('SeasonTrophies', { playerId: 'p2', teamName: 'TEAM2', year: 2019, position: 1, points: 99 });
  add('SeasonTrophies', { playerId: 'p3', teamName: 'TEAM3', year: 2019, position: 2, points: 95 });
  add('BowlWinners', { playerId: 'p2', name: 'Pat Two', teamName: 'TEAM2', year: 2022, position: 3, points: 12 });
  add('PerfectWeeks', { playerId: 'p2', teamName: 'TEAM2', week: 4, year: 2020, totalGames: 10 });
  add('PerfectWeeks', { playerId: 'p3', teamName: 'TEAM3', week: 5, year: 2020, totalGames: 10 });
  add('NameClaims', { claimId: 'c1', playerId: 'p2', claimedTeamName: 'OLD TWO', status: 'approved' });
  add('NameClaims', { claimId: 'c2', playerId: 'p2', claimedTeamName: 'NOPE', status: 'pending' });
  add('Bios', { playerId: 'p2', teamName: 'TEAM2', hometown: 'Richmond', email: 'secret@example.com', bioText: 'hi' });
  const uh = env.ss.getSheetByName('UpsetHistory'); const uhh = uh._data[0];
  uh.appendRow(uhh.map(h => ({ year: 2018, week: 2, teamName: 'OLD TWO', upsetPick: 'Claimed Dog', spread: 9, attempted: true, hit: true, upsetPts: 9 })[h] ?? ''));
  uh.appendRow(uhh.map(h => ({ year: 2018, week: 2, teamName: 'NOPE', upsetPick: 'Not Mine', spread: 30, attempted: true, hit: true, upsetPts: 30 })[h] ?? ''));
  env.ctx._sheetDataCache = {}; env.ctx.invalidateStateCache(); env.ctx.invalidateUpsetHistoryIndex_();
  const room = id => { env.cache.remove('trophy_v5_' + id); env.ctx._sheetDataCache = {}; return env.call('getTrophyRoom', { playerId: id }); };
  let t = room('p2');
  ok(t.ok, t.error);
  eq(t.trophies, [{ year: 2019, position: 1, points: 99 }, { year: 2021, position: 2, points: 90 }]);
  eq(t.champYears, [2019]);
  eq(t.bowlTrophies, [{ year: 2022, position: 3, points: 12, type: 'bowl' }]);
  eq(t.perfectWeeks, [{ week: 4, year: 2020, games: 10 }]);
  eq(t.leaguePerfectCount, 2);
  eq([t.upsetHits, t.biggestUpset && t.biggestUpset.team], [1, 'Claimed Dog'], 'approved claim counted, pending one not');
  eq([t.bio.hometown, t.bio.bioText], ['Richmond', 'hi']);
  ok(!('email' in t.bio) && !('_row' in t.bio), 'bio email is not sent to whoever opens the Trophy Room');
  // another player's visit reads none of those tabs again
  const reads = countSheetReads(env);
  t = room('p3');
  eq(t.trophies, [{ year: 2019, position: 2, points: 95 }]);
  eq([t.bio, t.bowlTrophies, t.perfectWeeks.length], [null, [], 1]);
  eq(['SeasonTrophies', 'BowlWinners', 'PerfectWeeks', 'NameClaims', 'Bios'].map(n => reads[n]), [undefined, undefined, undefined, undefined, undefined], JSON.stringify(reads));
  // saveBio (router) shows at once
  ok(env.call('saveBio', { playerId: 'p2', hometown: 'Norfolk' }).ok);
  eq(env.call('getTrophyRoom', { playerId: 'p2' }).bio.hometown, 'Norfolk');
  // a hand edit (onSheetChange) shows at once
  add('SeasonTrophies', { playerId: 'p3', teamName: 'TEAM3', year: 2023, position: 1, points: 101 });
  env.ctx.onSheetChange({ changeType: 'EDIT' });
  eq(room('p3').champYears, [2023]);
  // the week wrap-up's perfect-week archive also busts it (archivePerfectWeeks_ -> invalidateTrophyTables_)
  add('PerfectWeeks', { playerId: 'p3', teamName: 'TEAM3', week: 6, year: 2026, totalGames: 10 });
  env.ctx.invalidateTrophyTables_();
  eq(room('p3').perfectWeeks.length, 2);
});

test('admin checks and the all-time leaderboard use the cached player list, not the avatar-heavy Players tab', () => {
  const env = loadBackend(); seedLeague(env);
  env.ss.getSheetByName('PerfectWeeks').appendRow(['p2', 'TEAM2', 3, 2025, 10]);
  env.ss.getSheetByName('CareerHistory').appendRow(['p2', 'Pat Two', 'TEAM2', 2025, 120]);
  env.ctx.invalidateStateCache(); env.ctx.invalidateCareerHistoryCache();
  env.call('getState'); // the app / keepWarm has the state cached
  const reads = countSheetReads(env);
  env.ctx._sheetDataCache = {};
  env.ctx.requireAdmin({ adminId: 'p1' });
  let threw = false; try { env.ctx.requireAdmin({ adminId: 'p2' }); } catch (e) { threw = /Admin access/.test(e.message); }
  ok(threw, 'non-admin still refused');
  const lb = env.call('getAllTimeLeaderboard');
  ok(lb.ok, lb.error);
  const me = lb.leaderboard.find(r => r.playerId === 'p2');
  eq([me && me.teamName, me && me.perfectWeeks.length, me && me.seasons], ['TEAM2', 1, 1]);
  eq(reads.Players, undefined, JSON.stringify(reads));
  // demoting an admin by hand takes effect at once (manual edit busts the cached list)
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  pl._data.forEach((row, i) => { if (i && row[h.indexOf('id')] === 'p1') row[h.indexOf('isAdmin')] = false; });
  env.ctx.onSheetChange({ changeType: 'EDIT' });
  env.ctx._sheetDataCache = {};
  threw = false; try { env.ctx.requireAdmin({ adminId: 'p1' }); } catch (e) { threw = true; }
  ok(threw, 'demoted admin refused');
  // nothing cached at all -> falls back to the sheet
  env.ctx.invalidateStateCache(); env.ctx._sheetDataCache = {};
  pl._data.forEach((row, i) => { if (i && row[h.indexOf('id')] === 'p1') row[h.indexOf('isAdmin')] = true; });
  env.ctx.requireAdmin({ adminId: 'p1' });
});

test('chat cache: kept 10 min when hand edits are watched (30s otherwise); posts, deletes and hand edits show at once; a read racing a post never caches the old list', () => {
  const env = loadBackend(); seedLeague(env);
  const ttls = {}; const put = env.cache.put;
  env.cache.put = (k, v, ttl) => { ttls[k] = ttl; return put(k, v, ttl); };
  env.call('getMessages', { type: 'general' });
  eq(ttls.chat_general_2026, 30, 'unwatched: as before');
  env.ctx.installSheetChangeTrigger();
  env.cache.remove('chat_general_2026');
  env.call('getMessages', { type: 'general' });
  eq(ttls.chat_general_2026, 600, 'watched: 10 min');
  const r = env.call('postMessage', { playerId: 'p2', type: 'general', message: 'first' });
  ok(r.ok, r.error);
  eq(env.call('getMessages', { type: 'general' }).messages.map(m => m.message), ['first'], 'post visible at once');
  ok(env.call('deleteMessage', { adminId: 'p1', messageId: r.messageId }).ok);
  eq(env.call('getMessages', { type: 'general' }).messages.length, 0, 'delete visible at once');
  ok(env.call('postMessage', { playerId: 'p2', type: 'general', message: 'second' }).ok);
  eq(env.call('getMessages', { type: 'general' }).messages.length, 1);
  // the commissioner deletes the row by hand in the Sheet
  const ms = env.ss.getSheetByName('Messages'); ms._data.splice(1, 1);
  env.ctx.onSheetChange({ changeType: 'REMOVE_ROW' });
  env.ctx._sheetDataCache = {};
  eq(env.call('getMessages', { type: 'general' }).messages.length, 0, 'hand delete visible at once');
  // a read whose sheet read happens before a post lands must not cache its (old) list
  env.cache.remove('chat_general_2026');
  const orig = env.ctx.sheetToObjects;
  env.ctx.sheetToObjects = function(name) { const rows = orig(name); if (name === 'Messages') env.ctx.invalidateChatCache_(2026); return rows; };
  env.ctx._sheetDataCache = {};
  env.ctx.apiGetMessages({ type: 'general' });
  env.ctx.sheetToObjects = orig;
  eq(env.cache.get('chat_general_2026'), null, 'racing read not cached');
});

// ---------------------------------------------------------------- v26: own staleness (S-045) + week-final push (S-046)
test('front door: the signal names what changed -- picks/scores "state", chat "chat", bios/finals "trophy"; admin writes and hand edits everything', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enableFrontDoor(env);
  const last = () => JSON.parse(staleSignals()[staleSignals().length - 1].opts.payload);
  let n = staleSignals().length;
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' })).ok);
  eq(last().parts, ['state'], 'pick save');
  ok(env.call('postMessage', { playerId: 'p2', type: 'general', message: 'hi' }).ok);
  eq(last().parts, ['chat'], 'chat post: getState copies stay');
  env.call('getState');
  const stateGen = env.ctx.stateCacheGen_(env.cache);
  ok(env.call('saveBio', { playerId: 'p2', hometown: 'Norfolk' }).ok);
  eq(last().parts, ['trophy'], 'bio save');
  eq(env.ctx.stateCacheGen_(env.cache), stateGen, 'a bio save no longer busts everyone\'s getState');
  ok(env.call('adminOverrideLine', { adminId: 'p1', gameId: 'g1', favorite: 'Away1', spread: 7 }).ok);
  eq(last().parts, ['state', 'chat', 'trophy'], 'admin write');
  env.ctx.onSheetChange({});
  eq([last().parts, last().scope], [['state', 'chat', 'trophy', 'history'], 'history'], 'hand edit');
  // live scores: 'state' only while games are going; + 'trophy' when one goes final
  env.ctx.invalidateStateCache(); // (state for the live-games check)
  n = staleSignals().length;
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, homeScore: 7, awayScore: 3 }));
  setGamesKickoff(env, new Date(Date.now() - 3600000).toISOString());
  env.props.lastAutoScoreFetch = '0';
  env.ctx.keepWarm();
  ok(staleSignals().length > n);
  eq(last().parts, ['state'], 'live score, nothing final');
  espnEvents[0] = mkEvent('E1', 'Away1', 'Home1', { date: kickoff, final: true, homeScore: 30, awayScore: 3 });
  env.props.lastAutoScoreFetch = '0';
  env.ctx._sheetDataCache = {};
  env.ctx.keepWarm();
  eq(last().parts, ['state', 'trophy'], 'a game went final');
});
function setGamesKickoff(env, iso) {
  const gs = env.ss.getSheetByName('Games'); const h = gs._data[0];
  gs._data.forEach((row, i) => { if (i) row[h.indexOf('kickoff')] = iso; });
  env.ctx._sheetDataCache = {}; env.ctx.invalidateStateCache();
}

test('Trophy Room: pick saves and live scores no longer rebuild it (tables or answer); a bio save or a final does', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env);
  env.ctx.installSheetChangeTrigger();
  ok(env.call('getTrophyRoom', { playerId: 'p2' }).ok);
  let reads = countSheetReads(env);
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' })).ok);
  setGamesKickoff(env, new Date(Date.now() - 3600000).toISOString());
  espnEvents = [];
  for (let i = 1; i <= 10; i++) espnEvents.push(mkEvent('E' + i, 'Away' + i, 'Home' + i, { date: kickoff, homeScore: 7, awayScore: 3 }));
  env.props.lastAutoScoreFetch = '0';
  env.ctx.keepWarm();
  for (const k of Object.keys(reads)) delete reads[k];
  env.ctx._sheetDataCache = {};
  const t0 = env.call('getTrophyRoom', { playerId: 'p2' });
  ok(t0.ok, t0.error);
  eq(['SeasonTrophies', 'BowlWinners', 'PerfectWeeks', 'NameClaims', 'Bios', 'Players'].map(n => reads[n]), [undefined, undefined, undefined, undefined, undefined, undefined], 'answered from cache: ' + JSON.stringify(reads));
  // the Upset Special's game goes final (underdog Away1 wins) -> the answer is rebuilt, the tables are not
  espnEvents[0] = mkEvent('E1', 'Away1', 'Home1', { date: kickoff, final: true, homeScore: 3, awayScore: 30 });
  env.props.lastAutoScoreFetch = '0';
  env.ctx._sheetDataCache = {};
  env.ctx.keepWarm();
  for (const k of Object.keys(reads)) delete reads[k];
  env.ctx._sheetDataCache = {};
  const t1 = env.call('getTrophyRoom', { playerId: 'p2' });
  eq([t0.upsetHits, t1.upsetHits], [0, 1], 'the final shows at once');
  eq(reads.SeasonTrophies, undefined, 'tables kept');
  // a bio save shows at once
  ok(env.call('saveBio', { playerId: 'p2', hometown: 'Norfolk' }).ok);
  eq(env.call('getTrophyRoom', { playerId: 'p2' }).bio.hometown, 'Norfolk');
});

test('week-final push: everyone (not "Off") gets their own score + place; perfect weeks and Upset Special hits called out; "summary" also gets the scores', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  const pl = env.ss.getSheetByName('Players'); const h = pl._data[0];
  const pref = (id, v) => pl._data.forEach((row, i) => { if (i && row[h.indexOf('id')] === id) row[h.indexOf('scoreNotif')] = v; });
  pref('p1', 'off'); pref('p2', 'summary'); // p3 default 'each'
  env.ctx.invalidateStateCache();
  // p2: all favorites (cover by 10) + external Upset Special Dog U hits (+14) -> 24, perfect
  ok(env.call('submitPicks', picksPayload('p2', { espnEventId: 'E100', awayTeam: 'Dog U', homeTeam: 'Fav U', pickedTeam: 'Dog U' })).ok);
  // p3: all favorites but game 1 -> 9, Upset Special on Away2 (misses)
  const p3 = picksPayload('p3', { gameId: 'g2', pickedTeam: 'Away2' });
  p3.picks[0].pickedTeam = 'Away1';
  ok(env.call('submitPicks', p3).ok);
  finishWeek(env, kickoff, 10);
  env.ctx._sheetDataCache = {};
  const before = pushes().length;
  env.ctx.checkGameFinalNotifications();
  const wk = pushes().slice(before).filter(m => m.data.tag === 'summary-1');
  const forTok = t => wk.filter(m => m.token === t);
  eq(wk.length, 4, 'p2 + p3, two devices each; p1 is Off: ' + wk.map(m => m.token).join(','));
  ok(wk.every(m => m.notification.title === '📊 Week 1 is final' && /view=standings/.test(m.data.url)));
  const b2 = forTok('tok1a')[0].notification.body, b3 = forTok('tok2a')[0].notification.body;
  ok(/^🎯 PERFECT WEEK — 10\/10!/.test(b2), b2);
  ok(/You scored 24 \(10\/10 covered\) · 1st of 2\./.test(b2), b2);
  ok(/Your Upset Special hit: \+14/.test(b2) && /Top score of the week!/.test(b2), b2);
  ok(/Unofficial until results are posted/.test(b2), b2);
  ok(/Away1 20-30 Home1/.test(b2), '"summary" players also get the score list: ' + b2);
  ok(/You scored 9 \(9\/10 covered\) · 2nd of 2\. Top score: 24\./.test(b3), b3);
  ok(!/PERFECT|Upset Special hit|Away1 20-30/.test(b3), b3);
  // all scored exactly as the standings
  const st = env.call('getStandings').standings;
  eq([st.find(s => s.playerId === 'p2').points, st.find(s => s.playerId === 'p3').points], [24, 9]);
});

test('week-final push: ties share a place (T1) and a top score; a player with no picks gets the plain score list', () => {
  const env = loadBackend(); const { kickoff } = seedLeague(env); enablePush(env);
  ok(env.call('submitPicks', picksPayload('p2', { gameId: 'g1', pickedTeam: 'Away1' })).ok);
  ok(env.call('submitPicks', picksPayload('p3', { gameId: 'g2', pickedTeam: 'Away2' })).ok);
  finishWeek(env, kickoff, 10);
  env.ctx._sheetDataCache = {};
  const before = pushes().length;
  env.ctx.checkGameFinalNotifications();
  const wk = pushes().slice(before).filter(m => m.data.tag === 'summary-1');
  const body = t => wk.find(m => m.token === t).notification.body;
  ok(/T1st of 2\. You share the top score!/.test(body('tok1a')), body('tok1a'));
  ok(/T1st of 2/.test(body('tok2a')), body('tok2a'));
  const p1 = body('tok0a'); // the admin made no picks
  ok(!/You scored/.test(p1) && /Away1 20-30 Home1/.test(p1), p1);
});

// ---------------------------------------------------------------- report
let failed = 0;
results.forEach(([pass, name, err]) => {
  console.log((pass ? '  PASS  ' : '  FAIL  ') + name + (err ? '\n    ' + err : ''));
  if (!pass) failed++;
});
console.log('\n' + (results.length - failed) + '/' + results.length + ' passed');
process.exit(failed ? 1 : 0);
