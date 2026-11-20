// Builds tools/.harness/index.html: a copy of index.html with a fake backend injected
// at the top of <head>, so the real frontend can be exercised in a browser without
// touching the live league. The fake counts every API call in window.__apiCalls.
//
// Usage: node tools/make-frontend-harness.js   then open tools/.harness/index.html
// Query params: ?session=1 (log in as a fake player), ?fail=1 (backend always errors),
//               ?delay=ms (simulate a slow backend),
//               ?final=1 (week 1 is over: final scores + picks, 2-way tie for top score),
//               ?unposted=1 (week 1 board not posted yet; two games are missing a kickoff / spread)
//               ?picker=1 (you are week 1's picker, no slate yet; every getState changes
//                          another player's picks, like a busy week in the background)
//               ?msgs=N (N General chat messages + a commissioner post; window.__chat holds them)
//               ?postfail=1 (chat sends fail)
//               ?trophyfail=1 (getTrophyRoom gets Google's error page; every other call works)
//               ?claims=1 (name claims: two players claiming one name + a claim for a name already taken)
//               ?upsetstarted=1 (your saved Upset Special is a searched game that already kicked off;
//                                the board is still open). searchSnapshotGames answers from a fake
//                                14-game snapshot (window.__apiCalls shows how often it is asked).
// Admin writes that matter for the Pot tab (adminTogglePaid, adminLedgerEntry, adminLedgerBatch)
// update the fake state, so the next getState shows them.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const outDir = path.join(__dirname, '.harness');
fs.mkdirSync(outDir, { recursive: true });

