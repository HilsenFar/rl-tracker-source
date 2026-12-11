/* RL Director — test-feedback-uploader (KUN dev/test-builds, 30/7-2026).
 *
 * Sender nye kamp-digests og rapporter til en privat GitHub-repo i baggrunden,
 * så testeres data kan indgå i kalibreringen af metrikker og coaching.
 * Principperne er ikke til forhandling:
 *
 * - Kører KUN når feedback.json findes med enabled:true. Filen er udeladt af
 *   alle zips, står aldrig i PUBLIC_FILES og committes aldrig (den bærer et
 *   fint-skåret token til ÉN privat repo).
 * - Sender ALDRIG nøglefiler (rank-cache.json/director-ai.json/feedback.json
 *   selv) — og aldrig labels.json medmindre includeLabels:true (spillerens
 *   egne mærker er den mest private fil produktet skriver; eksplicit opt-in).
 * - En fejl må ALDRIG nå recorderen: alt er try/catch'et, og en fejlet
 *   upload udskydes bare til næste tick. En tabt kamp kan ikke genskabes;
 *   en tabt upload kan.
 * - Transporten er udskiftelig (kind: 'github' | 'http' | 'dry') uden at
 *   scanning/kø ændres. 'http' (11/8-2026) sender til vores egen collector
 *   (collector/collector.js) og er vejen der skalerer: GitHub-transporten
 *   kræver ét delt token og dør ved API-kvoten, http-transporten genererer
 *   selv sin identitet (id + nøgle i feedback-state.json, aldrig i config)
 *   og kræver nul administration pr. tester.
 * - Intet af det må holde hovedtråden (14/9-2026): scanning, læsning, gzip og
 *   state-skrivning går til libuv's trådpulje. Mens en kamp kører, sendes
 *   intet: runden springes over, og en runde der allerede er i gang, stopper
 *   ved næste fil (opts.busy).
 * - Fravalg gælder med det samme, også midt i en runde: hver runde bærer en
 *   generation, og stop() gør alle igangværende runder forældede.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const store = require('./store');

const fsp = fs.promises;
const gzip = promisify(zlib.gzip);

const TICK_MS = 5 * 60 * 1000;      // scan hvert 5. minut
const FIRST_MS = 30 * 1000;         // første scan kort efter opstart
const BATCH_MAX = 20;               // vær høflig mod API'et — resten tager næste tick
const HTTP_TIMEOUT = 20000;
const STAT_CHUNK = 32;              // stat'er pr. klump på trådpuljen

let ROOT = null, log = () => {}, busy = () => false;
let cfg = null, state = null, running = false, timer = null;
let gen = 0;                        // stop() tæller op: en runde fra før er forældet

function cfgPath(){ return path.join(ROOT, 'feedback.json'); }
function statePath(){ return path.join(ROOT, 'feedback-state.json'); }
function isBusy(){ try{ return !!busy(); }catch{ return false; } }

/* Filer hvor INDHOLDET afgør om der sendes, ikke mtime (3/9): reach.flush()
 * skriver reach-state.json hvert minut et board er åbent, så filens tid
 * flytter sig uden at tallene gør — 31 uploads i træk mellem to kampe målt i
 * server.log. Sha1 af sidste upload huskes i feedback-state.json: samme bytes
 * stemples som sendt uden et kald. Og fordi overlayet henter /api/session
 * hvert 30. sekund (tælleren VOKSER, så hashen alene stopper det ikke), sendes
 * filen desuden højst én gang pr. interval — tallene er døgn-tællere og taber
 * intet ved en times forsinkelse; den sidste stand går altid med næste tick
 * efter intervallet. Værdien er minimumsafstanden i ms. */
const BY_CONTENT = new Map([['reach-state.json', 60 * 60e3]]);

/* Hvad der sendes. Bevidst en ALLOW-liste, aldrig en blokeringsliste: en ny
 * tilstandsfil i ROOT skal aktivt meldes ind her for at blive delt.
 *
 * Asynkron (14/9): den stat'ede hele arkivet synkront på hovedtråden — 1.477
 * filer på exFAT-USB-disken tog 0,5-4,7 s hvert 5. minut, og en gang til efter
 * hver upload. readdir og stat kører nu i klumper på trådpuljen; mtime-reglen
 * er uændret. */
/* Which files are worth a stat (22/9, audit SP-11): the scan stat'ed all
 * ~1,640 archive files every 5 minutes, 5-6 s on the thread pool, which every
 * other pool user (static files, gzip, dns at a match start) queued behind.
 * Archive files are written once; the ones that change are new files, a
 * debrief the voice rewrites seconds later, and session/weekly reports the
 * narrative rewrites. So the regular round stats names never sent, names
 * dated within RECENT_MS and weekly reports; a FULL scan (and the clean-up of
 * vanished names) runs once a day. `keepGoing` is asked between chunks. */
