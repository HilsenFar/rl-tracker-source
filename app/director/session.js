/* RL Director — after-session report engine.
 * Groups consecutive valid matches into a play session and, when the session
 * ends (game closed, IDLE_REPORT_MS idle, or a stale session found at startup),
 * writes a deterministic Danish report (JSON + self-contained dark HTML)
 * to <root>/reports/ and broadcasts a short summary over SSE.
 *
 * Contract: every number quoted in the report is measured — either in
 * tonight's matches or in the player's own EWMA baselines (profile.json).
 * No invented benchmarks; training packs come from the curated bank (packs.js)
 * plus at most one variety pack from pack-catalog-variety.json — codes are
 * lifted verbatim from those files, never generated.
 *
 * Baneradaren (7/9-2026, RADAR-DESIGN.md §5/§6, trin C1): aftenens egne
 * kampfiler foldes gennem pitch.contributionsFor (skudstedet for hvert
 * indkasseret og eget maal), radar.js doemmer gate, zone og bane, og
 * rapporten faar EEN radar-bane (`radar:true`) — forsvarsbanen naar den
 * bestaar session-gaten, ellers angrebsbanen, ellers ingen men gate-teksten
 * staar i rapporten (aldrig tavshed, aldrig en bane alligevel). Koden er
 * ordret fra radar.js' valg; teksten er radar.reason (tal + "kom fra",
 * aldrig venstre/hoejre foer ORIENTATION_VERIFIED). Zonen der vises er
 * ALTID valgets zone, aldrig profilens dominerende.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const M = require('./metrics');
const { RULES } = require('./rules');
const persona = require('./persona');
const bank = require('./packs');
const T = require('./tier');   // spillerens tier (8/9): vinduet en bane skal ligge i
const EN = () => M.currentLanguage && M.currentLanguage() === 'en';
const store = require('./store');
const reportTheme = require('./report-theme');   // FULD GAS 27/8: de fire temaer
/* Baneradaren: radar.js (rent) + pitch.js (arkivlaeser med per-fil-cache).
 * Begge ligger i director/ fra 6/9; en build uden dem (eller en haandbrudt
 * fil) maa give "ingen radar", aldrig en rapport der ikke bliver skrevet. */
let radar = null, pitch = null;
try{ radar = require('./radar'); pitch = require('./pitch'); }catch{ radar = null; pitch = null; }

const SESSION_GAP_MS = 45 * 60e3;   // silence between match end and next start that splits sessions
const IDLE_REPORT_MS = SESSION_GAP_MS;  // must equal the gap rule, or tick() splits sessions the gap rule keeps whole
const MIN_MATCHES = 2;              // fewer than this: the session is dropped silently
const PACK_HISTORY_CAP = 20;
/* No built-in player (3/9): the id used to be the author's, so every copy of
 * the product started out reading the author's rows. The tracked player comes
 * from profile.json at init, from rehome() in guest mode, and — per match —
 * from the debrief's own coachee field (director.onDigest stamps it). */
const DEFAULT_PID = '';

/* Variety catalog (13/8-2026). The player reported he had stopped opening the
 * suggested packs: packHistory held the same three codes for twenty reports —
 * the same habituation the advice lines went through on 30/7. The catalog is
 * curated data (pack-catalog-variety.json, codes verbatim, never invented) and
 * its own rule rides along: at most ONE variety pack per report, never instead
 * of the primary measured coupling. Loaded in init with its own try/catch —
 * the recorder shares this process, and a missing or hand-broken catalog must
 * degrade to "no variety pack", never to a crash. */
let VARIETY = [];
const PACK_CODE_RX = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/i;
function loadVariety(){
  VARIETY = [];
  try{
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'pack-catalog-variety.json'), 'utf8'));
    for (const p of (raw && raw.packs) || []){
      // a malformed code is worse than a missing pack: it would be shown, typed
      // in and fail in-game — exactly the invented-code failure the bank forbids
      if (!p || typeof p.name !== 'string' || typeof p.code !== 'string' || !PACK_CODE_RX.test(p.code)) continue;
      // niveauet til tier-vinduet (8/9): katalogets eget ord, ellers Prejumps for samme kode
      // (reddit-posterne baerer ingen difficulty, men Prejump kender fx Biddle's Consistency som Platinum)
      const pj = typeof p.difficulty === 'string' ? null : bank.loadPrejump().find(q => q && q.code === p.code);
      VARIETY.push({ name: p.name, code: p.code, what: String(p.what || ''), whatEn: String(p.whatEn || p.what || ''), coupling: String(p.coupling || ''),
                     difficulty: typeof p.difficulty === 'string' ? p.difficulty : (pj && typeof pj.difficulty === 'string' ? pj.difficulty : null) });
    }
  }catch(e){ log('[session] afvekslings-katalog kunne ikke læses (rotation kører videre uden): ' + (e.message || e)); }
}

let ROOT = null, log = () => {}, broadcast = () => {};
/* Ejerens rod (init), uaendret af rehome(): rank-cache.json (boardets rank-opslag,
 * ogsaa gaesters, noeglet paa pid) ligger KUN der — tier.js laeser den derfra (8/9). */
let OWNER_ROOT = null;
/* Kamparkivet (ROOT/matches ved init). Recorderen skriver ALLE digests til
 * ejerens arkiv — ogsaa en gaests kampe — saa stien foelger ikke rehome():
 * en gaest har egne rapporter under guests/<id>/, men kampfilerne ligger
 * hos ejeren, og radaren skal laese dem derfra. */
let MATCH_DIR = null;
let trackedPid = DEFAULT_PID;
let state = null;
let matchInProgressAt = 0;   // set on MatchCreated; keeps tick() from closing mid-match

function statePath(){ return path.join(ROOT, 'session-state.json'); }
function defaultState(){ return { schema: 'session-state/1', open: null, packHistory: [], lastReport: null }; }
/* Where this store's reports are served from. The owner's live at /reports/;
 * a guest's under /guests/<id>/reports/ (see rehome). */
let URL_BASE = '/reports/';
/* Guest on a seeded standard (seed.js): the report's sentences say "standarden"
 * where the owner's say "din normal". Same relabel list as director.js —
 * numbers untouched, only the word for what they are judged against. */
let SEEDED = false;
const RELABEL = [
  [/din egen normal/gi, 'standarden'], [/din normal/gi, 'standarden'], [/\bnormalen\b/g, 'standarden'], [/\bnormalt\b/g, 'standard'],
  [/end du plejer/g, 'end standarden'], [/your own normal/gi, 'the standard'], [/your normal/gi, 'the standard'], [/than usual/gi, 'than the standard'], [/\bnormally\b/gi, 'standard']
];
function relabel(t){ if (typeof t !== 'string') return t; for (const [rx, to] of RELABEL) t = t.replace(rx, to); return t; }
function relabelReport(r){
  r.headline = relabel(r.headline);
  if (Array.isArray(r.lines)) r.lines = r.lines.map(relabel);
  for (const x of r.notes || []){ x.text = relabel(x.text); x.advice = relabel(x.advice); }
  for (const x of r.missions || []) x.text = relabel(x.text);
  for (const x of r.packs || []) x.reason = relabel(x.reason);
  if (r.tilt && r.tilt.stopText) r.tilt.stopText = relabel(r.tilt.stopText);
  r.seeded = true;
  return r;
}

/* Guest mode (19/8-2026): point the session engine at another data directory
 * — its own session-state.json and reports/ — and at another tracked player.
 * The current store is saved first; an open session in it stays open on disk
 * and is closed by the idle rule when that store is loaded again. Nothing of
 * the previous player's evening leaks into the next player's report, and the
 * owner's weekly (which reads ROOT/reports) never sees a guest's sessions. */
function rehome(dir, pid, urlBase, opts){
  curMemo = null;
  if (state) save();
  ROOT = dir;
  URL_BASE = urlBase || '/reports/';
  SEEDED = !!(opts && opts.seeded);
  trackedPid = pid || trackedPid;
  matchInProgressAt = 0;
  state = store.readJSON(statePath(), defaultState);
  if (state.schema !== 'session-state/1') state = defaultState();
  if (state.open && Date.now() - lastActivity(state.open) >= SESSION_GAP_MS) finish('rehome');
  return module.exports;
}

/* Crash-safe persist: write aside, then atomically swap in. */
function save(){ store.writeJSON(statePath(), state); }

function lastActivity(open){
  const last = open.matches[open.matches.length - 1];
  const lastMatch = Date.parse((last && last.endedAt) || open.startedAt) || 0;
  return Math.max(lastMatch, matchInProgressAt);   // a running match counts as activity
}

/* Called on MatchCreated so the idle watchdog can never fire mid-match
 * (a match can run well past the idle window after a long queue). */
function onMatchStart(){ matchInProgressAt = Date.now(); }

function init(opts){
  curMemo = null;
  ROOT = opts.root;
  OWNER_ROOT = opts.root;
  MATCH_DIR = opts.matchesDir || path.join(ROOT, 'matches');
  log = opts.log || log;
  broadcast = opts.broadcast || broadcast;
  loadVariety();
  state = store.readJSON(statePath(), defaultState);
  if (state.schema !== 'session-state/1') state = defaultState();
  try{
    const prof = JSON.parse(fs.readFileSync(path.join(ROOT, 'profile.json'), 'utf8'));
    if (prof && prof.trackedPid) trackedPid = prof.trackedPid;
  }catch{}
  // a session left open across a restart is reported once it has gone stale
  if (state.open && Date.now() - lastActivity(state.open) >= SESSION_GAP_MS) finish('init');
  return module.exports;
}

/* Called by director.onDigest after every valid match (collecting included). */
function onMatch(ev){
  curMemo = null;
  if (!state) return;
  const digest = ev.digest || {}, debrief = ev.debrief || {};
  // whose match this is: the debrief says (director stamps coachee on every
  // card), and the stored pid covers a debrief written before that field
  // existed. Without either there is nobody to report on.
  const pid = (debrief.coachee && debrief.coachee.pid) || trackedPid;
  if (!pid) return;
  const startedAt = digest.startedAt || new Date().toISOString();
  if (state.open && Date.parse(startedAt) - lastActivity(state.open) >= SESSION_GAP_MS)
    finish('gap');                                 // long silence: the previous session ends here
  if (!state.open) state.open = { startedAt, matches: [] };
  state.open.matches.push(rowOf(ev, pid));
  save();
  // Pause-signalet dømmes mellem kampene — dvs. præcis her, ved kampens slut.
  try{ pauseCheck(startedAt); }catch(e){ log('[pause] fejl (fortsætter): ' + (e.message || e)); }
}

/* Aftenens raekke for een kamp — det onMatch gemmer, og det radar-replayet
 * (scripts/radar-replay.mjs) bygger sessionerne af igen ud fra digest +
 * debrief. Rent: ingen tilstand, ingen disk. */
function rowOf(ev, pid){
  const digest = ev.digest || {}, debrief = ev.debrief || {};
  const startedAt = digest.startedAt || new Date().toISOString();
  const endedAt = digest.endedAt || startedAt;
  const me = (digest.players || []).find(p => p.pid === pid) || {};
  // Keep the PRE-match baseline the debrief was judged against. Reading
  // profile.json at report time would compare the session with a baseline
  // the session has already been folded into (EWMA), understating every delta.
  const match = debrief.match || {};
  // mutators read off the match (6/9): the engine leaves every boostBound
  // metric absent from the card — and a card written before a metric was
  // flagged (touch power, evening of 6/9) is filtered here by the registry as
  // it stands NOW, so no session number ever rests on one
  const mutators = Array.isArray(match.mutators) ? match.mutators.slice() : [];
  const metrics = {};
  for (const s of debrief.metrics || [])
    if (s && Number.isFinite(s.value) && !M.blockedBy(s.id, mutators))
      metrics[s.id] = { v: s.value,
        b: s.baseline && Number.isFinite(s.baseline.mean) ? s.baseline.mean : null,
        bn: s.baseline && Number.isFinite(s.baseline.n) ? s.baseline.n : 0 };   // baseline maturity
  return {
    file: ev.file || null,
    // A private lobby stays in the session (it happened, and it is shown) but
    // is kept out of every number below — see buildReport/current. matchType
    // is what the row is called on the page.
    private: !!match.private,
    matchType: match.private ? (match.matchType || null) : null,
    // the boostBound metrics are absent from `metrics` above; the row says why
    mutators,
    // the BUCKET the debrief measured against ('3v3', '3v3 Tournament', …) —
    // cards and trends below group on it; size/kind are what the game said
    // the match was (director.onDigest stamps them from metrics.bucketOf, 17/8)
    playlist: match.playlist || digest.playlist || 'other',
    size: match.playlistSize || null, kind: match.private ? 'private' : (match.matchKind || null),
    score: Array.isArray(match.score) ? match.score : [0, 0],
    myTeam: typeof match.myTeam === 'number' ? match.myTeam : (typeof me.team === 'number' ? me.team : 0),
    result: match.result || null,
    startedAt, endedAt,
    metrics,
    me: { goals: me.goals | 0, assists: me.assists | 0, saves: me.saves | 0, shots: me.shots | 0, touches: me.touches | 0 },
    // goal events kept for tilt timing: clock counts DOWN from 300, up in OT
    goals: (digest.goals || []).map(g => ({
      clock: typeof g.clock === 'number' ? g.clock : null, ot: !!g.ot, own: g.team === me.team
    }))
  };
}