const mock = `<script>
(function(){
  var qs = new URLSearchParams(location.search);
  var delay = Number(qs.get('delay') || 150);
  window.__apiCalls = [];
  if (qs.get('session') === '1' && !localStorage.getItem('usl_player')) {
    localStorage.setItem('usl_player', JSON.stringify({ id: 'p1', name: 'Test Admin', teamName: 'TESTERS', isAdmin: true, active: true }));
  }
  var kickoff = new Date(Date.now() + 2 * 86400000).toISOString();
  var games = [];
  for (var i = 1; i <= 10; i++) games.push({ week: 1, gameId: 'g' + i, espnEventId: 'E' + i, awayTeam: 'Away ' + i, homeTeam: 'Home ' + i, favorite: 'Home ' + i, spread: 3.5, source: 'espn', kickoff: kickoff, locked: true, isFinal: false, finalAwayScore: '', finalHomeScore: '' });
  var picks = [];
  if (qs.get('final') === '1') {
    kickoff = new Date(Date.now() - 2 * 86400000).toISOString();
    games.forEach(function(g, i) { g.kickoff = kickoff; g.isFinal = true; g.finalHomeScore = 30; g.finalAwayScore = 20; }); // home covers 3.5 everywhere
    // p1 and p2: every home team (10/10, perfect) + a missed upset -> tied at 10 pts. p3: 6 picks -> 6 pts.
    ['p1', 'p2'].forEach(function(pid) {
      games.forEach(function(g) { picks.push({ week: 1, playerId: pid, gameId: g.gameId, pickedTeam: g.homeTeam, isUpset: false }); });
      picks.push({ week: 1, playerId: pid, gameId: 'g10', pickedTeam: 'Away 10', isUpset: true });
    });
    games.slice(0, 6).forEach(function(g) { picks.push({ week: 1, playerId: 'p3', gameId: g.gameId, pickedTeam: g.homeTeam, isUpset: false }); });
  }
  if (qs.get('unposted') === '1') { games.forEach(function(g) { g.locked = false; }); games[2].kickoff = ''; games[6].spread = ''; }
  // ?upsetstarted=1: your saved Upset Special is a searched Friday game that kicked off an hour
  // ago, while the board's games are still open (S-053: the Upset Special box shows it locked)
  if (qs.get('upsetstarted') === '1') {
    games.push({ week: 1, gameId: 'gx', espnEventId: 'EX', awayTeam: 'Early Dog', homeTeam: 'Early Fav', favorite: 'Early Fav', spread: 7, source: 'external', kickoff: new Date(Date.now() - 3600000).toISOString(), locked: true, isFinal: false, finalAwayScore: '', finalHomeScore: '' });
    picks.push({ week: 1, playerId: 'p1', gameId: 'gx', pickedTeam: 'Early Dog', isUpset: true, submittedAt: new Date(Date.now() - 86400000).toISOString() });
    picks.push({ week: 1, playerId: 'p1', gameId: 'g1', pickedTeam: 'Home 1', isUpset: false, submittedAt: new Date(Date.now() - 86400000).toISOString() });
  }
  // The week's frozen-line snapshot for the Upset Special search (searchSnapshotGames): 14
  // future games + one that already kicked off (left out, as the server does)
  var snapshot = [];
  for (var sn = 1; sn <= 14; sn++) snapshot.push({ espnEventId: 'N' + sn, awayTeam: (sn % 2 ? 'Road Dog ' : 'Visitor ') + sn, homeTeam: 'Big Fav ' + sn, favorite: 'Big Fav ' + sn, spread: 3 + sn, kickoff: new Date(Date.now() + (30 + sn) * 3600000).toISOString(), homeLogo: '', awayLogo: '', isSnapshotLine: true, currentFavorite: 'Big Fav ' + sn, currentSpread: sn === 3 ? 9.5 : 3 + sn });
  snapshot.push({ espnEventId: 'N0', awayTeam: 'Road Dog Started', homeTeam: 'Big Fav 0', favorite: 'Big Fav 0', spread: 4, kickoff: new Date(Date.now() - 3600000).toISOString(), homeLogo: '', awayLogo: '', isSnapshotLine: true });
  var state = { ok: true, players: [{ id: 'p1', name: 'Test Admin', teamName: 'TESTERS', isAdmin: true, active: true }, { id: 'p2', name: 'Pat', teamName: 'PATS', isAdmin: false, active: true }, { id: 'p3', name: 'Sam', teamName: 'SAMS', isAdmin: false, active: true }],
    season: [{ key: 'year', value: 2026 }, { key: 'currentWeek', value: 1 }, { key: 'leagueName', value: 'Upset Special League' }, { key: 'entryFee', value: 100 }, { key: 'weeklyPrize', value: 100 }],
    rotation: [{ week: 1, playerId: 'p2', status: qs.get('unposted') === '1' ? 'submitted' : 'posted', assignedAt: '' }], games: games, picks: picks, ledger: [], bowlGames: [], bowlPicks: [], bowlChampion: [], bowlLedger: [], snapshotCount: 0 };
  var picker = qs.get('picker') === '1';
  var slate = [];
  if (picker) {
    state.games = [];
    state.rotation = [{ week: 1, playerId: 'p1', status: 'assigned', assignedAt: '' }];
    var sat = new Date(); sat.setDate(sat.getDate() + ((6 - sat.getDay() + 7) % 7 || 7)); sat.setHours(15, 30, 0, 0);
    for (var s = 1; s <= 14; s++) slate.push({ espnEventId: 'S' + s, awayTeam: 'Road ' + s, homeTeam: 'Host ' + s, favorite: 'Host ' + s, spread: 2.5 + s, kickoff: sat.toISOString(), homeLogo: '', awayLogo: '', source: 'snapshot', hasSnapshot: true, started: false, statusDetail: '' });
  }
  // name claims: ?claims=1 -> PATS and SAMS both claim OLD TIMERS; SAMS also claims GONE BUT NOT, already approved for TESTERS
  var claims = [];
  if (qs.get('claims') === '1') {
    claims = [
      { claimId: 'c1', playerId: 'p2', playerName: 'Pat', currentTeamName: 'PATS', claimedTeamName: 'OLD TIMERS', reason: 'That was me 2018-2020', status: 'pending', submittedAt: new Date(Date.now() - 86400000).toISOString(), years: [2018, 2019, 2020], seasons: 3 },
      { claimId: 'c2', playerId: 'p3', playerName: 'Sam', currentTeamName: 'SAMS', claimedTeamName: 'OLD TIMERS', reason: '', status: 'pending', submittedAt: new Date().toISOString(), years: [2018, 2019, 2020], seasons: 3 },
      { claimId: 'c3', playerId: 'p3', playerName: 'Sam', currentTeamName: 'SAMS', claimedTeamName: 'GONE BUT NOT', reason: '', status: 'pending', submittedAt: new Date().toISOString(), years: [2017], seasons: 1 },
      { claimId: 'c4', playerId: 'p1', playerName: 'Test Admin', currentTeamName: 'TESTERS', claimedTeamName: 'GONE BUT NOT', reason: '', status: 'approved', submittedAt: new Date(Date.now() - 9 * 86400000).toISOString(), years: [2017], seasons: 1 }
    ];
  }
  function claimView() {
    return claims.map(function(c) {
      var others = claims.filter(function(o) { return o !== c && o.playerId !== c.playerId && o.claimedTeamName === c.claimedTeamName; });
      return Object.assign({}, c, { competing: others.filter(function(o) { return o.status === 'pending'; }).length, taken: others.some(function(o) { return o.status === 'approved'; }) });
    });
  }
  state.pendingNameClaims = claims.filter(function(c) { return c.status === 'pending'; }).length;
  var draft = null;
  // chat: ?msgs=N seeds N General messages from other players + one commissioner post;
  // postMessage appends (and fails with ?postfail=1)
  var chat = { general: [], commissioner: [] };
  var nMsgs = Number(qs.get('msgs') || 0);
  for (var m = 0; m < nMsgs; m++) chat.general.push({ messageId: 'm' + m, type: 'general', playerId: m % 2 ? 'p2' : 'p3', teamName: m % 2 ? 'PATS' : 'SAMS', message: 'Message ' + m + ' about Saturday and that upset pick', postedAt: new Date(Date.now() - (nMsgs - m) * 60000).toISOString() });
  if (nMsgs) chat.commissioner.push({ messageId: 'c1', type: 'commissioner', playerId: 'p2', teamName: 'PATS', message: 'Payments are due before Week 6 kicks off', postedAt: new Date(Date.now() - 30000).toISOString() });
  window.__chat = chat;
  var hall = { minAttempts: 20,
    biggest: [{ playerId: 'p2', teamName: 'PATS', team: 'Huge Dog', spread: 29.5, pts: 29.5, year: 2021, week: 11, opponent: 'Big Favorite', dogScore: 57, oppScore: 56 },
      { playerId: 'p1', teamName: 'TESTERS', team: 'Middle Dog', spread: 24.5, pts: 24.5, year: 2023, week: 12, opponent: 'Home Fav', dogScore: 25, oppScore: 17 },
      { playerId: 'p2', teamName: 'PATS', team: 'Road Dog', spread: 24, pts: 24, year: 2016, week: 13, opponent: 'Rival', dogScore: 41, oppScore: 38 },
      { playerId: 'p3', teamName: 'SAMS', team: 'Road Dog', spread: 24, pts: 24, year: 2016, week: 13, opponent: 'Rival', dogScore: 41, oppScore: 38 },
      { playerId: 'p3', teamName: 'SAMS', team: 'Late Dog', spread: 23.5, pts: 23.5, year: 2023, week: 8, opponent: '', dogScore: null, oppScore: null },
      { playerId: 'p1', teamName: 'TESTERS', team: 'Tie Dog', spread: 21.5, pts: 21.5, year: 2022, week: 12, opponent: 'Vols', dogScore: 63, oppScore: 38 },
      { playerId: 'p2', teamName: 'PATS', team: 'Other Dog', spread: 21.5, pts: 21.5, year: 2023, week: 12, opponent: 'Tigers', dogScore: 31, oppScore: 10 }],
    hitRate: [{ playerId: 'p3', teamName: 'SAMS', attempts: 40, hits: 9, pct: 22.5, pts: 101 }, { playerId: 'p1', teamName: 'TESTERS', attempts: 22, hits: 3, pct: 13.6, pts: 41.5 }] };
  var realFetch = window.fetch.bind(window);
  window.fetch = function(url, opts) {
    if (String(url).indexOf('script.google.com') < 0 && String(url).indexOf('workers.dev') < 0) return realFetch(url, opts);
    var body = {}; try { body = JSON.parse(opts && opts.body || '{}'); } catch (e) {}
    window.__apiCalls.push({ action: body.action, t: Math.round(performance.now()) });
    return new Promise(function(resolve, reject) {
      setTimeout(function() {
        if (qs.get('fail') === '1') return resolve(new Response('<html>Service unavailable</html>', { status: 503 }));
        var data = { ok: true };
        if (body.action === 'getState') {
          if (picker) state.picks = state.picks.concat([{ week: 0, playerId: 'p3', gameId: 'x' + state.picks.length, pickedTeam: 'X', isUpset: false }]);
          data = state;
        }
        else if (body.action === 'getPickerSlateFromSnapshot') data = { ok: true, games: slate };
        else if (body.action === 'getCareerHistory') data = { ok: true, history: [] };
        else if (body.action === 'getAvatars') data = { ok: true, avatars: {} };
        else if (body.action === 'getMessages') data = { ok: true, messages: (chat[body.type || 'general'] || []).slice() };
        else if (body.action === 'postMessage') {
          if (qs.get('postfail') === '1') data = { ok: false, error: 'Fake send failure' };
          else {
            var msg = { messageId: 'msg_' + Date.now(), type: body.type, playerId: body.playerId, teamName: 'TESTERS', message: body.message, postedAt: new Date().toISOString() };
            (chat[body.type] = chat[body.type] || []).push(msg);
            data = { ok: true, messageId: msg.messageId, postedAt: msg.postedAt };
          }
        }
        else if (body.action === 'getAllTimeLeaderboard') data = { ok: true, leaderboard: [], upsetHall: hall };
        else if (body.action === 'getAllEspnScores') data = { ok: true, games: [] };
        else if (body.action === 'searchSnapshotGames') {
          var qy = String(body.query || '').toLowerCase().trim();
          data = { ok: true, results: snapshot.filter(function(r) {
            return new Date(r.kickoff).getTime() - 300000 > Date.now() && (body.listAll || r.awayTeam.toLowerCase().indexOf(qy) >= 0 || r.homeTeam.toLowerCase().indexOf(qy) >= 0);
          }) };
        }
        else if (body.action === 'getTrophyRoom') {
          // ?trophyfail=1: Google's error page for the Trophy Room only (the app shows a saved copy or "Try again")
          if (qs.get('trophyfail') === '1') return resolve(new Response('<html>Service unavailable</html>', { status: 503 }));
          var tp = state.players.find(function(p) { return p.id === body.playerId; }) || state.players[0];
          data = { ok: true, player: { id: tp.id, name: tp.name, teamName: tp.teamName, avatar: '', joinedSeason: 2019, memberSince: 2019 },
            trophies: [{ year: 2021, position: 1, points: 131 }, { year: 2023, position: 3, points: 118 }], bowlTrophies: [{ year: 2022, position: 2, points: 14, type: 'bowl' }],
            upsetAttempts: 40, upsetHits: 9, totalUpsetPts: 101.5, biggestUpset: { team: 'Dog U', spread: 21.5, year: 2024, week: 7 },
            perfectWeeks: [{ week: 4, year: 2020, games: 10 }], leaguePerfectCount: 12, champYears: [2021],
            bio: { hometown: 'Testville', favTeam: 'Dog U', strategy: 'Always take the points', funFact: 'Never missed a week' } };
        }
        else if (body.action === 'adminTogglePaid') state.players.forEach(function(p) { if (p.id === body.playerId) p.isPaid = body.isPaid; });
        else if (body.action === 'adminLedgerEntry') state.ledger.push({ playerId: body.playerId, season: 2026, type: body.type, amount: body.amount, note: body.note || '', date: new Date().toISOString() });
        else if (body.action === 'adminLedgerBatch') {
          (body.entries || []).forEach(function(e) { state.ledger.push({ playerId: e.playerId, season: 2026, type: e.type, amount: e.amount, note: e.note, date: new Date().toISOString() }); });
          data = { ok: true, recorded: (body.entries || []).length, skipped: 0 };
        }
        else if (body.action === 'adminGenerateResultsEmail') {
          draft = { ok: true, week: body.week, title: 'Week ' + body.week + ' Results', subtitle: 'Fake', bodyHtml: '<p>Fake recap</p>', verified: false, validationIssues: ['Fake issue'], attempts: 3, generatedAt: new Date().toISOString(), stats: { games: 10, players: 3, upsetHits: 0, perfectWeeks: 2 } };
          data = draft;
        }
        else if (body.action === 'adminGetNameClaims') data = { ok: true, claims: claimView() };
        else if (body.action === 'adminReviewNameClaim') {
          var cl = claims.filter(function(c) { return c.claimId === body.claimId; })[0];
          var view = claimView().filter(function(c) { return c.claimId === body.claimId; })[0];
          if (!cl || cl.status !== 'pending') data = { ok: false, error: 'Claim is not pending.' };
          else if (body.decision === 'approved' && view.taken) data = { ok: false, error: 'Already approved for another player.' };
          else {
            cl.status = body.decision;
            if (body.decision === 'approved') claims.forEach(function(o) { if (o !== cl && o.status === 'pending' && o.claimedTeamName === cl.claimedTeamName && o.playerId !== cl.playerId) o.status = 'rejected'; });
            state.pendingNameClaims = claims.filter(function(c) { return c.status === 'pending'; }).length;
            data = { ok: true, decision: body.decision };
          }
        }
        else if (body.action === 'adminGetResultsDraft') data = { ok: true, draft: draft && draft.week === body.week ? draft : null };
        else if (body.action === 'adminSendCustomEmail') {
          if (!body.testOnly && body.recapWeek != null) state.season.push({ key: 'recapSentWeeks', value: 'y2026:' + body.recapWeek });
          data = { ok: true, sent: 3, quotaLeft: 97 };
        }
        resolve(new Response(JSON.stringify(data), { status: 200 }));
      }, delay);
    });
  };
})();
</script>`;

let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
html = html.replace(/<head([^>]*)>/i, m => m + '\n' + mock);
fs.writeFileSync(path.join(outDir, 'index.html'), html);
console.log('Wrote ' + path.join(outDir, 'index.html'));