const RECENT_MS = 48 * 3600e3;
const FULL_SCAN_MS = 24 * 3600e3;
let lastFullScan = 0;
function nameTime(f){
  const m = /(\d{4})-(\d{2})-(\d{2})(?:T(\d{2})-(\d{2}))?/.exec(f);
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) : NaN;
}
async function candidates(full, keepGoing){
  const list = [];
  const sent = (state && state.sent) || {};
  for (const dir of ['matches', 'reports']){
    let files = [];
    try{ files = await fsp.readdir(path.join(ROOT, dir)); }catch{ continue; }
    for (const f of files){
      if (!/\.(json|html)$/i.test(f)) continue;
      const rel = dir + '/' + f;
      if (!full && sent[rel] !== undefined && !f.startsWith('weekly-')){
        const t = nameTime(f);
        if (Number.isFinite(t) && Date.now() - t > RECENT_MS) continue;   // old and already sent: the daily full scan looks again
      }
      list.push({ abs: path.join(ROOT, dir, f), rel });
    }
  }
  list.push({ abs: path.join(ROOT, 'profile.json'), rel: 'profile.json' });
  /* Reach (13/8): KUN tællere — åbninger pr. spilledøgn pr. flade, intet
   * indhold. Uden den kan analysen ikke skelne "coaching virkede ikke" fra
   * "coaching blev aldrig set" (K4W-fundet). Se director/reach.js. */
  list.push({ abs: path.join(ROOT, 'reach-state.json'), rel: 'reach-state.json' });
  /* form-state.json (23/8, director/form.js) is deliberately ABSENT: the body
   * barometer is the player's own reading and stays on the player's machine. */
  if (cfg && cfg.includeLabels === true) list.push({ abs: path.join(ROOT, 'labels.json'), rel: 'labels.json' });
  const out = [];
  for (let i = 0; i < list.length; i += STAT_CHUNK){
    if (keepGoing && !keepGoing()) return null;           // a match started, or the uploader stopped
    const part = list.slice(i, i + STAT_CHUNK);
    const sts = await Promise.all(part.map(c => fsp.stat(c.abs).catch(() => null)));
    sts.forEach((st, k) => { if (st && st.isFile()) out.push({ abs: part[k].abs, rel: part[k].rel, mtime: st.mtimeMs }); });
  }
  return out;
}

/* Samme skriv-ved-siden-af-og-omdøb som store.writeJSON, uden at hovedtråden
 * venter på disken. Skrivningerne står i kø efter hinanden, og hver har sin
 * egen tmp-fil: to skrivere på ét tmp-navn kunne efterlade en itu-revet
 * feedback-state.json, og så fødes en ny identitet og hele arkivet sendes igen. */
let stateWrites = Promise.resolve(), writeSeq = 0;
function writeState(){
  const text = JSON.stringify(state);
  const file = statePath();
  const run = async () => {
    const tmp = file + '.' + process.pid + '.' + (++writeSeq) + '.tmp';
    try{
      await fsp.writeFile(tmp, text);
      await fsp.rename(tmp, file);
    }catch(e){ await fsp.unlink(tmp).catch(() => {}); throw e; }
  };
  stateWrites = stateWrites.then(run, run);
  return stateWrites;
}

class Stopped extends Error {}

/* Afvisninger der gaelder FILEN, ikke forbindelsen (DIST-14, 22/9-2026): 400 =
 * stien er ikke paa collectorens allow-liste eller gzip/indhold duer ikke, 413 =
 * filen er for stor. De bliver ved med at komme for de samme bytes, saa foer
 * stoppede een saadan fil hele koeen for evigt (den sorterede foerst i `due`
 * hvert tick, og runden brød af ved den). Nu huskes den i state.rejected med
 * sin mtime og springes over, til filen aendres. Alt andet (netvaerk, 401/403
 * identitet, 429, 5xx, 507) bryder runden som foer og proeves igen naeste tick. */
const REJECT_FILE = new Set([400, 413]);
const REJECT_TTL = 24 * 3600e3;   // a rejection is retried after a day — no server condition hides a file for good
function httpError(status, rel){
  const e = new Error('HTTP ' + status + ' for ' + rel);
  e.status = status;
  return e;
}

