# Upset Special League

College football pick'em PWA. Two parts with **two completely separate deploy paths**:

| Part | File | How it goes live |
|---|---|---|
| Frontend | `index.html` (single file, no build) | Commit + push to `main` (GitHub Desktop) → GitHub Pages serves it immediately |
| Backend | `backend/Code.gs` + `backend/Notifications.gs` (Google Apps Script bound to the league Google Sheet) | **Not deployed by git.** Paste each file into the same-named file in the Apps Script editor, save, then Deploy → Manage deployments → Edit (pencil) → Version: *New version* → Deploy. No clasp. |

Editing `backend/*.gs` locally does nothing to the live app until it is pasted and redeployed.
The `.gs` files here mirror the Apps Script project — keep them in sync. All files share ONE global
namespace: a function name defined in two files silently overrides (a test fails on duplicates).
The Apps Script project also holds one-time migration/test files that are deliberately NOT in this
public repo (they contain player names / Drive IDs). Never put credentials in `.gs` files — use
Script Properties (e.g. `FCM_SERVICE_ACCOUNT_JSON`).
Verify a backend deploy took effect: every API response carries `_version` (= `CODE_VERSION` in Code.gs); bump it on each backend change.
**Frontend version:** `VERSION` in index.html (shown in the app header). Bump it on EVERY change to index.html (v14.0 → v14.1 …) so the owner can tell whether a phone runs the latest.
**Line 1 of every `backend/*.gs` file is `// <CODE_VERSION>  (...)`** so the owner can see at a glance what's pasted in the editor. Update it in EVERY .gs file whenever CODE_VERSION changes (a backend test fails otherwise), and hand over all changed .gs files together.

## Cloudflare front door (`worker/`, docs/cloudflare-front-door-plan.md)
- The app's `CONFIG.API_URL` is the Worker `upset-special-api`. It passes everything to Apps Script (`CONFIG.APPS_SCRIPT_URL`) and retries/hedges PURE reads only. Writes are always sent exactly once.
- The busy reads (`COPY_RULES`: getState compact, standings, bowl standings, leaderboard, career history, chat, Trophy Room, the week's Upset Special search list `searchSnapshotGames` + `listAll` — the app filters it on the phone, us8) are answered from D1 copies.
  - **Stale when:** any write passes through the Worker, or Apps Script sends `frontDoorStale` (`sendFrontDoorStale_`, hooked into `invalidatePicksBundle_`, the chat/Trophy/UpsetHistory cache busts; Script Properties `FRONT_DOOR_URL` / `FRONT_DOOR_SECRET` = Worker secret `SYNC_SECRET`).
  - **Consequence:** any NEW cache or state in Code.gs that the app reads through a copied action must also call `markFrontDoorStale_(part)` when it changes.
  - **Parts (v26 / Worker us6):** the signal lists `parts` — `state` (getState, standings, leaderboard), `chat` (getMessages), `trophy` (getTrophyRoom), `history`. Each has its own Worker generation (`gen` / `cgen` / `tgen` / `hgen`), so pick saves and live scores keep chat + Trophy Room copies, and chat posts keep getState. Writes through the Worker bump per `SCOPED_WRITES` (postMessage/deleteMessage → chat, saveBio → trophy, submitPicks → state; every other write → all but history). A signal with no `parts` (old Apps Script) drops all but history.
  - Writes in `NO_BUMP_WRITES` (failure reports, help chat, recap draft) don't mark copies stale; each must be in `READ_ONLY_ACTIONS` (a test checks).
  - The career-history copy uses its own "history" generation. Only a signal with `scope: 'history'` drops it; `invalidateCareerHistoryCache` sets that. Any new CareerHistory write must call `invalidateCareerHistoryCache`.
  - When Google fails a copied read, the Worker answers with the last copy (≤30 min), marked `_asOf`. Refreshes within 2 min of a save send `afterWrite: 1` and never get one. The app shows "Data from 2:14 PM" when a refresh fails or only an older copy came back (`updateStaleStrip_`).
  - Worker per-day counts live in the D1 `daily` table; `/health` shows them and `runDiagnostics` reads them (`diagFrontDoor_`). Schema changes: `npx wrangler d1 execute upset-special --remote --file=worker/schema.sql` (safe to re-run).
- A new read-only action → add it to `PURE_READS` in `worker/src/index.js`. Never add a write; a test checks the list against Code.gs.
- Deploy the Worker: `npx wrangler deploy --config worker/wrangler.toml`. Kill switch: `SERVE_COPIES = "0"`. Full rollback: set `API_URL` back to `APPS_SCRIPT_URL`.
- Worker tests: `node --test worker/test/worker.test.js` (or `node tools/worker-tests.js`). `tools/diag.js` reads `_version` from Apps Script directly, not through the Worker.

## Helper scripts (pre-approved as `node tools/*` for automated sessions)
- `node tools/git.js <args>` — GitHub Desktop's git (git isn't on PATH); refuses `push`.
- `node tools/wt.js <YYYY-MM-DD> <script.js>` — run a tools/ script inside the weekly worktree `../UpsetSpecial-weekly-<date>`.
- `node tools/diag.js` — read-only fetch of the live nightly diagnostics summary (no player names).