/* Idle watchdog (server calls this every minute). */
function tick(){
  if (!state || !state.open) return null;
  if (Date.now() - lastActivity(state.open) >= IDLE_REPORT_MS) return finish('idle');
  return null;
}

/* Deviations smaller than this share of his normal get no verdict in the
 * session report: no "weakest", no note, no mission (22/9, audit voice-08). */
const SIG_FLOOR = 0.05;
/* Drift in the report: the halves as "% of your normal" (new reports), or the
 * raw touch-power averages a report stored before 22/9 carries. */
function ratioTxt(d, half){
  const ratio = half === 1 ? d.firstRatio : d.secondRatio;
  if (Number.isFinite(ratio)) return Math.round(ratio * 100) + '%';
  const raw = half === 1 ? d.firstAvg : d.secondAvg;
  return Number.isFinite(raw) ? M.fmt('hit_power_avg', raw) : '–';
}

/* ---- PAUSE-SIGNALET (25/8-2026, brugerens idé fra 10/8) ----
 * Den bløde bror til rapportens stop-signal — LIVE, mellem kampene, ikke
 * først når aftenen er slut. To niveauer:
 *   pause: 3 nederlag i træk, ELLER 2 i træk med touchkraft-drift under -5 %
 *   stop:  rapportens egen tærskel uændret (drift < -10 % og 2 nederlag i træk)
 * Kun målte belæg vises — aldrig en følelse. Habituering (10/8-kravet): et
 * pauseforslag der ignoreres 3 gange i træk, TIER — indtil ét bliver fulgt.
 * "Fulgt" = mindst 5 minutter til næste kampstart, eller at aftenen slutter
 * dér (den bedste udgang). "Ignoreret" = næste kamp startede før. Udfaldene
 * tælles i reach (pause_shown/followed/ignored + stop_shown), så M5 kan se om
 * signalet overhovedet ændrer adfærd. Stop-niveauet tier aldrig.
 * Begrundelsen er W34: tre sessioner endte med "overvej at stoppe" skrevet
 * BAGEFTER — 0W-7L-fredagen havde fortjent et skilt UNDERVEJS. */
let reach = null;
try{ reach = require('./reach'); }catch{}
const PAUSE_FOLLOW_MS = 5 * 60 * 1000;
const PAUSE_MUTE_AFTER = 3;

/* Touch power against each match's OWN pre-match normal (22/9, audit
 * engine-05). The raw average mixed playlists: normals are 3v3 68, 2v2 73,
 * 1v1 68, and session-2026-09-08-2301 (2x 3v3 then 3x 1v1) got "touch power
 * fell 15% — consider stopping" from the switch alone; per match against its
 * own normal the drift was -7.9%. Rows without a normal (the metric's first
 * match in that playlist) drop out, as do mutator rows (mvalOf). */
function powerRatio(r){
  const v = mvalOf(r, 'hit_power_avg');
  const b = r && r.metrics ? mbase(r.metrics.hit_power_avg) : null;
  return Number.isFinite(v) && b !== null && b > 1e-9 ? v / b : null;
}
function powerDrift(h1, h2){
  const avg0 = a => a.reduce((x, y) => x + y, 0) / a.length;
  const r1 = h1.map(powerRatio).filter(Number.isFinite), r2 = h2.map(powerRatio).filter(Number.isFinite);
  if (!r1.length || !r2.length) return null;
  const a1 = avg0(r1), a2 = avg0(r2);
  // pct = second half against first, both measured as "share of own normal"
  return { firstRatio: a1, secondRatio: a2, pct: a1 > 1e-9 ? (a2 - a1) / a1 : 0 };
}

function pauseEval(rows){
  const ms = rows.filter(r => !r.private);
  if (ms.length < 3) return null;
  const h1 = ms.slice(0, Math.floor(ms.length / 2)), h2 = ms.slice(Math.ceil(ms.length / 2));
  const pd = powerDrift(h1, h2);
  const drift = pd ? pd.pct : null;
  let lossStreak = 0;
  for (let i = ms.length - 1; i >= 0 && ms[i].result === 'L'; i--) lossStreak++;
  let earlyConceded = 0;
  for (const r of ms) for (const g of r.goals || [])
    if (!g.own && !g.ot && g.clock !== null && g.clock > 240) earlyConceded++;
  const stop = drift !== null && drift < -0.10 && lossStreak >= 2;
  const pause = !stop && (lossStreak >= 3 || (lossStreak >= 2 && drift !== null && drift < -0.05));
  if (!stop && !pause) return null;
  return { level: stop ? 'stop' : 'pause', drift, lossStreak, earlyConceded, n: ms.length,
           sequence: ms.map(r => r.result || '?').join(' ') };
}

/* Ren beslutning — testbar uden disk/broadcast. ps = {ignoredStreak, pending};
 * fired = open.pauseFired; thisStartIso = den netop AFSLUTTEDE kamps starttid,
 * som dømmer et evt. ventende forslag (fulgt/ignoreret) FØR nyt kan fyres. */
function pauseStep(rows, ps, fired, thisStartIso){
  let resolve = null;
  if (ps.pending && thisStartIso){
    const gap = Date.parse(thisStartIso) - Date.parse(ps.pending.at);
    resolve = Number.isFinite(gap) && gap >= PAUSE_FOLLOW_MS ? 'followed' : 'ignored';
  }
  const streak = resolve === 'followed' ? 0
    : resolve === 'ignored' ? ps.ignoredStreak + 1 : ps.ignoredStreak;
  const ev = pauseEval(rows);
  let fire = null, muted = false;
  if (ev){
    if (ev.level === 'stop'){ if (!fired.stop) fire = ev; }
    else if (!fired.pause){
      if (streak >= PAUSE_MUTE_AFTER) muted = true;
      else fire = ev;
    }
  }
  return { resolve, streak, fire, muted };
}

function pauseTexts(ev){
  const en = EN();
  const evidence = [];
  evidence.push(en ? ev.lossStreak + ' losses in a row' : ev.lossStreak + ' nederlag i træk');
  if (ev.drift !== null && ev.drift < 0){
    const p = Math.abs(Math.round(ev.drift * 100));
    evidence.push(en ? 'touch power down ' + p + '% through the evening'
                     : 'touchkraften er faldet ' + p + ' % gennem aftenen');
  }
  if (ev.earlyConceded >= 2)
    evidence.push(en ? ev.earlyConceded + ' goals conceded in the first minute'
                     : ev.earlyConceded + ' mål ind i kampens første minut');
  const text = ev.level === 'stop'
    ? (en ? 'Consider stopping for tonight — the measurements point down. A break costs less than a tilt streak.'
          : 'Overvej at stoppe for i aften — målingerne peger nedad. En pause koster mindre end en tilt-stribe.')
    : (en ? 'Do something else for 5 minutes — the measurements are behind this.'
          : 'Lav lige noget andet i 5 minutter — målingerne står bag.');
  return { text, evidence };
}

function pauseCheck(justEndedStartIso){
  if (!state || !state.open) return;
  if (!state.pause || typeof state.pause !== 'object') state.pause = { ignoredStreak: 0, pending: null };
  const open = state.open;
  if (!open.pauseFired || typeof open.pauseFired !== 'object') open.pauseFired = {};
  const r = pauseStep(open.matches, state.pause, open.pauseFired, justEndedStartIso);
  if (r.resolve){
    state.pause.pending = null;
    state.pause.ignoredStreak = r.streak;
    try{ if (reach && reach.hit) reach.hit(r.resolve === 'followed' ? 'pause_followed' : 'pause_ignored'); }catch{}
    if (r.resolve === 'ignored' && r.streak === PAUSE_MUTE_AFTER)
      log('[pause] forslag ignoreret ' + r.streak + ' gange i træk — den bløde pause tier, indtil én bliver fulgt');
  }
  if (r.fire){
    const t = pauseTexts(r.fire);
    const at = new Date().toISOString();
    open.pauseFired[r.fire.level] = at;
    state.pause.pending = { at, level: r.fire.level };
    try{ if (reach && reach.hit) reach.hit(r.fire.level === 'stop' ? 'stop_shown' : 'pause_shown'); }catch{}
    try{ broadcast({ Event: '_pause', Data: { level: r.fire.level, at, text: t.text,
      evidence: t.evidence, sequence: r.fire.sequence } }); }catch{}
    log('[pause] ' + r.fire.level + '-signal: ' + t.evidence.join(' · '));
  }
  if (r.resolve || r.fire) save();
}

/* Metric value accessor: entries are {v, b} since the baseline fix, but
 * sessions written by the previous build stored the bare number. */
function mval(m){ return m === null || m === undefined ? null : (typeof m === 'object' ? m.v : m); }
function mbase(m){ return m && typeof m === 'object' && Number.isFinite(m.b) ? m.b : null; }
function mbaseN(m){ return m && typeof m === 'object' && Number.isFinite(m.bn) ? m.bn : 0; }
/* A row's value for a metric — null when the match's mutators make the metric
 * meaningless (metrics.blockedBy), whatever a stored row still holds: a
 * session-state written before touch power was flagged (6/9) keeps the number,
 * and the tilt drift must not read it. */
function mvalOf(r, id){
  if (!r || !r.metrics || M.blockedBy(id, r.mutators)) return null;
  return mval(r.metrics[id]);
}

/* Recorder TCP closed after a real connection = the game was shut down. */
function onGameDisconnect(){
  curMemo = null;
  if (!state || !state.open) return null;
  return finish('disconnect');
}

function latest(){ return (state && state.lastReport) || null; }

/* Banekortets session-vindue (8/9, /api/pitch?window=session): den AABNE
 * sessions kampfiler naar der spilles, ellers seneste rapports. Private
 * lobbyer og mutator-kampe er med (pitch.js holder dem selv ude af
 * radar-felterne og taeller dem). Null naar der hverken er en aaben session
 * eller en rapport — siden siger det, gaetter aldrig et vindue. */
function files(){
  if (!state) return null;
  const open = state.open;
  if (open && Array.isArray(open.matches) && open.matches.length)
    return { source: 'open', startedAt: open.startedAt || null, name: null,
             files: open.matches.map(m => m && m.file).filter(Boolean) };
  const r = state.lastReport;
  if (r && Array.isArray(r.matches))
    return { source: 'report', startedAt: r.startedAt || r.at || null, name: r.name || null,
             files: r.matches.map(m => m && m.file).filter(Boolean) };
  return null;
}

/* The session IN PROGRESS — a light preview for the main page's Session panel.
 * Same contract as the report: every number is either measured tonight or the
 * player's own pre-session normal (the {v,b,bn} stored per match). Never
 * written to disk — it would be a report that is wrong one match later. */
let curMemo = null;        // {at, v} — nulstilles når kampe lander eller sessionen flytter
const CUR_MEMO_MS = 2500;  // 18/9: boardet poller 1-2 Hz under kamp; genbygningen voksede
                           // med aftenens kampe og blokerede feed-køen ([feed]-hakmåleren)