async function ghPut(rel, buf, alive){
  const tester = String(cfg.tester || 'ukendt').replace(/[^\w.-]/g, '_');
  const url = 'https://api.github.com/repos/' + cfg.repo + '/contents/testers/' + tester + '/' + rel;
  const headers = {
    authorization: 'Bearer ' + cfg.token,
    accept: 'application/vnd.github+json',
    'user-agent': 'RLTracker-Feedback/1.0',
    'x-github-api-version': '2022-11-28'
  };
  const put = async sha => {
    const body = { message: 'feedback: ' + rel, content: buf.toString('base64') };
    if (sha) body.sha = sha;
    return fetch(url, { method: 'PUT', headers, body: JSON.stringify(body),
                        signal: AbortSignal.timeout(HTTP_TIMEOUT) });
  };
  let r = await put(null);
  if (r.status === 422){                       // filen findes — hent sha og overskriv
    const g = await fetch(url, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT) });
    if (!alive()) throw new Stopped('stoppet');
    if (g.ok){ const j = await g.json(); if (!alive()) throw new Stopped('stoppet'); r = await put(j.sha); }
  }
  if (!r.ok) throw httpError(r.status, rel);
}

/* Egen collector: PUT rå bytes, identitet i headers. Digests er JSON og pakker
 * ~6:1 med gzip — ved 2000 testere er det forskellen på GB og hundreder af MB
 * om dagen på serverens linje, så alt over 4 KB komprimeres. Komprimeringen
 * sker FØR config og identitet læses, og et fravalg imens stopper afsendelsen. */
async function httpPut(rel, buf, alive){
  const gz = buf.length > 4096;
  const body = gz ? await gzip(buf) : buf;
  if (!alive()) throw new Stopped('stoppet');
  const headers = {
    'x-tester': String(cfg.tester || 'anon'),
    'x-id': state.identity.id,
    'x-key': state.identity.key,
    'content-type': 'application/octet-stream',
    'user-agent': 'RLTracker-Feedback/1.0'
  };
  if (gz) headers['content-encoding'] = 'gzip';
  const r = await fetch(String(cfg.url).replace(/\/+$/, '') + '/v1/f/' + rel, {
    method: 'PUT', headers, body, signal: AbortSignal.timeout(HTTP_TIMEOUT)
  });
  if (!r.ok){
    // the collector also answers 413 when the TESTER's quota is full — that is
    // a connection-level condition, not this file's size, and must not hide the
    // file for good (review infra-01, 22/9)
    if (r.status === 413){
      const txt = await r.text().catch(() => '');
      if (/kvote|quota/i.test(txt)) throw httpError(507, rel);
    }
    throw httpError(r.status, rel);
  }
}

async function tick(){
  if (!cfg) return;                             // stoppet (fravalg) — også hvis første-tick-timeren når at fyre
  if (running) return;                          // en langsom runde må ikke stable sig
  // En kamp i gang (14/9): runden venter til menuen. Scanning og uploads
  // konkurrerer ellers med spillet om disk, filcache og CPU; næste tick tager dem.
  if (isBusy()) return;
  running = true;
  const my = gen;
  const alive = () => my === gen && !!cfg && !!state;
  try{
    const t0 = Date.now();
    const full = Date.now() - lastFullScan > FULL_SCAN_MS;
    const all = await candidates(full, () => alive() && !isBusy());
    if (!all || !alive() || isBusy()) return;   // slukket eller en kamp startede under scanningen
    if (full) lastFullScan = Date.now();
    if (Date.now() - t0 > 5000) log('[feedback] arkiv-scanningen tog ' + (Date.now() - t0) + ' ms (på trådpuljen)');
    const sent = state.sent, rejected = state.rejected;
    const due = all.filter(c => !(sent[c.rel] >= c.mtime)
                             && !(rejected[c.rel] && rejected[c.rel].mtime === c.mtime
                                  && Date.now() - (rejected[c.rel].at || 0) < REJECT_TTL)).slice(0, BATCH_MAX);
    if (!due.length) return;
    let ok = 0, rej = 0;
    for (const c of due){
      if (!alive() || isBusy()) break;          // resten tager næste rolige tick
      try{
        const buf = await fsp.readFile(c.abs);
        if (!alive()) break;
        let hash = null;
        const minGap = BY_CONTENT.get(c.rel);
        if (minGap){
          hash = crypto.createHash('sha1').update(buf).digest('hex');
          const prev = state.sentHash[c.rel];
          if (prev && prev.sha1 === hash){ sent[c.rel] = c.mtime; continue; }   // same bytes as last upload
          if (prev && Date.now() - prev.at < minGap) continue;                  // changed, but too soon: next tick
        }
        if (cfg.kind === 'dry') log('[feedback] (dry) ville sende ' + c.rel + ' (' + buf.length + ' B)');
        else if (cfg.kind === 'http') await httpPut(c.rel, buf, alive);
        else await ghPut(c.rel, buf, alive);
        if (!alive()) break;
        sent[c.rel] = c.mtime; ok++;
        delete rejected[c.rel];                   // en ældre afvisning af filen gælder ikke længere
        if (hash) state.sentHash[c.rel] = { sha1: hash, at: Date.now() };
      }catch(e){
        if (e instanceof Stopped || !alive()) break;
        if (e && REJECT_FILE.has(e.status)){    // filens egen fejl: husk den, fortsæt med næste fil
          rejected[c.rel] = { status: e.status, mtime: c.mtime, at: Date.now() };
          rej++;
          log('[feedback] ' + c.rel + ' afvist af serveren (HTTP ' + e.status + ') — springes over til filen ændres');
          continue;
        }
        log('[feedback] ' + c.rel + ' udskudt: ' + (e && e.message || e));
        break;                                  // netværk nede rammer alle — prøv igen næste tick
      }
    }
    if ((ok || rej) && alive()){
      // cap: gamle stemplede filer der ikke længere findes ryddes op — ud fra
      // scanningen ovenfor, og kun en FULD scanning kan sige hvad der er væk (SP-11)
      if (full){
        const live = new Set(all.map(c => c.rel));
        for (const k of Object.keys(sent)) if (!live.has(k)) delete sent[k];
        for (const k of Object.keys(state.sentHash)) if (!live.has(k)) delete state.sentHash[k];
        for (const k of Object.keys(rejected)) if (!live.has(k)) delete rejected[k];
      }
      await writeState();
      if (ok && alive()) log('[feedback] ' + ok + ' fil(er) sendt til ' + (cfg.kind === 'dry' ? 'dry-run (ingenting)'
                                                                   : cfg.kind === 'http' ? cfg.url : cfg.repo));
    }
  }catch(e){ if (alive()) log('[feedback] tick-fejl (fortsætter): ' + (e && e.message || e)); }
  finally{ running = false; }
}