## Checks (run before every deploy; CI runs them on push)
- `node tools/check-syntax.js` — parses every inline script in index.html + Code.gs, and fails on any `<button id=…>` / button `data-*` attribute that no code looks up (a dead button)
- `node tools/backend-tests.js` — runs Code.gs under Node against in-memory fakes of SpreadsheetApp/Cache/Lock/ESPN (never touches the real sheet). Add a test for every bug fix.
- `node tools/make-frontend-harness.js` then `node tools/serve-harness.js` → http://localhost:8765/?session=1 — the real frontend against a fake backend (`window.__apiCalls` counts requests; `&fail=1` simulates outages, `&delay=ms` slowness, `&final=1` a finished week with a tie + perfect weeks, `&unposted=1` an unposted board with missing fields, `&msgs=N` N chat messages + a commissioner post, `&postfail=1` failing chat sends, `&view=chat` a notification-style deep link).

## Performance rules (the Apps Script backend is the bottleneck)
- Never call `appendObject` / `updateRowByMatch` / `deleteRow` in a loop — use `appendObjects_`, `updateRowsByMatchBatch_`, `deleteRowsByMatch` (grouped) / `deleteRowsByMatchFast_`.
- Multiple HTTP calls → `UrlFetchApp.fetchAll` (`fetchEspnScoreboardRange`, `sendFcmBatch_`).
- Read-modify-write paths that can race (picks, defaults, slates) take `LockService.getScriptLock()`.
- The shared getState cache is invalidated by `handle()` after any action NOT in `READ_ONLY_ACTIONS`. New read-only endpoint → add it there.
- Script writes that bypass `handle()` (time triggers, editor-run fixes) must call `invalidateStateCache()` / `invalidateCareerHistoryCache()` themselves. Once `installSheetChangeTrigger()` has run, keepWarm only rebuilds the state when it was busted; once an hour it re-reads the sheets and replaces the state/picks caches (and signals the Worker) only if the data changed (`keepWarmSafetyNet_`). CareerHistory is cached 6h. So a raw script write that skips the helpers can take up to an hour to show -- call the invalidate functions instead.
- Keep web-app replies FAST as well as small: a run of ~15s+ also makes Google lose the reply (the app sees `No action.` or a Drive "Page Not Found" page). getState's picks/ledger/bowlPicks are cached (`getPicksBundle_`), busted by every helper write to those tabs (`invalidateSheetCache` / `appendObject`) and re-busted after flush (`releaseLock_`, end of `handle()`). Raw `sheet.getRange().setValues()` writes to Picks/Ledger/BowlPicks must call `invalidatePicksBundle_()`.
- The Trophy Room reads a cached per-team summary of UpsetHistory (`getUpsetHistoryIndex_`, up to 6h). Any script write to UpsetHistory must flush and then call `invalidateSheetCache('UpsetHistory')` (as `updateUpsetHistoryForWeek` does); after editor-run fixes, run `clearCareerCache()`.
- The Trophy Room's small tabs (SeasonTrophies, BowlWinners, PerfectWeeks, approved NameClaims, Bios) are one cached summary tied to its own generation (`getTrophyTables_` / `trophyTablesGen_`), not the state cache: a script write to them must call `invalidateTrophyTables_()` (admin writes through `handle()`, saveBio, the perfect-week archive, CareerHistory/UpsetHistory busts and hand edits already do). Each player's answer is cached under `trophyGen_`, which `invalidateTrophyResults_()` bumps — also when a game goes final (this season's Upset Special count). Bios never go out with `email`.
- Chat lists are cached 10 min once `installSheetChangeTrigger()` has run (30s otherwise): any script write to Messages must call `invalidateChatCache_(season)` (post/delete/onSheetChange do).
- Admin checks (`requireAdmin`) use the cached player list (`playersLite_`), not the Players tab.
- Keep web-app replies small: Google's web-app layer drops large replies (getState at ~440KB came back as `No action.`). getState sends picks packed (`compactPicks_` ↔ `unpackPicks()` in index.html) when the app asks with `compact: 1`; the plain form remains for old cached app versions. Don't add bulky fields to getState.
- The Players tab holds every base64 avatar. Code that only needs player fields (active, teamName, fcmToken, chatNotif…) or the season year uses `playersLite_()` / `seasonYearLite_()` (the cached state, sheet fallback); PINs and avatars still need `sheetToObjects(PLAYERS)`. Phones keep everyone's photos (`usl_avatars`) keyed by the state's per-player `avatarVer` (`avatarVer_`, same function in Code.gs and index.html) and fetch only changed ones via `getAvatars`.
- `submitPicks` reads only the saving player's Picks rows (`readPlayerPickRows_`) and overwrites them in place (`replacePlayerPickRows_`) inside the lock — never a whole-tab read there.
- New time-trigger entry points that write: wrap the body in `runWithOneStaleSignal_(fn)` (as keepWarm / checkGameFinalNotifications do) so the Worker gets one stale signal per run, not one per cache bust.
- Frontend: all callers share one in-flight `getState` (`refreshState`); background callers pass `{shared:true}`, post-write callers use the default. Don't add new `getState` calls per render.

## Push notifications
- Every push's `data` comes from `pushData_(type, tag, view, extra)`. A phone replaces a notification only when the tag matches, so each kind gets its own tag: chat = `'chat'`, commissioner = `'commissioner-<messageId>'`, reminders = `'reminder-w<week>'`, finals = `'final-<gameId>'`, week final = `'summary-<week>'`, upset alert = `'upset-<gameId>'`.
- Upset Alert (`checkUpsetAlerts_` / `upsetAlertLeads_` in Notifications.gs, run by the 5-min `checkGameFinalNotifications`): an underdog leading in the 4th quarter / OT pushes ONLY the players who picked it as their Upset Special (score pushes not `off`), once per game + team (Script Property `upset_alert_<year>_w<week>`). It reads the cached state, ESPN only via the shared `apiGetAllEspnScores` copy while a week game is live, and the Picks tab only for a new lead.
- App-side extras (index.html, no backend calls): the 4th-quarter glow (`upsetGlowKeys_` / `applyUpsetGlow_`, ESPN feed polled once a minute only while an upset game is live), CBS links (`cbsGameUrl_`, `CBS_TEAM_CODES`), the Home sweat board (`renderSweatBoard_`), Standings → 🚨 Upsets (`upsetSeasonStats_`, `fadedCrowdPicks_`) and ⚔️ Rivals (`rivalryStats_`). The results email's Shout-outs box (`weekShoutouts_` in Code.gs) uses the same Upset-of-the-Week / Faded-the-crowd rules — keep them in step.
- "Week N is final" (week wrap-up, `weekFinalResults_` / `weekFinalPushBody_` in Notifications.gs): every player whose `scoreNotif` isn't `off` gets their own score, place, perfect week / Upset Special hit, scored exactly like `computeRegularStandings`; `summary` players also get the score list. It is not a pick reminder. The `url` (`?view=<tab>`) is where a tap opens the app (read at boot, and by `openViewFromUrl_` when the service worker posts `OPEN_VIEW`).
- `sendFcmBatch_` removes tokens that FCM reports as 404 / `UNREGISTERED` (`removeDeadFcmTokens_`, which reads only the fcmToken column fresh). Per-day counts are kept in the Script Property `PUSH_STATS` and shown in the nightly diagnostics integrity rows.
- `firebase-messaging-sw.js` changes reach phones on the next service-worker update check (the app calls `reg.update()` at boot).

## League rules the code must keep
- The Upset Special locks 5 minutes before the week's FIRST board kickoff (app: `isUpsetSpecialLocked`, server: `isUpsetSpecialLockedServer_`). After that, only an unchanged re-send is accepted.
- Frozen snapshot lines are NEVER overwritten — snapshot jobs (`snapshotWeeklyLines`, `autoBackfillMissingLines`, Refresh Snapshot) only add missing games.
- Games without a frozen line are never listed or accepted as an Upset Special.
- `autoBackfillMissingLines` re-checks ESPN every 6 hours for games that gained a line.
- Login-token security is deferred by the owner — don't add it unasked.
- Only the weekly high score is paid each week (split on ties). There is NO perfect-week (10/10) cash bonus any more; perfect weeks are trophies only. Old `perfect_bonus` ledger rows stay as history.

## Diagnostics
`runDiagnostics()` (nightly trigger via `installDiagnosticsTrigger()`) writes the `DiagnosticsReport` and `DiagnosticsHistory` tabs and emails the owner on warnings. `PerfLog` tab = slow/failed requests + 5% sample.