function current(){
  if (curMemo && Date.now() - curMemo.at < CUR_MEMO_MS) return curMemo.v;
  const v = buildCurrent();
  curMemo = { at: Date.now(), v };
  return v;
}
function buildCurrent(){
  if (!state || !state.open || !state.open.matches.length) return null;
  const open = state.open;
  const wl = { w: 0, l: 0, u: 0 };
  let goals = 0, shots = 0, assists = 0, saves = 0, touches = 0, privateN = 0, mutatorN = 0;
  const acc = {};                        // playlist -> id -> {vals, b, bn} (first-seen normal)
  for (const m of open.matches){
    if (m.private){ privateN++; continue; }          // shown as a row, never as a number
    if (m.mutators && m.mutators.length) mutatorN++; // counted (W/L, kickoffs) — boost/distance/touch power absent
    if (m.result === 'W') wl.w++; else if (m.result === 'L') wl.l++; else wl.u++;
    goals += m.me.goals | 0; shots += m.me.shots | 0; assists += m.me.assists | 0;
    saves += m.me.saves | 0; touches += m.me.touches | 0;
    const byPl = acc[m.playlist] || (acc[m.playlist] = {});
    for (const id of Object.keys(m.metrics || {})){
      const v = mvalOf(m, id);
      if (!Number.isFinite(v) || !M.DEFS[id]) continue;
      const a = byPl[id] || (byPl[id] = { vals: [], b: null, bn: 0 });
      a.vals.push(v);
      if (a.b === null && mbase(m.metrics[id]) !== null){
        a.b = mbase(m.metrics[id]); a.bn = mbaseN(m.metrics[id]);
      }
    }
  }
  // Trends against the pre-session normal — mature baselines only, the same
  // gate the debrief itself judges behind (MIN_BASELINE).
  const trends = [];
  for (const pl of Object.keys(acc)) for (const id of Object.keys(acc[pl])){
    const a = acc[pl][id];
    if (a.b === null || a.bn < M.MIN_BASELINE || !M.ranked(id)) continue;
    const sAvg = a.vals.reduce((x, y) => x + y, 0) / a.vals.length;
    const deltaPct = Math.abs(a.b) > 1e-9 ? (sAvg - a.b) / Math.abs(a.b) : null;
    if (deltaPct === null) continue;
    const goodness = M.DEFS[id].direction * deltaPct;
    // unit in the label (19/8): '(m)'/'(km/t)' follows every quoted value
    trends.push({ id, playlist: pl, label: M.labelWithUnit(id), n: a.vals.length,
      valueText: M.fmt(id, sAvg), normalText: M.fmt(id, a.b), unit: M.unitFor(id),
      deltaPct, better: goodness > 0, goodness });
  }
  trends.sort((x, y) => Math.abs(y.deltaPct) - Math.abs(x.deltaPct));
  const last = open.matches[open.matches.length - 1];
  return {
    schema: 'session-now/1', startedAt: open.startedAt,
    // `matches` is the COUNTED number; private lobbies are reported beside it
    matches: open.matches.length - privateN, privateMatches: privateN,
    mutatorMatches: mutatorN,
    wl, goals, shots, assists, saves, touches,
    conversion: shots ? goals / shots : null,
    trends: trends.slice(0, 8),
    lastMatch: last ? { playlist: last.playlist, result: last.result,
      myScore: (last.myTeam === 1 ? [last.score[1], last.score[0]] : last.score).join('–'),
      endedAt: last.endedAt, private: !!last.private, matchType: last.matchType || null,
      mutators: last.mutators || [] } : null
  };
}

/* Close the open session; report if it holds enough matches, drop silently otherwise. */
function finish(reason){
  curMemo = null;
  // Pause-signalet: sluttede aftenen uden en ny kamp efter et forslag, blev
  // forslaget fulgt — den bedste udgang, og den nulstiller habitueringen.
  if (state && state.pause && state.pause.pending){
    state.pause.pending = null;
    state.pause.ignoredStreak = 0;
    try{ if (reach && reach.hit) reach.hit('pause_followed'); }catch{}
  }
  const open = state.open;
  state.open = null;
  // counted matches decide whether there is a session to report on — an
  // evening of private lobbies alone has nothing measured to say
  if (!open || open.matches.filter(m => !m.private).length < MIN_MATCHES){ save(); return null; }
  let report;
  try{
    report = buildReport(open, reason);
    if (SEEDED) relabelReport(report);
    const dir = path.join(ROOT, 'reports');
    fs.mkdirSync(dir, { recursive: true });
    // atomic: the .html is served over HTTP and may be fetched mid-write
    store.writeJSON(path.join(dir, report.name + '.json'), report, 1);
    store.writeText(path.join(dir, report.name + '.html'), SEEDED ? relabel(renderHTML(report)) : renderHTML(report));
    state.lastReport = report;
    recordPacks(report);
  }catch(e){
    log('[session] rapport-fejl: ' + (e.message || e));
    save();
    return null;
  }
  save();
  log('[session] rapport klar (' + reason + '): ' + report.name + ' — ' + report.headline);
  try{
    broadcast({ Event: '_session', Data: {
      schema: 'session/1', at: report.at,
      summary: { matches: report.matches.length, wl: report.wl.w + '-' + report.wl.l, headline: report.headline },
      lines: report.lines,
      url: URL_BASE + report.name + '.html'
    } });
  }catch(e){ log('[session] broadcast-fejl: ' + (e.message || e)); }
  return report;
}

/* Den primaere bane = det foerste MAALTE kort: aldrig radar-banen (den staar
 * paa plads 0, naar ingen moden metrik ligger under normalen — §5), aldrig
 * afvekslingen. Rapporter fra foer 7/9 har ingen radar-bane, saa der er det
 * packs[0] som altid. */
function primaryOf(packs){
  if (!Array.isArray(packs)) return null;
  return packs.find(p => p && !p.radar && !p.variety) || packs.find(p => p && !p.radar) || null;
}

/* Rapportens baner ind i packHistory (rotationens hukommelse). `pack` keeps
 * meaning the primary (older entries carry only that) — the first MEASURED
 * card, never the radar pack; `variety`/`shown` are additive and feed the
 * two-reports-in-a-row rule; `radar` (7/9) er radar-banens kode, saa
 * radar.lastRadarOf kan naegte den i naeste rapport. */
function recordPacks(report){
  if (!report || !report.packs || !report.packs.length) return;
  const v = report.packs.find(p => p.variety);
  const rd = report.packs.find(p => p.radar);
  const prim = primaryOf(report.packs);
  state.packHistory.push({ pack: prim ? prim.code : null, at: report.at,
    variety: v ? v.code : null, shown: report.packs.map(p => p.code), radar: rd ? rd.code : null });
  state.packHistory = state.packHistory.slice(-PACK_HISTORY_CAP);
}

/* ---------------- report assembly (pure data, no I/O beyond profile read) ---------------- */

const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const pctS = x => (x >= 0 ? '+' : '-') + Math.abs(Math.round(x * 100)) + '%';
const absPct = x => Math.abs(Math.round(x * 100)) + '%';   // where the sentence already says "faldt"