function init(opts){
  // busy følger med fra første init; testround.js' senere kald (efter et tilvalg) sender den ikke
  if (typeof opts.busy === 'function') busy = opts.busy;
  if (cfg) return;                    // allerede aktiv (testround.js kan kalde igen efter et tilvalg)
  lastFullScan = 0;                   // hver start begynder med en fuld scanning (SP-11)
  ROOT = opts.root;
  log = opts.log || log;
  let raw = null;
  try{ raw = JSON.parse(fs.readFileSync(cfgPath(), 'utf8')); }catch{ return; }   // ingen fil = slået fra
  if (!raw || raw.enabled !== true) return;
  if (raw.kind === 'http'){
    if (!raw.url){ log('[feedback] feedback.json mangler url — slået fra'); return; }
  } else if (raw.kind !== 'dry' && (!raw.repo || !raw.token)){ log('[feedback] feedback.json mangler repo/token — slået fra'); return; }
  cfg = raw;
  state = store.readJSON(statePath(), () => ({ schema: 'feedback-state/1', sent: {}, sentHash: {}, identity: null }));
  if (!state.sent || typeof state.sent !== 'object') state.sent = {};
  if (!state.sentHash || typeof state.sentHash !== 'object') state.sentHash = {};
  if (!state.rejected || typeof state.rejected !== 'object') state.rejected = {};   // DIST-14
  /* Identiteten fødes lokalt og bor i STATE-filen, ikke i config: config kan
   * kopieres mellem maskiner/udleveres i en pakke — identiteten må ikke følge
   * med, for så skriver to testere oveni hinandens mapper på serveren. */
  if (cfg.kind === 'http' && !(state.identity && state.identity.id && state.identity.key)){
    state.identity = { id: crypto.randomBytes(6).toString('hex'),
                       key: crypto.randomBytes(24).toString('base64url') };
    store.writeJSON(statePath(), state);
  }
  const target = cfg.kind === 'http' ? cfg.url : cfg.kind === 'dry' ? 'dry' : cfg.repo;
  log('[feedback] testfeedback AKTIV (' + (cfg.kind || 'github') + ' -> ' + target + ') — kampe/rapporter deles i baggrunden, aldrig nøgler'
      + (cfg.includeLabels === true ? ', inkl. mærkater (opt-in)' : ', uden mærkater'));
  setTimeout(() => { tick(); }, FIRST_MS);
  timer = setInterval(() => { tick(); }, TICK_MS);
}

/* Fravalg mens processen kører (testround.js, gate 6): sluk uploaderen NU —
 * "fravalg = intet uploades nogensinde" må ikke vente på næste genstart. En
 * runde der er i gang, ser generationen skifte og stopper ved næste skridt;
 * `running` frigives først af den runde selv, så to runder aldrig overlapper. */
function stop(){
  gen++;
  if (timer){ clearInterval(timer); timer = null; }
  cfg = null; state = null;
}
function active(){ return !!cfg; }

module.exports = { init, stop, active, BY_CONTENT,
                   _tick: tick, _state: () => state,     // _tick/_state eksponeret til test-harness
                   _forceFullScan: () => { lastFullScan = 0; } };