function localStamp(d){
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

/* Spillerens tier (8/9, director/tier.js): rank-cache.json i EJERENS rod (ogsaa
 * gaesters opslag, noeglet paa pid); ejerens egen kurve (rank-history.json)
 * taeller kun for ejeren selv — en gaest bruger sin egen rank. Ukendt →
 * Silver med "rank ukendt" i teksten. Kaster aldrig. */
function tierFor(pid){
  const guest = !!(OWNER_ROOT && ROOT && ROOT !== OWNER_ROOT);
  try{ return T.load(OWNER_ROOT || ROOT, pid, { history: !guest }); }catch{ return T.DEFAULT_INFO; }
}

/* Bankens bane naar den passer vinduet, ellers en Prejump-bane med SAMME behov
 * paa spillerens niveau (packs.fitOrSubstitute, packs.NEEDS); null naar ingen findes. */
function fitOrSub(pack, need, info, taken){
  return bank.fitOrSubstitute(pack, need, info, { exclude: taken });
}

/* Erstatningens tillaeg til begrundelsen: hvad den erstatter, og vinduet
 * ("baner paa Champion-niveau (±1)"). Tom for bankens egne baner. */
function subReason(p, info, en){
  if (!p || !p.substitute) return '';
  const f = p.substitute.for;
  const tiers = f && f.tiers && f.tiers.length ? (f.tiers.length > 1 ? f.tiers[0] + '–' + f.tiers[f.tiers.length - 1] : f.tiers[0]) : null;
  return en
    ? ' Replaces ' + (f ? f.name + (tiers ? ' (' + tiers + ' pack)' : '') : "the bank's pack") + ': ' + info.short.en + '.'
    : ' Erstatter ' + (f ? f.name + (tiers ? ' (' + tiers + '-bane)' : '') : 'bankens bane') + ': ' + info.short.da + '.';
}

/* The variety pack (13/8-2026). Pool = pack-catalog-variety.json; the choice is
 * deterministic, so a replay rebuilds the same report: least-recently-shown
 * first (never-shown before that), catalog order as the tie-break — and never
 * a pack that was in the PREVIOUS report, which is exactly the two-reports-in-
 * a-row repetition the player stopped reading past.
 *
 * The catalog's `coupling` field decides what the reason line may CLAIM: if it
 * names a metric that measurably was weak tonight, the reason says so with
 * tonight's numbers; an aerial pack is the player's own stated goal (we measure
 * no air data — same honesty rule as packs.js); everything else declares itself
 * plain variety. The declaration is the point: a variety pack dressed up as a
 * measured need would break the report's contract. */
function pickVariety(chosen, prevShown, ranked, earlyConceded, info){
  if (!VARIETY.length) return null;
  const en = EN();
  const taken = new Set(chosen.map(p => p.code).concat(prevShown));
  const lastSeen = {};                             // code -> newest packHistory index it appeared in
  state.packHistory.forEach((h, i) => {
    for (const c of (Array.isArray(h.shown) ? h.shown : [h.pack]).concat(h.variety || []))
      if (c) lastSeen[c] = i;
  });
  const weakBy = {};                               // metric id -> its worst weak trend tonight
  for (const t of ranked) if (t.goodness < 0 && !weakBy[t.id]) weakBy[t.id] = t;
  const cands = [];
  VARIETY.forEach((p, idx) => {
    if (taken.has(p.code)) return;
    if (!T.fits(info, p.difficulty, p.name)) return;   // afveksling paa spillerens niveau (8/9); uden niveau slipper igennem
    const metricId = Object.keys(weakBy).find(id => p.coupling.includes(id)) || null;
    const early = !metricId && earlyConceded >= 1 && p.coupling.includes('earlyConceded');
    cands.push({ p, idx, metricId, hook: !!(metricId || early), early,
      seen: Object.prototype.hasOwnProperty.call(lastSeen, p.code) ? lastSeen[p.code] : -1 });
  });
  if (!cands.length){
    // ingen afvekslingsbane i kataloget paa spillerens niveau (8/9): en Prejump-bane
    // med tagget Variety i vinduet, deklareret som ren afveksling — eller ingen
    const s = bank.substitute('variety', info, { exclude: taken })[0];
    if (!s) return null;
    return { name: s.name, code: s.code, difficulty: s.difficulty, substitute: s.substitute, variety: true,
      reason: en
        ? 'Variety, no measured coupling tonight — ' + (s.whatEn || s.what) + '. ' + cap(info.short.en) + '.'
        : 'Afveksling, ingen målt kobling i aften — ' + s.what + '. ' + cap(info.short.da) + '.' };
  }
  cands.sort((a, b) => (a.seen - b.seen) || ((b.hook ? 1 : 0) - (a.hook ? 1 : 0)) || (a.idx - b.idx));
  const c = cands[0], p = c.p;
  let reason;
  if (c.metricId){
    const t = weakBy[c.metricId];
    reason = en
      ? 'Variety, same measured need as tonight — ' + t.label + ' ' + M.fmt(t.id, t.sessionAvg)
        + ' against your normal ' + M.fmt(t.id, t.baselineAvg) + ' in ' + t.playlist + ': ' + (p.whatEn || p.what) + '.'
      : 'Afveksling, samme målte behov som i aften — ' + t.label + ' ' + M.fmt(t.id, t.sessionAvg)
        + ' mod normalt ' + M.fmt(t.id, t.baselineAvg) + ' i ' + t.playlist + ': ' + p.what + '.';
  } else if (c.early){
    reason = en
      ? 'Variety, same measured need as tonight — ' + earlyConceded + ' goal' + (earlyConceded > 1 ? 's' : '')
        + ' conceded in the first minute of a match: ' + (p.whatEn || p.what) + '.'
      : 'Afveksling, samme målte behov som i aften — ' + earlyConceded
        + ' mål indkasseret i kampens første minut: ' + p.what + '.';
  } else if (p.coupling.includes('aerial')){
    reason = en
      ? 'Variety for your own aerial goal (the weekly report shows your time in the air and touches with the ball in the air): ' + (p.whatEn || p.what) + '.'
      : 'Afveksling til dit eget aerial-mål (ugerapporten viser din tid i luften og dine berøringer med bolden i luften): ' + p.what + '.';
  } else {
    reason = en
      ? 'Variety, no measured coupling tonight: ' + (p.whatEn || p.what) + '.'
      : 'Afveksling, ingen målt kobling i aften: ' + p.what + '.';
  }
  return { name: p.name, code: p.code, reason, variety: true };
}

/* ---------------- baneradaren (7/9, RADAR-DESIGN.md §3-§6) ----------------
 * Puljerne pr. zone: positions-niveauet (pack-positions.json, maalte skud —
 * en build maa mangle filen, saa den laeses i try/catch og giver tomt niveau)
 * over tag-niveauet (packs.BANK). Katalogerne giver navne/Hoops-tags til
 * positions-posterne. Bygget een gang pr. proces: filerne er statiske data. */
let RADAR_POS = null;
function radarPositions(){
  if (RADAR_POS) return RADAR_POS;
  let positions = {};
  try{
    // same loader and catalog order as weekly (22/9, audit engine-07)
    positions = radar.loadPositions(__dirname).positions;
  }catch(e){ log('[radar] pack-positions kunne ikke laeses (tag-niveauet alene): ' + (e.message || e)); positions = {}; }
  RADAR_POS = positions;
  return RADAR_POS;
}
/* Puljerne for EEN rapport (8/9): positions + bank filtreret til spillerens vindue,
 * og Prejump-erstatninger for de bank-baner vinduet tog (packs.substitutesForZone). */
function radarPools(info){
  const positions = radarPositions();
  return zone => radar.poolFor(zone, { positions, bank: bank.BANK, tier: info,
    substitute: (z, n, ex) => bank.substitutesForZone(z, info, { count: n, exclude: ex }) });
}

/* Aftenens radar: fold sessionens egne kampfiler, doem forsvar og angreb,
 * vaelg EEN bane. `files` er alle aftenens filer (private med, saa de taelles
 * i `excluded` — pitch holder dem selv ude af skudstederne); `owner` er den
 * sporede spiller som pitch.js finder ham (pid foerst, navn som fallback).
 * Svarer {section, entry}: section = report.radar, entry = bane-kortet eller
 * null. Kaster aldrig: en fejl her maa ikke koste rapporten. */
function radarFor(files, owner, info){
  if (!radar || !pitch || !MATCH_DIR) return null;
  const folded = pitch.foldEntries(pitch.contributionsFor(MATCH_DIR, files, owner));
  const prof = radar.profile(folded.concededFrom, radar.SESSION_GATE);
  /* Langtidsandelen (hele arkivet) bruges kun som tie-break naar ≥ 100
   * stedfaestede; aggregate() deler per-fil-cache med /api/pitch (samme
   * arkiv, samme ejer), saa den er normalt allerede fyldt. */
  let longRun = null;
  try{ longRun = radar.profile(pitch.aggregate(MATCH_DIR, owner).concededFrom, radar.WEEK_GATE); }
  catch(e){ log('[radar] langtidsprofilen sprang over: ' + (e.message || e)); }
  const ctx = { pools: radarPools(info), history: state.packHistory };   // forrige radar-kode laeses af history[sidste].radar
  const pickD = radar.pickDefensive(prof, longRun, ctx);
  const off = radar.offenseProfile(folded.scoredFrom, folded.mineZones);
  const pickO = radar.pickOffensive(off, ctx);
  const pick = pickD || pickO || null;
  const why = {
    def: pickD ? null : radar.whyNoPick(prof, longRun, ctx),
    off: pickO ? null : radar.whyNoPick(off, null, ctx)
  };
  const section = {
    window: 'session',
    matches: folded.matches,
    conceded: { n: prof.n, located: prof.located, noX: prof.noX, noZ: prof.noZ, ko: prof.ko, zones: prof.zones, dominant: prof.dominant },
    offense: { n: off.n, located: off.located, noX: off.noX, ko: off.ko, zones: off.zones, front: off.front, weak: off.weak },
    // de zoner en bane blev valgt for — altid VALGETS zone, aldrig profilens dominerende
    marked: { def: pickD ? pickD.zone : null, off: pickO ? pickO.zone : null },
    excluded: folded.excluded, unbound: folded.unbound,
    gate: { def: prof.gate, off: off.gate },
    pick: pick ? { family: pick.family, zone: pick.zone, code: pick.pack.code, name: pick.pack.name, confidence: pick.pack.confidence,
                   difficulty: pick.pack.difficulty || null, substitute: pick.pack.substitute || null,
                   reason: { da: radar.reason(pick, 'da'), en: radar.reason(pick, 'en') } } : null,
    why
  };
  const entry = pick ? { name: pick.pack.name, code: pick.pack.code, reason: radar.reason(pick, EN() ? 'en' : 'da'),
                         radar: true, family: pick.family, zone: pick.zone, confidence: pick.pack.confidence,
                         difficulty: pick.pack.difficulty || null, substitute: pick.pack.substitute || null } : null;
  return { section, entry };
}

/* "Indkasseret fra: …" — zonerne i orden med tal, siderne (D3/D4) lagt
 * sammen under EEN etiket (teksten maa ikke sige venstre/hoejre, §1), kickoff-
 * maal, udeladte kampe og ikke-stedfaestede for sig. Bruges af HTML'en. */
function concededLine(rd, en){
  if (!rd || !rd.conceded) return '';
  const c = rd.conceded, zs = c.zones || {};
  const parts = [];
  const add = (n, lbl) => { if (n > 0) parts.push(n + ' ' + lbl); };
  const lbl = id => radar ? radar.zoneLabel(id)[en ? 'en' : 'da'] : id;
  add((zs.D1 && zs.D1.n) | 0, lbl('D1'));
  add((zs.D2 && zs.D2.n) | 0, lbl('D2'));
  add(((zs.D3 && zs.D3.n) | 0) + ((zs.D4 && zs.D4.n) | 0), lbl('D3'));
  add((zs.D5 && zs.D5.n) | 0, lbl('D5'));
  add((zs.D6 && zs.D6.n) | 0, lbl('D6'));
  const ex = rd.excluded ? ((rd.excluded.private | 0) + (rd.excluded.mutators | 0) + (rd.excluded.arena | 0)) : 0;
  const tail = [];
  if (c.ko > 0) tail.push(en ? c.ko + ' of them kickoff goal' + (c.ko === 1 ? '' : 's') : 'heraf ' + c.ko + ' kickoff-mål');
  if (ex > 0) tail.push(en ? ex + ' match' + (ex === 1 ? '' : 'es') + ' omitted (private/mutator/other arena)' : ex + ' udeladt (privat/mutator/anden bane)');
  if (c.noX > 0) tail.push(en ? c.noX + ' not located' : c.noX + ' ikke stedfæstet');
  if ((rd.unbound | 0) > 0) tail.push(en ? rd.unbound + ' unbound' : rd.unbound + ' ubundet');
  const head = en ? 'Conceded from: ' : 'Indkasseret fra: ';
  const body = parts.length ? parts.join(' · ') : (en ? 'no located goals conceded (' + c.n + ' conceded)' : 'ingen stedfæstede indkasseringer (' + c.n + ' indkasseret)');
  return head + body + (tail.length ? ' (' + tail.join('; ') + ')' : '');
}

function buildReport(open, reason){
  // `all` is the evening as it happened (timing, the match list); `ms` is what
  // is MEASURED. Private lobbies live in the first and never in the second.
  const all = open.matches;
  const ms = all.filter(r => !r.private);
  const privateMs = all.filter(r => r.private);
  const now = new Date();
  // named after the session's own start (a restart-triggered report can run days later)
  const base = 'session-' + localStamp(new Date(Date.parse(all[0].startedAt) || now));
  let name = base;
  try{                                            // never overwrite an existing report silently
    const dir = path.join(ROOT, 'reports');
    // suffix the base, never rewrite it: the stamp ends in -HHMM, so a
    // /(-\d+)?$/ replace ate the time itself (…-25-1939 -> …-25-2)
    // check BOTH extensions: a kept .html whose .json was deleted would
    // otherwise be overwritten without warning
    const taken = n => fs.existsSync(path.join(dir, n + '.json')) || fs.existsSync(path.join(dir, n + '.html'));
    for (let i = 2; taken(name); i++) name = base + '-' + i;
  }catch{}

  let profile = null;
  try{ profile = JSON.parse(fs.readFileSync(path.join(ROOT, 'profile.json'), 'utf8')); }catch{}

  // --- W/L + per-playlist summary (player's own goals/shots/conversion)
  const wl = { w: 0, l: 0, u: 0 };
  const playlists = {};
  for (const r of ms){
    if (r.result === 'W') wl.w++; else if (r.result === 'L') wl.l++; else wl.u++;
    const pl = playlists[r.playlist] || (playlists[r.playlist] = { w: 0, l: 0, u: 0, goals: 0, shots: 0, matches: [] });
    if (r.result === 'W') pl.w++; else if (r.result === 'L') pl.l++; else pl.u++;
    pl.goals += r.me.goals; pl.shots += r.me.shots;
    pl.matches.push({ startedAt: r.startedAt, result: r.result, score: r.score,
      myTeam: typeof r.myTeam === 'number' ? r.myTeam : 0, me: r.me, mutators: r.mutators || [] });
  }
  // Unlimited boost (6/9): these matches COUNT (W/L, goals, first touches on
  // kickoffs, touches, demos) but carry no boost, movement or touch-power
  // metrics — the engine left them absent (and mvalOf refuses whatever an
  // older row still holds), so no trend, mission, tilt drift, pack or note
  // below can rest on one.
  const mutatorMs = ms.filter(r => r.mutators && r.mutators.length);
  for (const k of Object.keys(playlists))
    playlists[k].conversion = playlists[k].shots ? playlists[k].goals / playlists[k].shots : null;
  const totGoals = ms.reduce((a, r) => a + r.me.goals, 0);
  const totShots = ms.reduce((a, r) => a + r.me.shots, 0);
  const totTouches = ms.reduce((a, r) => a + r.me.touches, 0);
  const conv = totShots ? totGoals / totShots : null;

  // --- metric trends, PER PLAYLIST. Mixing them averages 1v1 and 2v2 into a
  // "normal" that is neither: the player's own off_touch_share normals differ
  // by 13 points across playlists, and a blended target can be unreachable in
  // both. Baselines are the pre-fold ones each match was judged against.
  const accum = {};
  for (const r of ms){
    const pl = r.playlist || 'other';
    const byPl = accum[pl] || (accum[pl] = {});
    for (const id of Object.keys(r.metrics)){
      if (!M.DEFS[id]) continue;
      const v = mvalOf(r, id);
      if (!Number.isFinite(v)) continue;
      const a = byPl[id] || (byPl[id] = { vals: [], b: null, bn: 0 });
      a.vals.push(v);
      // The FIRST pre-match normal of the evening (22/9, audit engine-04), the
      // same one the board's session panel (buildCurrent) and weekly use.
      // Averaging every match's pre-match normal let tonight's own earlier
      // matches into "your normal" (EWMA folds each one in): 246 of 1295
      // mature trend rows moved >= 3 points, and a metric 2% UNDER the
      // pre-session normal was tagged strongest. No baseline in the debrief =
      // the metric's very first match; falling back to profile.json would read
      // a normal this session is already folded into, so it stays out.
      const b = mbase(r.metrics[id]);
      if (b !== null && a.b === null){ a.b = b; a.bn = mbaseN(r.metrics[id]); }
    }
  }
  const trends = [];
  for (const pl of Object.keys(accum)) for (const id of Object.keys(M.DEFS)){
    const a = accum[pl][id];
    if (!a || !a.vals.length) continue;
    const sessionAvg = avg(a.vals);
    // field names kept (baselineAvg is read by missions, focus.js and stored
    // reports); the value is now the pre-session normal and its maturity
    const baselineAvg = a.b;
    const baselineN = a.bn;
    // noPct metrics (signed counts near zero) compare in absolute terms only —
    // a percentage against a ~0 baseline is noise, not a finding.
    const deltaPct = baselineAvg !== null && M.ranked(id) && Math.abs(baselineAvg) > 1e-9
      ? (sessionAvg - baselineAvg) / Math.abs(baselineAvg) : null;
    // unit in the label (19/8): '(m)'/'(km/t)' follows every quoted value
    trends.push({ id, playlist: pl, label: M.labelWithUnit(id), direction: M.DEFS[id].direction,
      n: a.vals.length, baselineN, mature: baselineN >= M.MIN_BASELINE,
      sessionAvg, baselineAvg, deltaPct,
      delta: baselineAvg === null ? null : sessionAvg - baselineAvg,
      goodness: deltaPct === null ? null : deltaPct * M.DEFS[id].direction });
  }
  // Only MATURE trends may drive advice: an immature baseline is a guess, and
  // the per-match debrief already refuses to judge below MIN_BASELINE.
  const ranked = trends.filter(t => t.goodness !== null && t.mature).sort((a, b) => a.goodness - b.goodness);
  const key = t => t.playlist + '|' + t.id;                    // trends are per playlist now
  // sign matters: only metrics actually below/above normal may be tagged
  // Noise floor (22/9, audit voice-08): 'weakest: hardest touch (1% below your
  // normal)' headlined a 2W-2L evening, with a note and a mission to match. A
  // deviation under SIG_FLOOR is within his normal and gets no verdict.
  const weakest = ranked.filter(t => t.goodness < -SIG_FLOOR).slice(0, 2).map(key);
  const strongest = ranked.filter(t => t.goodness > SIG_FLOOR).slice(-2).reverse().map(key);
  const byKey = {}; for (const t of trends) byKey[key(t)] = t;

  // --- tilt analysis: measured patterns only, phrased as measurements
  const sequence = ms.map(r => r.result || '?').join(' ');
  const h1 = ms.slice(0, Math.floor(ms.length / 2)), h2 = ms.slice(Math.ceil(ms.length / 2));
  // Touch power is the mutator's in an unlimited-boost match (6/9): such a
  // match keeps its place in the evening's halves but contributes no value,
  // so a 130-power artefact in the second half can never read as "+57%".
  // per match against its own normal (powerDrift, 22/9) — a playlist switch
  // alone must never read as a fall
  const drift = powerDrift(h1, h2);
  let earlyConceded = 0, lateOwn = 0;
  for (const r of ms) for (const g of r.goals || []){
    if (!g.own && !g.ot && g.clock !== null && g.clock > 240) earlyConceded++;   // conceded in the match's first minute
    if (g.own && (g.ot || (g.clock !== null && g.clock < 60))) lateOwn++;        // scored in the final minute or overtime
  }
  let lossStreak = 0;
  for (let i = ms.length - 1; i >= 0 && ms[i].result === 'L'; i--) lossStreak++;
  const stop = !!(drift && drift.pct < -0.10 && lossStreak >= 2);
  const tilt = { sequence, drift, earlyConceded, lateOwn, lossStreak, stop,
    stopText: EN()
      ? (stop
        ? 'Consider stopping for tonight: touch power against your normal fell ' + absPct(drift.pct) + ' from the first half of the session to the last, and the last ' + lossStreak + ' matches ended in losses. The measurements point down — a break costs less than a tilt streak.'
        : 'No stop signal in the measurements' + (drift ? ' (touch power drift ' + pctS(drift.pct) + (lossStreak >= 2 ? ', ' + lossStreak + ' losses in a row' : '') + ')' : '') + '.')
      : (stop
        ? 'Overvej at stoppe for i aften: touchkraften målt mod din normal faldt ' + absPct(drift.pct) + ' fra sessionens første til sidste halvdel, og de sidste ' + lossStreak + ' kampe endte i nederlag. Målingerne peger nedad — en pause koster mindre end en tilt-stribe.'
        : 'Intet stop-signal i målingerne' + (drift ? ' (touchkraft-drift ' + pctS(drift.pct) + (lossStreak >= 2 ? ', ' + lossStreak + ' nederlag i træk' : '') + ')' : '') + '.') };

  // --- missions: measurable targets from the weakest baselined metrics
  const missions = [];
  for (const t of ranked.filter(t => t.goodness < -SIG_FLOOR).slice(0, 3))
    missions.push({ id: t.id, playlist: t.playlist,
      text: EN()
        ? cap(t.label) + ' ' + (t.direction > 0 ? '≥' : '≤') + ' ' +
          M.fmt(t.id, t.baselineAvg) + ' in ' + t.playlist + ' (today ' + M.fmt(t.id, t.sessionAvg) + ')'
        : cap(t.label) + ' ' + (t.direction > 0 ? '≥' : '≤') + ' ' +
          M.fmt(t.id, t.baselineAvg) + ' i ' + t.playlist + ' (i dag ' + M.fmt(t.id, t.sessionAvg) + ')' });
  if (missions.length < 2)
    for (const t of ranked.filter(t => t.goodness >= 0).slice(0, 2 - missions.length))
      missions.push({ id: t.id, playlist: t.playlist,
        text: EN()
          ? cap(t.label) + ' in ' + t.playlist + ': stay ' + (t.direction > 0 ? 'above' : 'below') +
            ' your normal ' + M.fmt(t.id, t.baselineAvg) + ' again (today ' + M.fmt(t.id, t.sessionAvg) + ')'
          : cap(t.label) + ' i ' + t.playlist + ': hold dig ' + (t.direction > 0 ? 'over' : 'under') +
            ' din normal ' + M.fmt(t.id, t.baselineAvg) + ' igen (i dag ' + M.fmt(t.id, t.sessionAvg) + ')' });

  // --- training packs: measured couplings from the curated bank (packs.js),
  // worst weakness first. The four hardcoded packs this section carried since
  // M1 are retired 13/8-2026: packHistory showed the same three codes twenty
  // reports running, and the player had stopped opening them (the advice-line
  // habituation again). The bank got wider, the grounding did not get looser —
  // every candidate below is still justified with tonight's measured numbers.
  // Tier (8/9, tier.js): hver bank-bane skal passe spillerens vindue [tier-1,
  // tier+1]; ellers svarer en Prejump-bane med SAMME behov paa hans niveau
  // (packs.NEEDS), og begrundelsen siger behovet, banens niveau og hvad den
  // erstatter. Ejeren (Silver) faar praecis de baner han fik foer.
  const tierInfo = tierFor(trackedPid || (profile && profile.trackedPid) || '');
  const cands = [];
  const en = EN();
  const takenCodes = () => new Set(cands.map(c => c.code));
  for (const t of ranked){
    if (t.goodness >= 0) continue;
    for (const p0 of bank.forMetric(t.id)){
      const p = fitOrSub(p0, t.id, tierInfo, takenCodes());
      if (!p || cands.some(c => c.code === p.code)) continue;
      cands.push({ ...p, score: -t.goodness,
        reason: (en
          ? cap(t.label) + ' in ' + t.playlist + ': ' + M.fmt(t.id, t.sessionAvg) + ' on average tonight against your normal '
            + M.fmt(t.id, t.baselineAvg) + ' (' + pctS(t.deltaPct) + ') — ' + (p.whatEn || p.what) + '.'
          : cap(t.label) + ' i ' + t.playlist + ': ' + M.fmt(t.id, t.sessionAvg) + ' i snit i aften mod normalt '
            + M.fmt(t.id, t.baselineAvg) + ' (' + pctS(t.deltaPct) + ') — ' + p.what + '.') + subReason(p, tierInfo, en) });
    }
  }
  if (earlyConceded >= 1)
    for (const p0 of bank.forSignal('earlyConceded')){
      const p = fitOrSub(p0, 'earlyConceded', tierInfo, takenCodes());
      if (!p || cands.some(c => c.code === p.code)) continue;
      cands.push({ ...p, score: earlyConceded * 0.05,
        reason: (en
          ? earlyConceded + ' goal' + (earlyConceded > 1 ? 's' : '') + ' conceded in the first minute of a match (cold start) — ' + (p.whatEn || p.what) + '.'
          : earlyConceded + ' mål indkasseret i kampens første minut (kold start) — ' + p.what + '.') + subReason(p, tierInfo, en) });
    }
  if (totShots >= 5 && conv !== null && conv <= 0.30)
    for (const p0 of bank.forSignal('conversion')){
      const p = fitOrSub(p0, 'conversion', tierInfo, takenCodes());
      if (!p || cands.some(c => c.code === p.code)) continue;
      cands.push({ ...p, score: 0.32 - conv,
        reason: (en
          ? totGoals + ' goals on ' + totShots + ' shots (' + Math.round(conv * 100) + '%) tonight — ' + (p.whatEn || p.what) + '.'
          : totGoals + ' mål på ' + totShots + ' skud (' + Math.round(conv * 100) + '%) i aften — ' + p.what + '.') + subReason(p, tierInfo, en) });
    }
  // "Slå din egen score" var en falsk lovning: spillet viser INGEN score/tid i
  // træningspakker (brugerens rettelse 30/7 — det gælder alle pakker). Det
  // eneste målbare er trackerens egen registrering af runden.
  const groundShots = fitOrSub(bank.byId('ground_shots'), 'conversion', tierInfo, takenCodes());
  if (groundShots && !cands.some(c => c.code === groundShots.code))
    cands.push({ ...groundShots, score: 0.01,
      reason: (en
        ? (totShots ? totGoals + ' goals on ' + totShots + ' shots tonight — ' : totTouches + ' touches tonight — ') +
          'placement practice; the game shows no score in packs, but the tracker measures your round itself.'
        : (totShots ? totGoals + ' mål på ' + totShots + ' skud i aften — ' : totTouches + ' touches i aften — ') +
          'placeringstræning; spillet viser ingen score i pakker, men trackeren måler selv din runde.') + subReason(groundShots, tierInfo, en) });
  cands.sort((a, b) => b.score - a.score);   // stable, so equal scores keep worst-weakness-first order
  let packs = cands.slice(0, 3);
  // rotation: never repeat the primary pack from the previous report
  const prevEntry = state.packHistory.length ? state.packHistory[state.packHistory.length - 1] : null;
  const lastPack = prevEntry ? prevEntry.pack : null;
  if (packs.length && packs[0].code === lastPack){
    if (packs.length > 1){ const t = packs[0]; packs[0] = packs[1]; packs[1] = t; }
    else {
      const alt = fitOrSub(bank.byId('bronze_silver'), 'kickoff_self_ft', tierInfo, new Set([packs[0].code]));
      if (alt && alt.code !== packs[0].code)
        packs = [{ ...alt, score: 0,
          reason: (en
            ? ms.length + ' matches tonight — basic first-touch training as variation.'
            : ms.length + ' kampe i aften — grundtræning af første touch som variation.') + subReason(alt, tierInfo, en) }, packs[0]];
    }
  }
  // at most ONE variety pack, appended AFTER the measured picks — spice, never
  // the main course, and never the same pack two reports in a row
  const prevShown = prevEntry
    ? (Array.isArray(prevEntry.shown) ? prevEntry.shown : [prevEntry.pack]).concat(prevEntry.variety || [])
    : [];
  const variety = pickVariety(packs, prevShown, ranked, earlyConceded, tierInfo);
  if (variety) packs.push(variety);
  const slim = p => {
    const o = p.variety ? { name: p.name, code: p.code, reason: p.reason, variety: true } : { name: p.name, code: p.code, reason: p.reason };
    if (p.difficulty) o.difficulty = p.difficulty;      // katalogets niveau (8/9) — kun paa Prejump-erstatninger
    if (p.substitute) o.substitute = p.substitute;
    return o;
  };
  packs = packs.map(slim);

  // --- baneradaren (7/9, §5): EEN radar-bane. Forsvar hvis session-gaten er
  // bestaaet, ellers angreb, ellers ingen — men report.radar baerer altid
  // gate-teksten. Plads 2 efter den primaere maalte kobling; plads 1 naar
  // ingen moden metrik ligger under normalen (saa er der ingen maalt
  // svaghed at staa bag); altid foer afvekslingen. Saves staar baade i
  // earlyConceded-koblingen og i D1-puljen: er radar-banens kode allerede i
  // rapporten, viger det maalte kort (radar-teksten siger hvorfra) — een
  // kode, eet kort. Radar-kortet tager saa det maalte korts plads (aldrig
  // laengere nede), saa et sammenfald med den primaere kobling ikke stumt
  // rykker nr. 2 op paa plads 1 bag den, og det maalte korts begrundelse
  // (fx kold-start-tallet) foelger med som anden saetning.
  let radarSection = null;
  try{
    const files = all.map(r => r.file).filter(Boolean);
    const owner = { pid: trackedPid || (profile && profile.trackedPid) || '', name: (profile && profile.trackedName) || '' };
    const rr = radarFor(files, owner, tierInfo);
    if (rr){
      radarSection = rr.section;
      if (rr.entry){
        let at = weakest.length ? 1 : 0;
        const ci = packs.findIndex(p => p.code === rr.entry.code);
        if (ci >= 0){
          at = Math.min(at, ci);
          if (!packs[ci].variety && packs[ci].reason) rr.entry.reason += ' ' + packs[ci].reason;
          packs = packs.filter((p, i) => i !== ci);
        }
        const vi = packs.findIndex(p => p.variety);
        if (vi >= 0) at = Math.min(at, vi);
        packs.splice(Math.min(at, packs.length), 0, rr.entry);
      }
    }
  }catch(e){ log('[radar] sessionens radar sprang over: ' + (e.message || e)); radarSection = null; }
  const radarPack = packs.find(p => p.radar) || null;
  // den primaere = foerste maalte kort; radar-banen paa plads 0 er det aldrig
  const primary = primaryOf(packs);

  // --- strategy notes: max 2, only from the source-backed rule library.
  // The instruction itself comes from the bank (19/8): a deterministic pick
  // seeded by the session name, so the report reads the same every time it
  // is rebuilt, and a new evening may draw another guide for the same
  // metric. Its verbatim quote rides along (null when the entry has none);
  // the rule's own advice stays the fallback.
  const notes = [];
  for (const t of ranked){
    if (notes.length >= 2) break;
    if (t.goodness >= -SIG_FLOOR) continue;            // within his normal: no note (22/9)
    const rule = RULES.find(r => r.metric === t.id);
    if (!rule) continue;
    const lang = EN() ? 'en' : 'da';
    const guide = persona.guideFor(t.id, (name || '') + '|' + t.id);
    const entry = guide ? persona.BANK_BY_ID.get(guide.id) : null;
    const adv = entry ? persona.adviceFrom(entry, lang, rule.id) : null;
    notes.push({
      text: EN()
        ? cap(t.label) + ' (' + t.playlist + '): ' + M.fmt(t.id, t.sessionAvg) + ' on average tonight against your normal ' + M.fmt(t.id, t.baselineAvg) + '.'
        : cap(t.label) + ' (' + t.playlist + '): ' + M.fmt(t.id, t.sessionAvg) + ' i snit i aften mod normalt ' + M.fmt(t.id, t.baselineAvg) + '.',
      advice: adv ? adv.text
        : ((EN() && rule.advice_en) || rule.advice)({ value: t.sessionAvg, baseline: { mean: t.baselineAvg }, evidence: {} }),
      source: adv ? adv.source : rule.source,
      quote: adv ? adv.quote : null
    });
  }
  // Cold starts (19/8): goals conceded in a match's first minute are counted
  // above (tilt.earlyConceded) and already pick the Saves pack; two or more
  // in one evening also earn a warm-up note from the bank — the player's own
  // measurement (27/7: an hour of packs, then a rank-up in two lists the same
  // evening) is the reason the warm-up is a standing recommendation.
  if (earlyConceded >= 2){
    const g = persona.guideFor('earlyConceded', (name || '') + '|earlyConceded');
    const e = g ? persona.BANK_BY_ID.get(g.id) : null;
    const adv = e ? persona.adviceFrom(e, EN() ? 'en' : 'da', null) : null;
    if (adv) notes.push({
      text: EN()
        ? earlyConceded + ' goals conceded in the first minute of a match tonight (cold start).'
        : earlyConceded + ' mål indkasseret i kampens første minut i aften (kold start).',
      advice: adv.text, source: adv.source, quote: adv.quote
    });
  }

  // --- headline + SSE lines (3 short Danish lines)
  const strongT = strongest.length ? byKey[strongest[0]] : null;
  const weakT = weakest.length ? byKey[weakest[0]] : null;
  const plStr = Object.keys(playlists).map(k => playlists[k].matches.length + '× ' + k).join(', ');
  // Phrase deltas by goodness, not raw sign: for "time under 15 boost" a -5%
  // change IS the improvement, and "(-5%)" next to "strongest" reads wrong.
  const goodTxt = t => EN() ? absPct(t.goodness) + ' better than your normal in ' + t.playlist
                            : absPct(t.goodness) + ' bedre end normalt i ' + t.playlist;
  // "worse", never "below" (22/9, audit voice-07): on lower-is-better metrics
  // the value ROSE ("time below 15 boost 18% below your normal" when it went
  // 31% -> 37%). A share metric quotes its two values: "71% below" for 13%
  // against 44% reads as a fall of 71 points.
  const isShare = t => /%$/.test(M.fmt(t.id, t.sessionAvg));
  const badTxt = t => isShare(t)
    ? (EN() ? M.fmt(t.id, t.sessionAvg) + ' against your normal ' + M.fmt(t.id, t.baselineAvg) + ' in ' + t.playlist
            : M.fmt(t.id, t.sessionAvg) + ' mod normalt ' + M.fmt(t.id, t.baselineAvg) + ' i ' + t.playlist)
    : (EN() ? absPct(t.goodness) + ' worse than your normal in ' + t.playlist
            : absPct(t.goodness) + ' dårligere end normalt i ' + t.playlist);
  const headline = EN()
    ? (stop
      ? wl.w + 'W-' + wl.l + 'L — touch power fell ' + absPct(drift.pct) + ' along the way. Consider stopping.'
      : weakT
        ? wl.w + 'W-' + wl.l + 'L — weakest: ' + weakT.label + ' (' + badTxt(weakT) + ').'
        : ranked.length
          ? wl.w + 'W-' + wl.l + 'L across ' + ms.length + ' matches — no weak spot beyond your normal.'
          : wl.w + 'W-' + wl.l + 'L across ' + ms.length + ' matches.')
    : (stop
      ? wl.w + 'W-' + wl.l + 'L — touchkraften faldt ' + absPct(drift.pct) + ' undervejs. Overvej at stoppe.'
      : weakT
        ? wl.w + 'W-' + wl.l + 'L — svagest: ' + weakT.label + ' (' + badTxt(weakT) + ').'
        : ranked.length
          ? wl.w + 'W-' + wl.l + 'L over ' + ms.length + ' kampe — intet svagt punkt uden for din normal.'
          : wl.w + 'W-' + wl.l + 'L over ' + ms.length + ' kampe.');
  const strongBit = strongT ? (EN() ? 'Strongest: ' : 'Stærkest: ') + strongT.label + ' (' + goodTxt(strongT) + ')' : '';
  const weakBit = weakT ? (EN() ? 'weakest: ' : 'svagest: ') + weakT.label + ' (' + badTxt(weakT) + ')' : '';
  const lines = EN()
    ? [
      'Session over: ' + ms.length + ' matches, ' + wl.w + 'W-' + wl.l + 'L (' + plStr + ').',
      strongT || weakT
        ? cap([strongBit, weakBit].filter(Boolean).join(' · ')) + '.'
        : ranked.length ? 'No measurement more than 5% from your normal tonight.'
        : 'Baseline still building — metric trends arrive once your normal is in place.',
      primary ? 'Primary training pack: ' + primary.name + ' (' + primary.code + ').' : 'The report is ready.'
    ]
    : [
      'Session slut: ' + ms.length + ' kampe, ' + wl.w + 'W-' + wl.l + 'L (' + plStr + ').',
      strongT || weakT                              // show whichever side exists
        ? cap([strongBit, weakBit].filter(Boolean).join(' · ')) + '.'
        : ranked.length ? 'Ingen måling mere end 5 % fra din normal i aften.'
        : 'Baseline under opbygning — metrik-trends kommer, når din normal er på plads.',
      primary ? 'Primær træningsbane: ' + primary.name + ' (' + primary.code + ').' : 'Rapporten er klar.'
    ];

  const durationMin = Math.max(0, Math.round((Date.parse(all[all.length - 1].endedAt) - Date.parse(all[0].startedAt)) / 60000));
  if (privateMs.length)
    lines[0] = lines[0].replace(/\.$/, '') + (EN()
      ? ' · ' + privateMs.length + ' private lobb' + (privateMs.length === 1 ? 'y' : 'ies') + ' shown, not counted.'
      : ' · ' + privateMs.length + ' privat' + (privateMs.length === 1 ? '' : 'e') + ' lobby' + (privateMs.length === 1 ? '' : 'er') + ' vist, ikke talt.');
  if (mutatorMs.length)   // per kind (17/9): "3 med ubegrænset boost — … · 1 med hurtig bold — …"
    lines[0] = lines[0].replace(/\.$/, '') + ' · ' + M.mutatorSummary(mutatorMs.map(r => r.mutators), EN()) + '.';
  // radar-banen naevnes for sig (7/9): navn + kode ordret fra valget
  let headlineOut = headline;
  if (radarPack){
    lines.push((EN() ? 'Radar pack: ' : 'Radar-bane: ') + radarPack.name + ' (' + radarPack.code + ').');
    headlineOut = headline + (EN() ? ' Radar pack: ' : ' Radar-bane: ') + radarPack.name + '.';
  }

  return {
    schema: 'session/1',
    packVersion: (profile && profile.packVersion) || null,
    at: now.toISOString(), name, reason,
    url: URL_BASE + name + '.html',
    startedAt: all[0].startedAt, endedAt: all[all.length - 1].endedAt, durationMin,
    matches: ms.map(r => ({ file: r.file, playlist: r.playlist, score: r.score, result: r.result,
      startedAt: r.startedAt, endedAt: r.endedAt, me: r.me, mutators: r.mutators || [] })),
    // counted, but with no boost/movement/touch-power numbers (6/9) — see mutatorMs
    mutatorMatches: mutatorMs.length,
    // shown, never counted (user's decision 15/8): what the evening also held
    privateMatches: privateMs.map(r => ({ file: r.file, playlist: r.playlist, matchType: r.matchType || null,
      score: r.score, myTeam: typeof r.myTeam === 'number' ? r.myTeam : 0, result: r.result,
      startedAt: r.startedAt, endedAt: r.endedAt, me: r.me })),
    wl, playlists, totals: { goals: totGoals, shots: totShots, conversion: conv },
    trends, strongest, weakest, tilt, missions, packs, notes, headline: headlineOut, lines,
    // baneradaren (7/9): aftenens skudsteder, gates, markerede zoner og valget — null naar modulet mangler
    radar: radarSection,
    // spillerens tier og vindue (8/9): hvilket niveau banerne er valgt til, og hvorfra ranken kom
    tier: tierInfo
  };
}

/* ---------------- HTML rendering (single dark self-contained page, Danish) ---------------- */

function esc(s){
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
/* Score from the player's perspective ("dig–dem"), so a win never reads 3–4. */
function myScore(m){
  const s = m.score || [0, 0];
  return m.myTeam === 1 ? s[1] + '–' + s[0] : s[0] + '–' + s[1];
}
function hhmm(iso){
  const d = new Date(iso), p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}
const MONTHS = ['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'december'];
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
function danishDate(iso, en){
  const d = new Date(iso);
  return en ? d.getDate() + ' ' + MONTHS_EN[d.getMonth()] + ' ' + d.getFullYear()
            : d.getDate() + '. ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear();
}

function renderHTML(r){
  const en = EN();   // rammen foelger motorens sprog (26/8) — som weekly
  const durText = r.durationMin >= 60
    ? Math.floor(r.durationMin / 60) + (en ? ' h ' : ' t ') + (r.durationMin % 60) + ' min'
    : r.durationMin + ' min';

  // Hero tiles (22/9, audit UI-10): the four numbers a screenshot should carry.
  // An MMR tile appears only when buildReport hands over r.mmr — measured
  // points inside [startedAt, endedAt + 10 min], one entry per playlist:
  // [{ playlist: '2v2', from: 425, to: 440 }]. Without it: no tile, no guess.
  const tile = (v, label, cls) => '<div class="hero-t"><b' + (cls ? ' class="' + cls + '"' : '') + '>' + v + '</b><span>' + label + '</span></div>';
  const conv = r.totals.conversion !== null ? ' · ' + Math.round(r.totals.conversion * 100) + '%' : '';
  const mmrTiles = (Array.isArray(r.mmr) ? r.mmr : [])
    .filter(x => x && Number.isFinite(x.from) && Number.isFinite(x.to) && typeof x.playlist === 'string')
    .map(x => { const d = x.to - x.from;
      return tile((d > 0 ? '+' : '') + d, 'MMR ' + esc(x.playlist) + ' · ' + x.to, d > 0 ? 'up' : d < 0 ? 'dn' : ''); }).join('');
  const heroHtml = '<div class="hero">' +
    tile(r.wl.w + '–' + r.wl.l + (r.wl.u ? '–' + r.wl.u + '?' : ''), en ? 'Won – lost' : 'Vundet – tabt') +
    tile(r.matches.length, en ? 'Matches' : 'Kampe') +
    tile(r.totals.goals, (en ? 'Goals · ' : 'Mål · ') + r.totals.shots + (en ? ' shots' : ' skud') + conv) +
    tile(durText, en ? 'Played' : 'Spillet') +
    mmrTiles + '</div>\n';

  const stopBanner = r.tilt.stop
    ? '<div class="card stop"><strong>' + (en ? 'Tilt guard' : 'Tilt-vagt') + '</strong><p>' + esc(r.tilt.stopText) + '</p></div>'
    : '';

  const plCards = Object.keys(r.playlists).map(k => {
    const pl = r.playlists[k];
    const rows = pl.matches.map(m =>
      '<tr><td>' + hhmm(m.startedAt) +
      (M.hasMutator(m.mutators) ? ' <span class="tag">' + esc(M.mutatorLabel(m.mutators, en)) + '</span>' : '') + '</td>' +
      '<td class="' + (m.result === 'W' ? 'W' : m.result === 'L' ? 'L' : 'muted') + '">' + (m.result || '–') + '</td>' +
      '<td class="num">' + myScore(m) + '</td>' +
      '<td class="num">' + m.me.goals + '</td><td class="num">' + m.me.assists + '</td>' +
      '<td class="num">' + m.me.saves + '</td><td class="num">' + m.me.shots + '</td>' +
      '<td class="num">' + m.me.touches + '</td></tr>').join('');
    return '<div class="card"><div class="plhead"><strong>' + esc(k) + '</strong>' +
      '<span class="chip">' + pl.w + 'W–' + pl.l + 'L' + (pl.u ? '–' + pl.u + '?' : '') + '</span>' +
      '<span class="chip">' + pl.goals + (en ? ' goals / ' : ' mål / ') + pl.shots + (en ? ' shots' : ' skud') +
      (pl.conversion !== null ? ' · ' + Math.round(pl.conversion * 100) + (en ? '% conversion' : '% konvertering') : '') + '</span></div>' +
      '<div class="scroll"><table><thead><tr>' + (en
        ? '<th>Start</th><th>Res.</th><th class="num">Score</th><th class="num">Goals</th><th class="num">Ast.</th><th class="num">Saves</th><th class="num">Shots</th><th class="num">Touch</th>'
        : '<th>Start</th><th>Res.</th><th class="num">Score</th><th class="num">Mål</th><th class="num">Ass.</th><th class="num">Redn.</th><th class="num">Skud</th><th class="num">Touch</th>') + '</tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div></div>';
  }).join('');
  // Private lobbies: shown so the evening is told whole, tagged so nobody
  // reads them into the numbers above (they are in none of them).
  const privRows = (r.privateMatches || []).map(m =>
    '<tr><td>' + hhmm(m.startedAt) + '</td><td>' + esc(m.playlist || '–') + ' <span class="tag">' + (en ? 'private' : 'privat') + '</span></td>' +
    '<td>' + esc(m.matchType || (en ? 'private' : 'privat')) + '</td>' +
    '<td class="' + (m.result === 'W' ? 'W' : m.result === 'L' ? 'L' : 'muted') + '">' + (m.result || '–') + '</td>' +
    '<td class="num">' + myScore(m) + '</td>' +
    '<td class="num">' + m.me.goals + '</td><td class="num">' + m.me.shots + '</td><td class="num">' + m.me.touches + '</td></tr>').join('');
  // Mutators (6/9 boost, 17/9 ball): named, not hidden — the rows above carry
  // the tag, this says what each tag means for the numbers. Counted per kind
  // from the rows; a report stored before 17/9 carries only the count, and
  // that count was unlimited boost — the only mutator that existed then.
  const mutN = r.mutatorMatches | 0;
  const kinds = M.mutatorCounts((Array.isArray(r.matches) ? r.matches : []).map(m => m.mutators));
  if (!Object.keys(kinds).length && mutN) kinds.unlimited_boost = mutN;
  const ubN = kinds.unlimited_boost | 0, fbN = kinds.ball_max_speed | 0, rcN = kinds.boost_recharge | 0;
  const mutNote = (rcN
    ? '<p class="muted" style="font-size:12.5px">' + (en
      ? rcN + (rcN === 1 ? ' match' : ' matches') + ' with <strong>recharging boost</strong> (mutator "Boost Amount: Recharge"): boost, distance and touch power are not measured for ' + (rcN === 1 ? 'it' : 'them') + ' — the tank refills itself, so boost management, driving and a hard touch are the mutator’s, not yours — and enter neither trends, missions, the touch-power drift nor your normal. W/L, goals, first touches on kickoffs, touches and demos still count.'
      : rcN + (rcN === 1 ? ' kamp' : ' kampe') + ' med <strong>genopladende boost</strong> (mutatoren "Boost Amount: Recharge"): boost, afstand og slagkraft er ikke målt for ' + (rcN === 1 ? 'den' : 'dem') + ' — tanken fylder sig selv, så boost-styring, kørsel og et hårdt touch er mutatorens, ikke dine — og indgår hverken i trends, missioner, touchkraft-driften eller din normal. W/L, mål, førstetouch på kickoffs, touches og demoer tæller stadig.') + '</p>'
    : '') + (ubN
    ? '<p class="muted" style="font-size:12.5px">' + (en
      ? ubN + (ubN === 1 ? ' match' : ' matches') + ' with <strong>unlimited boost</strong> (mutator): boost, distance and touch power are not measured for ' + (ubN === 1 ? 'it' : 'them') + ' — with the boost pinned at 100 the car is always at full speed, so a hard touch is the mutator’s, not yours — and enter neither trends, missions, the touch-power drift nor your normal. W/L, goals, first touches on kickoffs, touches and demos still count.'
      : ubN + (ubN === 1 ? ' kamp' : ' kampe') + ' med <strong>ubegrænset boost</strong> (mutator): boost, afstand og slagkraft er ikke målt for ' + (ubN === 1 ? 'den' : 'dem') + ' — med boosten låst på 100 kører bilen altid i fuld fart, så et hårdt touch er mutatorens, ikke dit — og indgår hverken i trends, missioner, touchkraft-driften eller din normal. W/L, mål, førstetouch på kickoffs, touches og demoer tæller stadig.') + '</p>'
    : '') + (fbN
    ? '<p class="muted" style="font-size:12.5px">' + (en
      ? fbN + (fbN === 1 ? ' match' : ' matches') + ' with a <strong>fast ball</strong> (mutator "Ball Max Speed"): touch power — average, hardest and kickoff touch — is not measured for ' + (fbN === 1 ? 'it' : 'them') + ': the ball’s speed off a touch is the mutator’s ceiling, not your power, and enters neither trends, missions, the touch-power drift nor your normal. Boost, distance, W/L, goals, first touches on kickoffs, touches and demos still count.'
      : fbN + (fbN === 1 ? ' kamp' : ' kampe') + ' med <strong>hurtig bold</strong> (mutatoren "Ball Max Speed"): slagkraft — touchkraft, hårdeste touch og kickoff-touchkraft — er ikke målt for ' + (fbN === 1 ? 'den' : 'dem') + ': boldens fart efter et touch er mutatorens loft, ikke din kraft, og indgår hverken i trends, missioner, touchkraft-driften eller din normal. Boost, afstand, W/L, mål, førstetouch på kickoffs, touches og demoer tæller stadig.') + '</p>'
    : '');
  const privCard = privRows
    ? '<div class="card"><div class="plhead"><strong>' + (en ? 'Private lobbies' : 'Private lobbyer') + '</strong><span class="chip">' + (en ? 'shown, not counted' : 'vist, ikke talt') + '</span></div>' +
      '<div class="scroll"><table><thead><tr><th>Start</th><th>Playlist</th><th>Type</th><th>Res.</th><th class="num">Score</th><th class="num">' + (en ? 'Goals' : 'Mål') + '</th><th class="num">' + (en ? 'Shots' : 'Skud') + '</th><th class="num">Touch</th></tr></thead>' +
      '<tbody>' + privRows + '</tbody></table></div>' +
      '<p class="muted" style="font-size:12.5px">' + (en
        ? 'A private lobby is whoever the host invited, at whatever level the host chose — it enters neither W/L, trends, missions nor your normal.'
        : 'En privat lobby er hvem værten inviterede, på det niveau værten valgte — den indgår hverken i W/L, trends, missioner eller din normal.') + '</p></div>'
    : '';

  const trendRows = r.trends.length ? r.trends.map(t => {
    const k = (t.playlist || '') + '|' + t.id;
    const mark = r.weakest.includes(k) ? ' <span class="tag bad">' + (en ? 'weakest' : 'svagest') + '</span>'
      : r.strongest.includes(k) ? ' <span class="tag good">' + (en ? 'strongest' : 'stærkest') + '</span>'
      : t.mature === false ? ' <span class="tag">baseline ' + t.baselineN + '/' + M.MIN_BASELINE + '</span>' : '';
    // Δ column (22/9, audit UI-02). Colour only where the engine gives a
    // verdict: a ranked metric beyond the noise floor, or a noPct count with a
    // direction. A share metric the engine does not rank shows its move in
    // percentage points, uncoloured: "+0" for 25% -> 29% was the old reading,
    // and direction-0 metrics (time off the ground) came out green.
    const verdictCls = g => Math.abs(g) < SIG_FLOOR ? 'muted' : (g >= 0 ? 'b-good' : 'b-bad');
    const isPct = /%$/.test(M.fmt(t.id, t.sessionAvg));
    const hasDelta = t.delta !== null && t.delta !== undefined && Number.isFinite(t.delta);
    const delta = t.deltaPct !== null
      ? '<td class="num ' + verdictCls(t.goodness) + '">' + pctS(t.deltaPct) + '</td>'
      : hasDelta && M.DEFS[t.id].noPct     // absolute for noPct metrics (signed counts)
        ? '<td class="num ' + (t.direction ? (t.delta * t.direction >= 0 ? 'b-good' : 'b-bad') : 'muted') + '">' +
          (t.delta >= 0 ? '+' : '') + (Math.round(t.delta * 10) / 10) + '</td>'
        : hasDelta && isPct
          ? '<td class="num muted" title="' + (en ? 'percentage points' : 'procentpoint') + '">' +
            (t.delta >= 0 ? '+' : '') + Math.round(t.delta * 100) + ' pp</td>'
          : '<td class="num muted">–</td>';
    return '<tr><td>' + esc(cap(t.label)) + mark + '</td>' +
      '<td>' + esc(t.playlist || '–') + '</td>' +
      '<td class="num">' + M.fmt(t.id, t.sessionAvg) + '</td>' +
      '<td class="num">' + (t.baselineAvg === null ? '–' : M.fmt(t.id, t.baselineAvg)) + '</td>' +
      delta + '<td class="num muted">' + t.n + '</td></tr>';
  }).join('') : '<tr><td colspan="6" class="muted">' + (en ? 'No metrics with data in this session.' : 'Ingen metrikker med data i denne session.') + '</td></tr>';

  const seqChips = r.tilt.sequence.split(' ').map(x =>
    '<span class="seq ' + (x === 'W' ? 'W' : x === 'L' ? 'L' : '') + '">' + esc(x) + '</span>').join('');
  const driftHtml = r.tilt.drift
    ? (en
      ? (Number.isFinite(r.tilt.drift.firstRatio) ? 'Touch power against your normal' : 'Touch power average') + ', first half of the matches: <strong>' + ratioTxt(r.tilt.drift, 1) +
        '</strong> · second half: <strong>' + ratioTxt(r.tilt.drift, 2) +
        '</strong> (drift <strong>' + pctS(r.tilt.drift.pct) + '</strong>).'
      : (Number.isFinite(r.tilt.drift.firstRatio) ? 'Touchkraft mod din normal' : 'Touchkraft-snit') + ', kampene i første halvdel: <strong>' + ratioTxt(r.tilt.drift, 1) +
        '</strong> · sidste halvdel: <strong>' + ratioTxt(r.tilt.drift, 2) +
        '</strong> (drift <strong>' + pctS(r.tilt.drift.pct) + '</strong>).')
    : (en ? 'Touch power drift: too few measurements to compare the session’s halves.'
          : 'Touchkraft-drift: for få målinger til at sammenligne sessionens halvdele.');

  const missionsHtml = r.missions.length
    ? '<ol class="missions">' + r.missions.map(m => '<li>' + esc(m.text) + '</li>').join('') + '</ol>'
    : '<p class="muted">' + ((r.trends || []).some(t => t.mature)
      ? (en ? 'No measurement more than 5% from your normal tonight — no mission needed.'
            : 'Ingen måling mere end 5 % fra din normal i aften — ingen mission nødvendig.')
      : (en ? 'Baseline still building — missions arrive once your normal is in place.'
            : 'Baseline under opbygning — missioner kommer, når din normal er på plads.')) + '</p>';

  // 'Primær:' foelger det foerste maalte kort — staar radar-banen paa plads 0,
  // er det kortet paa plads 1 (7/9)
  const primary = primaryOf(r.packs);
  // spillerens niveau (8/9): een linje over banerne — vinduet, og hvor ranken kom fra
  const tierHtml = r.tier && r.tier.reason ? '<p class="muted">' + esc(r.tier.reason[en ? 'en' : 'da']) + '</p>' : '';
  const packsHtml = r.packs.map(p =>
    '<div class="card"><div class="plhead"><strong>' + (p.radar ? 'Radar: ' : p === primary ? (en ? 'Primary: ' : 'Primær: ') : p.variety ? (en ? 'Variety: ' : 'Afveksling: ') : '') + esc(p.name) +
    '</strong>' + (p.difficulty ? '<span class="chip">' + esc(p.difficulty) + '</span>' : '') + '<span class="code">' + esc(p.code) + '</span></div>' +
    '<p>' + esc(p.reason) + '</p></div>').join('');

  // Baneradaren (7/9, §6): linjen under kamptabellen — hvorfra aftenens maal
  // kom, og gate-teksten naar ingen bane blev valgt. Rapporter fra foer 7/9
  // har intet radar-felt og faar ingen linje.
  const rd = r.radar || null;
  let radarHtml = '';
  if (rd && rd.conceded){
    const key = en ? 'en' : 'da';
    let gateTxt = '';
    if (!rd.pick && rd.why){
      const d = rd.why.def && rd.why.def[key], o = rd.why.off && rd.why.off[key];
      gateTxt = (en ? 'No radar pack tonight — defence: ' : 'Ingen radar-bane i aften — forsvar: ') + (d || '–')
        + (o ? (en ? '; attack: ' : '; angreb: ') + o : '') + '.';
    } else if (rd.pick && rd.why && rd.pick.family === 'off' && rd.why.def && rd.why.def[key]){
      gateTxt = (en ? 'Defence: ' : 'Forsvar: ') + rd.why.def[key] + (en ? ' — the radar pack is the attacking one.' : ' — radar-banen er angrebets.');
    }
    radarHtml = '<p class="muted" style="font-size:12.5px">' + esc(concededLine(rd, en)) + (gateTxt ? '<br>' + esc(gateTxt) : '') + '</p>';
  }

  const notesHtml = r.notes.length ? r.notes.map(n =>
    '<div class="card"><p>' + esc(n.text) + '</p><p class="advice">' + esc(n.advice) + '</p>' +
    (n.quote && n.quote.text ? '<p class="quote">“' + esc(n.quote.text) + '”' + (n.quote.by ? ' <span class="by">— ' + esc(n.quote.by) + '</span>' : '') + '</p>' : '') +
    (n.source ? '<p class="src">' + (en ? 'Source: ' : 'Kilde: ') + '<a href="' + esc(n.source.url) + '" rel="noopener">' + esc(n.source.title) + '</a></p>' : '') + '</div>').join('')
    : '<p class="muted">' + (en
      ? 'No strategy notes tonight — no sourced rule matches the session’s weak points.'
      : 'Ingen strateginoter i aften — ingen kildebelagt regel matcher sessionens svage punkter.') + '</p>';

  return reportTheme.htmlOpen((en ? 'en' : 'da')) + '<head><meta charset="utf-8">\n' +
    reportTheme.BOOT + '\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>' + (en ? 'Session report — ' : 'Session-rapport — ') + esc(danishDate(r.startedAt, en)) + '</title>\n' +
    '<style>\n' +
    /* NITRO (27/8) — samme plade som ugerapporten og trackeren. Selvstaendig
     * fil: ingen billed-afhaengighed, og fonten er progressiv (findes naar
     * rapporten laeses fra /reports/, falder ellers tilbage til Segoe UI). */
    '@font-face{font-family:"Archivo";src:url("/archivo-var.woff2") format("woff2"),url("../archivo-var.woff2") format("woff2");font-weight:100 900;font-stretch:62% 125%;font-display:swap}\n' +
    ':root{--bg:#05080F;--panel:#16233E;--panel2:#0B1424;--line:rgba(150,175,210,.13);--text:#EAF2FF;--muted:#9BA8BE;--good:#35D08C;--bad:#F85149;--accent:#3FB3FF;--warn:#FFC94A;--teal:#27D9C0;--cut:13px;' +
      '--chamfer:inset 0 1px 0 rgba(196,224,255,.24),inset 1px 0 0 rgba(196,224,255,.11),inset -1px 0 0 rgba(0,0,0,.38),inset 0 -1px 0 rgba(0,0,0,.60);' +
      '--e2:0 1px 0 rgba(0,0,0,.85),0 2px 4px rgba(0,0,0,.55),0 10px 22px rgba(0,0,0,.38)}\n' +
    '*{box-sizing:border-box;margin:0;padding:0}\n' +
    'body{background:radial-gradient(120% 60% at 50% -10%,rgba(120,160,215,.13),transparent 60%),linear-gradient(180deg,#0A1120 0%,#05080F 46%,#03050A 100%),var(--bg);background-attachment:fixed;' +
      'color:var(--text);font-family:"Archivo","Segoe UI",system-ui,sans-serif;font-size:15px;line-height:1.55;font-stretch:100%;font-weight:420;padding:26px 14px;min-height:100vh}\n' +
    '.wrap{max-width:880px;margin:0 auto}\n' +
    'h1{font-size:25px;font-stretch:78%;font-weight:850;letter-spacing:.03em;margin-bottom:4px}\n' +
    'h2{font-size:11.5px;font-stretch:72%;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);margin:28px 0 10px;display:flex;align-items:center;gap:9px}\n' +
    'h2::before{content:"";width:3px;height:11px;flex:none;background:linear-gradient(180deg,var(--teal),#0E6C60)}\n' +
    'h2::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,rgba(150,175,210,.20),transparent 78%)}\n' +
    '.sub{color:var(--muted);margin-bottom:12px;font-size:13.5px}\n' +
    '.card{background:linear-gradient(187deg,rgba(255,255,255,.05) 0%,rgba(255,255,255,.01) 34%,rgba(0,0,0,.06) 58%,rgba(190,220,255,.02) 100%),linear-gradient(163deg,#1E2B47 0%,#16233E 44%,#0A1322 100%);' +
      'border:1px solid var(--line);border-radius:3px var(--cut) 3px 3px;padding:14px 16px;margin-bottom:10px;box-shadow:var(--chamfer),var(--e2)}\n' +
    '@supports (corner-shape:bevel){.card{corner-shape:round bevel round round}}\n' +
    '.card p{margin:6px 0 0}\n' +
    '.stop{border-color:rgba(255,201,74,.55);background:linear-gradient(163deg,#2A2110 0%,#1C1608 100%)}\n' +
    '.stop strong{color:var(--warn)}\n' +
    '.chip{display:inline-block;background:linear-gradient(180deg,rgba(20,32,54,.9),rgba(8,14,26,.94));border:1px solid var(--line);border-radius:2px;padding:3px 10px;margin:2px 6px 2px 0;font-size:11.5px;font-stretch:78%;font-weight:700;letter-spacing:.1em;text-transform:uppercase;white-space:nowrap;box-shadow:inset 0 1px 0 rgba(196,224,255,.07)}\n' +
    '.plhead{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:6px}\n' +
    '.plhead strong{margin-right:auto}\n' +
    'table{width:100%;border-collapse:collapse;font-size:13.5px}\n' +
    'th,td{padding:6px 8px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap}\n' +
    'th{color:var(--muted);font-size:9.5px;font-stretch:75%;font-weight:700;letter-spacing:.18em;text-transform:uppercase}\n' +
    'tr:last-child td{border-bottom:0}\n' +
    '.num{text-align:right;font-variant-numeric:tabular-nums;font-feature-settings:"tnum" 1;font-weight:640}\n' +
    '.muted{color:var(--muted)}\n' +
    '.b-good{color:var(--good);font-weight:600}.b-bad{color:var(--bad);font-weight:600}\n' +
    '.W{color:var(--good);font-weight:700}.L{color:var(--bad);font-weight:700}\n' +
    '.tag{font-size:11px;border-radius:5px;padding:1px 6px;vertical-align:1px}\n' +
    '.tag.bad{background:#2A1218;color:var(--bad)}.tag.good{background:#0E241D;color:var(--good)}\n' +
    '.seq{display:inline-block;min-width:26px;text-align:center;border-radius:6px;padding:2px 4px;margin-right:4px;background:var(--panel2);border:1px solid var(--line);font-weight:700}\n' +
    '.seq.W{color:var(--good)}.seq.L{color:var(--bad)}\n' +
    '.code{font-family:Consolas,monospace;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:2px 8px;font-size:13px}\n' +
    '.missions{margin:4px 0 0 20px}.missions li{margin:5px 0}\n' +
    '.advice{color:var(--accent)}\n' +
    '.quote{font-style:italic;color:var(--text);border-left:3px solid var(--accent);padding-left:10px;margin:8px 0 4px}.quote .by{font-style:normal;color:var(--muted);font-size:12.5px}\n' +
    '.src{font-size:12.5px;color:var(--muted)}\n' +
    '.src a{color:var(--accent);text-decoration:none}\n' +
    '.scroll{overflow-x:auto}\n' +
    'ul.tilt{margin:6px 0 0 20px}ul.tilt li{margin:4px 0}\n' +
    'footer{color:var(--muted);font-size:12.5px;margin-top:26px;border-top:1px solid var(--line);padding-top:12px}\n' +
    /* UI 5.5 (22/9, audit UI-10): identity + hero numbers. A screenshot of the
     * report travels without its URL, so the top of the page says what made it. */
    '.brand{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:11px;font-stretch:72%;font-weight:700;letter-spacing:.26em;text-transform:uppercase;color:var(--muted)}\n' +
    '.brand::before{content:"";width:18px;height:3px;flex:none;background:var(--teal)}\n' +
    '.brand b{color:var(--text);font-weight:800}\n' +
    '.hero{display:grid;grid-template-columns:repeat(auto-fit,minmax(128px,1fr));gap:8px;margin:14px 0 10px}\n' +
    '.hero-t{background:linear-gradient(180deg,rgba(255,255,255,.045),rgba(0,0,0,.10)),var(--panel);border:1px solid var(--line);border-radius:3px;padding:10px 12px 9px;box-shadow:var(--chamfer)}\n' +
    '.hero-t b{display:block;font-size:30px;font-stretch:112%;font-weight:850;line-height:1.05;letter-spacing:-.01em;font-variant-numeric:tabular-nums;color:var(--text);white-space:nowrap}\n' +
    '.hero-t b.up{color:var(--good)}.hero-t b.dn{color:var(--bad)}\n' +
    '.hero-t span{display:block;margin-top:4px;font-size:10.5px;font-stretch:75%;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:var(--muted)}\n' +
    reportTheme.CSS +
    '</style></head><body><div class="wrap">\n' +
    '<p class="brand"><b>RL Live Tracker</b> · ' + (en ? 'session report' : 'sessionsrapport') + '</p>\n' +
    '<h1>' + (en ? 'Tonight’s session' : 'Aftenens session') + '</h1>\n' +
    '<div class="sub">' + esc(danishDate(r.startedAt, en)) + ' · ' + hhmm(r.startedAt) + '–' + hhmm(r.endedAt) + '</div>\n' +
    heroHtml +
    (Object.keys(kinds).length
      ? '<div>' + Object.keys(kinds).map(k => '<span class="chip">' + esc(kinds[k] + ' × ' + M.mutatorLabel([k], en)) + '</span>').join('') + '</div>\n'
      : '') + stopBanner +
    '<h2>' + (en ? 'Summary per playlist' : 'Resumé pr. playlist') + '</h2>\n' + plCards + radarHtml + mutNote + privCard +
    '<h2>' + (en ? 'Metric trends against your normal' : 'Metrik-trends mod din normal') + '</h2>\n' +
    '<div class="card"><div class="scroll"><table><thead>' +
    '<tr><th>' + (en ? 'Metric' : 'Metrik') + '</th><th>Playlist</th><th class="num">' + (en ? 'Session average' : 'Session-snit') + '</th><th class="num">Normal</th><th class="num">Δ</th><th class="num">' + (en ? 'Matches' : 'Kampe') + '</th></tr>' +
    '</thead><tbody>' + trendRows + '</tbody></table></div>' +
    '<p class="muted" style="font-size:12.5px">' + (en
      ? 'Normal = your own running EWMA average per playlist (profile.json) — no external benchmarks.'
      : 'Normal = dit eget løbende EWMA-snit pr. playlist (profile.json) — ikke eksterne benchmarks.') + '</p></div>\n' +
    '<h2>' + (en ? 'Tilt analysis (measured patterns only)' : 'Tilt-analyse (kun målte mønstre)') + '</h2>\n' +
    '<div class="card">' +
    '<div>' + seqChips + '</div>' +
    '<ul class="tilt">' +
    '<li>' + driftHtml + '</li>' +
    '<li>' + (en ? 'Goals conceded in the first minute of a match: ' : 'Mål indkasseret i kampens første minut: ') + '<strong>' + r.tilt.earlyConceded + '</strong></li>' +
    '<li>' + (en ? 'The team’s goals in the final minute or overtime: ' : 'Holdets scoringer i sidste minut eller overtid: ') + '<strong>' + r.tilt.lateOwn + '</strong></li>' +
    '</ul>' +
    (r.tilt.stop ? '' : '<p class="muted">' + esc(r.tilt.stopText) + '</p>') +
    '</div>\n' +
    '<h2>' + (en ? 'Missions for next session' : 'Missioner til næste session') + '</h2>\n' +
    '<div class="card">' + missionsHtml + '</div>\n' +
    '<h2>' + (en ? 'Training packs for next session' : 'Træningsbaner til næste session') + '</h2>\n' + tierHtml + packsHtml +
    '<h2>' + (en ? 'Strategy notes' : 'Strateginoter') + '</h2>\n' + notesHtml +
    '<footer>' + (en
      ? 'Generated ' + esc(danishDate(r.at, en)) + ' at ' + hhmm(r.at) + ' · session report (' + esc(r.reason) + ') · every number is measured by the tracker — no invented benchmarks.'
      : 'Genereret ' + esc(danishDate(r.at)) + ' kl. ' + hhmm(r.at) + ' · session-rapport (' + esc(r.reason) + ') · alle tal er målt af trackeren — ingen opfundne benchmarks.') +
      '<br>RL Live Tracker · rltracker.gitato.net</footer>\n' +
    '</div></body></html>\n';
}

module.exports = { init, onMatch, onMatchStart, tick, onGameDisconnect, latest, current, files, rehome, renderHTML,
  _pauseEval: pauseEval, _pauseStep: pauseStep,   // eksponeret til test-harness
  // radar-replay (scripts/radar-replay.mjs) + session-radar.test.js: raekker, rapport og historik uden disk-flowet
  _rowOf: rowOf, _buildReport: buildReport, _recordPacks: recordPacks, _concededLine: concededLine };
