/* RL Director — M3 LLM gateway (BYOK, zero dependencies, multi-provider).
 *
 * The deterministic debrief is built FIRST and always. This module only ever
 * tries to say the same true thing better; if anything at all goes wrong — no
 * key, budget spent, network down, model invents a number — the template
 * debrief the user already has on screen simply stays. That is the "ægte
 * nul-kroner-tilstand" from rl-director/DESIGN.md §4, and it is why this file
 * can never throw into the recorder path.
 *
 * Backends live in providers.js. This file owns the parts that are the same
 * everywhere: budget, the structured-output degradation ladder, robust JSON
 * extraction, one corrective retry, and handing the result to grounding.js.
 *
 * grounding.js is deliberately untouched by any of this. On a backend with no
 * structured output it is the ONLY thing standing between the user and an
 * invented number, so it stays independent of who generated the text.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const M = require('./metrics');
const store = require('./store');
const persona = require('./persona');
const grounding = require('./grounding');
const { PROVIDERS, resolveEndpoint } = require('./providers');

const MAX_TOKENS = 900;   // reasoning models spend part of this on thought before answering
const DAILY_LIMIT_DEFAULT = 60;
const HISTORY_FOR_CONTINUITY = 3;        // DESIGN §4: "de sidste 3 debriefs"

let ROOT = null, log = () => {};
let cfg = null;
let cacheWarned = false, providerWarned = false;

function cfgPath(){ return path.join(ROOT, 'director-ai.json'); }

function defaultCfg(){
  return {
    schema: 'director-ai/2',
    enabled: true,
    /* 'da' or 'en'. Chooses the frozen persona block, the user-message framing
     * and the instruction-bank text. Lives in config (never per call): each
     * language is its own Anthropic cache prefix, so it must stay stable
     * across a session. DEFAULT FØLGER MASKINENS OS-SPROG (26/8, Reddit-
     * testrunden): en frisk engelsk tester må aldrig fødes med dansk motor —
     * ejerens/K4W's eksisterende config-filer er uberørte af denne default. */
    language: (function(){ try{
      return String(Intl.DateTimeFormat().resolvedOptions().locale || '')
        .toLowerCase().startsWith('da') ? 'da' : 'en';
    }catch(e){ return 'en'; } })(),
    provider: 'anthropic',
    providers: {
      anthropic: { key: '', model: 'claude-haiku-4-5' },
      nvidia:    { key: '', model: 'openai/gpt-oss-20b', extraBody: { reasoning_effort: 'low' } },
      ollama:    { key: '', model: 'gemma3:12b' },
      custom:    { baseUrl: '', key: '', model: '' }
    },
    dailyLimit: DAILY_LIMIT_DEFAULT,
    day: '', used: 0,
    spentUsd: 0,
    caps: {},               // learned at runtime: "provider:model" -> {responseFormat}
    lastError: null
  };
}

/* v1 kept key+model at the root and only ever meant Anthropic. Move them in
 * place rather than making the user re-enter a key they already pasted. */
function migrate(c){
  if (c && c.schema === 'director-ai/1'){
    const key = c.key || '', model = c.model || 'claude-haiku-4-5';
    const out = defaultCfg();
    out.enabled = c.enabled !== false;
    out.providers.anthropic = { key, model };
    out.dailyLimit = c.dailyLimit || DAILY_LIMIT_DEFAULT;
    out.day = c.day || ''; out.used = c.used || 0;
    out.spentUsd = c.spentUsd || 0;
    return { cfg: out, migrated: true };
  }
  return { cfg: c, migrated: false };
}

function today(){ return new Date().toISOString().slice(0, 10); }
function save(){ try{ store.writeJSON(cfgPath(), cfg, 1); }catch{} }
function lang(){ return cfg && cfg.language === 'en' ? 'en' : 'da'; }

function def(){ return PROVIDERS[cfg.provider] || null; }
function pcfg(){
  const p = (cfg.providers && cfg.providers[cfg.provider]) || {};
  const d = def();
  const model = p.model || (d && d.defaultModel) || '';
  // the default model's own extras (NVIDIA: reasoning_effort low) ride along
  // unless the config says otherwise
  const extraBody = p.extraBody || (d && d.defaultExtraBody && model === d.defaultModel ? d.defaultExtraBody : undefined);
  return Object.assign({}, p, { model, maxTokens: MAX_TOKENS }, extraBody ? { extraBody } : {});
}
function capsKey(){ return cfg.provider + ':' + pcfg().model; }

function init(opts){
  ROOT = opts.root;
  log = opts.log || log;
  const raw = store.readJSON(cfgPath(), defaultCfg);
  const m = migrate(raw);
  cfg = m.cfg;
  // A config written by the old defaultCfg still names google/gemma-3-27b-it,
  // which NIM retired (HTTP 410) — the new default never applied to it, and
  // every call now ran into the hard-failure pause (review engine-04, 22/9).
  const nv = cfg && cfg.providers && cfg.providers.nvidia;
  if (nv && nv.model === 'google/gemma-3-27b-it'){
    nv.model = PROVIDERS.nvidia.defaultModel;
    if (!nv.extraBody) nv.extraBody = PROVIDERS.nvidia.defaultExtraBody;
    save();
    log('[voice] udgået NVIDIA-model erstattet af ' + nv.model);
  }
  if (m.migrated){ save(); log('[voice] config migreret til director-ai/2 (nøglen er flyttet, ikke tabt)'); }
  if (!fs.existsSync(cfgPath())) save();

  const d = def();
  if (!d){ log('[voice] ukendt provider "' + cfg.provider + '" — slået fra'); return module.exports; }

  // The cache-floor warning is an Anthropic concept. Logging it for a backend
  // without prompt caching would report a problem that cannot exist there.
  if (d.supportsCache){
    const est = persona.estimateTokens(lang());
    if (est < 4096)
      log('[voice] ADVARSEL: persona-blokken er ca. ' + est + ' tokens — UNDER Anthropics cache-grænse på 4096. '
          + 'Caching slår ikke til, og hvert kald koster fuld pris.');
  }
  log('[voice] ' + (ready() ? 'klar — ' + d.label + ', model ' + pcfg().model + ', ' + quota().used + '/' + quota().limit + ' kald i dag'
                            : 'slået fra — ' + reasonNotReady()));
  return module.exports;
}

function reasonNotReady(){
  if (!cfg || !cfg.enabled) return 'enabled=false';
  if (paused()) return 'pause efter ' + cfg.hardFail.count + ' afviste kald: ' + cfg.hardFail.last;
  const d = def();
  if (!d) return 'ukendt provider';
  if (d.needsKey && !String(pcfg().key || '').trim()) return 'ingen nøgle til ' + d.label + ' i director-ai.json';
  if (d.locate){ const l = d.locate(pcfg()); if (l && l.error) return l.error; }
  if (d.fromBaseUrl && !resolveEndpoint(d, pcfg())) return 'ingen gyldig baseUrl';
  if (!pcfg().model) return 'ingen model valgt';
  return 'ukendt årsag';
}

function quota(){
  if (cfg.day !== today()){ cfg.day = today(); cfg.used = 0; save(); }
  return { used: cfg.used, limit: cfg.dailyLimit, exhausted: cfg.used >= cfg.dailyLimit };
}

/* Hard-failure cut-off (22/9, audit voice-10). A dead key or a retired model
 * answers 401/403/404/410 on every call, and each call can hold a request open
 * for up to 2 x 60 s. After HARD_FAIL_LIMIT such answers in a row the voice
 * pauses itself — logged once, visible in status() — until the config changes
 * (new key, model, provider or URL: the fingerprint moves) or a call succeeds.
 * 429 and 5xx never count: they are the free tier's normal weather.
 *
 * 11/12: a transport that is not HTTP says the same thing with `hard: true`
 * (the Claude Code program reporting that it is not logged in). And a row with
 * `pauseRetryMs` gets one new attempt when the pause is that old — a login can
 * come back without director-ai.json changing, and a voice that waited for a
 * config edit would then stay silent for good. */
const HARD_FAIL_LIMIT = 3;
function isHardFailure(res){ return !!res && (res.hard === true || [401, 403, 404, 410].includes(res.status)); }
function fingerprint(){
  const p = pcfg();
  // `path` only when set: an existing pause must keep the fingerprint it was stored under
  const parts = [cfg.provider, p.model, p.key || '', p.baseUrl || ''];
  if (p.path) parts.push(p.path);
  return require('crypto').createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);
}
function paused(){
  const h = cfg && cfg.hardFail;
  if (!(h && h.count >= HARD_FAIL_LIMIT && h.fp === fingerprint())) return false;
  const d = def();
  if (d && d.pauseRetryMs && h.at && Date.now() - Date.parse(h.at) > d.pauseRetryMs) return false;
  return true;
}
function noteHardFailure(res){
  const fp = fingerprint();
  const h = (cfg.hardFail && cfg.hardFail.fp === fp) ? cfg.hardFail : { fp, count: 0 };
  h.count++; h.last = String(res.error || ('HTTP ' + res.status)).slice(0, 200); h.at = new Date().toISOString();
  cfg.hardFail = h; save();
  if (h.count === HARD_FAIL_LIMIT)
    log('[voice] ' + HARD_FAIL_LIMIT + ' afviste kald i træk (' + h.last.slice(0, 80) + ') — stemmen holder pause, '
        + 'til nøgle/model i director-ai.json ændres. Skabelon-debriefen kører videre.');
}
function noteSuccess(){ if (cfg.hardFail){ cfg.hardFail = null; save(); } }

function ready(){
  if (!cfg || !cfg.enabled) return false;
  if (paused()) return false;
  const d = def();
  if (!d || !pcfg().model) return false;
  if (d.needsKey && !String(pcfg().key || '').trim()) return false;
  if ((d.fromBaseUrl || d.locate) && !resolveEndpoint(d, pcfg())) return false;
  return true;
}

/* The engine's verdict on one metric: true (better than his normal), false
 * (worse), or null (no verdict). 22/9 (audit voice-09): the same floor as the
 * template's praise (> 2 % on the normal) and the tape's arrow (never when the
 * two numbers print the same, never on noPct metrics whose baseline sits near
 * zero). Before, "72 against your normal 72" passed as praise — 43 of 447
 * voiced praise lines sat under the floor the template itself keeps. */
function verdictOf(m){
  const def = M.DEFS[m.id];
  if (!m.baseline || !def || !def.direction || def.noPct) return null;
  const b = m.baseline.mean;
  if (!Number.isFinite(b) || !Number.isFinite(m.value) || !b) return null;
  if (M.fmt(m.id, m.value) === M.fmt(m.id, b)) return null;
  const good = (m.value - b) / Math.abs(b) * def.direction;
  if (Math.abs(good) <= 0.02) return null;
  return good > 0;
}

/* ---------------- payload ----------------
 * Everything the model may know. Nothing else reaches it: no raw stream, no
 * opponent detail, no free text from the game — so it cannot "notice"
 * anything the engine did not measure (DESIGN §4).
 */
function buildPayload(debrief, history){
  const metrics = (debrief.metrics || [])
    .filter(m => M.DEFS[m.id])
    .map(m => ({
      id: m.id,
      // The unit rides on the LABEL, never on the value: grounding.canon()
      // rejects any string that is not a bare number, so "46 km/t" as a
      // valueText would drop the number out of the allowed set and get every
      // true sentence quoting it thrown away.
      label: M.labelWithUnit(m.id),
      direction: M.DEFS[m.id].direction,
      // Measured but not yet trusted to judge (M4b). The model is told in
      // prose that it may only name these; grounding.js enforces it here as a
      // rule, because prose is a request and this is not negotiable.
      coachable: M.coachable(m.id),
      value: m.value,
      valueText: M.fmt(m.id, m.value),
      baseline: m.baseline ? m.baseline.mean : null,
      baselineText: m.baseline ? M.fmt(m.id, m.baseline.mean) : null,
      baselineN: m.baseline ? m.baseline.n : 0,
      // Direction already applied, so the model never has to reason about it.
      // Measured need: gpt-oss-20b praised "touchkraft 59 mod normalt 65" as
      // the player's hardest touches — both numbers real, the claim false.
      // grounding.js checks numbers, not logic, so the engine states the
      // verdict here and validates it on the way back.
      // null, not false, when there is no verdict to give: a metric with no
      // direction (time off the ground, speed after conceding) is a
      // measurement the engine refuses to call good or bad, and `false` would
      // read to the model as "this was worse" — the persona forbids praising a
      // false, so the metric would silently become a criticism.
      betterThanNormal: verdictOf(m),
      // Which bank entries actually address this metric. Handing the
      // coupling over up front is cheaper than rejecting a mismatch after
      // the fact: measured, the model paired "32% af dine touches faldt paa
      // modstanderhalvdelen" with a kickoff drill, and the corrective retry
      // then came back empty three times running.
      instruksIds: persona.INSTRUCTION_BANK
        .filter(e => e.id !== 'hold_the_line' && e.metrics.includes(m.id))
        .map(e => e.id),
      evidence: m.evidence || {}
    }));

  const recent = (history || []).slice(0, HISTORY_FOR_CONTINUITY).map(d => ({
    at: d.at,
    playlist: d.match && d.match.playlist,
    result: d.match && d.match.result,
    ros: d.ros && d.ros.text,
    problem: d.problem && d.problem.text,
    problemMetric: d.problem && d.problem.metricId
  }));

  const thisProblem = debrief.problem && debrief.problem.metricId;
  let streak = thisProblem ? 1 : 0;
  if (thisProblem) for (const d of recent){ if (d.problemMetric === thisProblem) streak++; else break; }

  const playlist = debrief.match.playlist || '';
  return {
    constants: { boostLowAt: M.BOOST_LOW_AT, minBaseline: M.MIN_BASELINE },
    match: {
      playlist,
      playlistSize: Number(String(playlist).split('v')[0]) || null,
      myScore: (debrief.match.myTeam === 1
        ? [debrief.match.score[1], debrief.match.score[0]]
        : debrief.match.score).join('-'),
      result: debrief.match.result,
      abandoned: !!debrief.match.abandoned
    },
    me: {
      // the player's own name (3/9): the persona used to carry the author's
      // name as a constant, so every other player was addressed as him
      name: (debrief.coachee && debrief.coachee.name) || null,
      goals: debrief.me ? debrief.me.goals : undefined,
      assists: debrief.me ? debrief.me.assists : undefined,
      saves: debrief.me ? debrief.me.saves : undefined,
      shots: debrief.me ? debrief.me.shots : undefined,
      touches: debrief.me ? debrief.me.touches : undefined
    },
    metrics,
    template: {
      ros: debrief.ros && debrief.ros.text,
      problem: debrief.problem && debrief.problem.text,
      advice: debrief.advice && debrief.advice.text,
      firedRule: debrief.problem && debrief.problem.ruleId,
      // The engine's choice of problem, by id. This is what problem_metric_id
      // MUST be (grounding.js binds it): the tags the engine stamped on the
      // debrief — metricId, ruleId, the tape's receipt row, the advice
      // cool-down — were all computed for THIS metric, and a voice that wrote
      // about another would leave them describing a sentence nobody read.
      // null when nothing fell below normal, and then the answer is "".
      problemMetricId: (debrief.problem && debrief.problem.metricId) || null
    },
    continuity: { sameProblemStreak: streak },
    history: recent
  };
}

/* Stable across calls: keeps Anthropic's 24h schema cache warm, and gives the
 * OpenAI-compatible backends a schema that already satisfies `strict`
 * (every property required, additionalProperties false). */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ros', 'problem', 'instruks_id', 'metric_ids', 'ros_metric_id', 'problem_metric_id'],
  properties: {
    ros: { type: 'string' },
    problem: { type: 'string' },
    instruks_id: { type: 'string' },
    metric_ids: { type: 'array', items: { type: 'string' } },
    // Naming the praised metric is what makes the praise checkable: the engine
    // knows whether that metric actually beat its own baseline, and rejects
    // the answer if it did not. Empty string when the praise is not about a
    // metric (a save, a goal, touches).
    ros_metric_id: { type: 'string' },
    // Same check in the other direction. Measured 27/7 on real matches: two of
    // four debriefs put boost — the player's BEST metric that night — in the
    // problem slot and told him to train it. Validating only the praise left
    // the mirror image wide open.
    problem_metric_id: { type: 'string' }
  }
};

/* The shape instruction lives in the USER message, never in the persona block.
 * Putting it in the system prompt would change Anthropic's cached prefix and
 * throw away the cache; here it costs a few uncached tokens and makes the
 * prompt identical no matter which capability level we ended up at. */
const FORM_RULE =
  'Spillerens navn står i me.name (null = ukendt; brug så ikke noget navn). '
  + 'Svar KUN med ét JSON-objekt og intet andet. Ingen markdown, ingen kodehegn, '
  + 'ingen forklaring før eller efter. Nøjagtigt disse fire nøgler:\n'
  + '{"ros": <streng>, "problem": <streng>, "instruks_id": <streng>, "metric_ids": [<streng>]}';

/* English sister of FORM_RULE. The JSON keys stay the Danish identifiers on
 * purpose — OUTPUT_SCHEMA is byte-stable across languages (see its comment),
 * so only the prose around the keys changes with the language setting. */
const FORM_RULE_EN =
  'The player\'s name is in me.name (null = unknown; then use no name). '
  + 'Reply ONLY with one JSON object and nothing else. No markdown, no code fences, '
  + 'no explanation before or after. Exactly these four keys:\n'
  + '{"ros": <string>, "problem": <string>, "instruks_id": <string>, "metric_ids": [<string>]}';

/* Pull one JSON object out of a model message. Handles ```json fences and
 * prose on either side. Brace counting is string-aware: a brace inside a
 * Danish sentence in "ros" must not close the object. No regex-only version
 * works — /\{.*\}/s grabs too much, /\{[^}]*\}/ too little.
 *
 * Returns null on an unterminated object. Deliberately makes NO repair
 * attempt: a guessed-at fix could smuggle a number past grounding.js, which
 * would then validate it in good faith. */
function extractJson(raw){
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++){
    const c = s[i];
    if (esc){ esc = false; continue; }
    if (c === '\\' && inStr){ esc = true; continue; }
    if (c === '"'){ inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0){
      try{ return JSON.parse(s.slice(start, i + 1)); }catch{ return null; }
    }
  }
  return null;
}

function post(ep, headers, body, timeout){
  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done){ done = true; resolve(r); } };
    const payload = Buffer.from(JSON.stringify(body));
    const mod = ep.secure ? https : http;
    const req = mod.request({
      host: ep.host, port: ep.port, path: ep.path, method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json', 'content-length': payload.length }, headers)
    }, res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => { buf += d; if (buf.length > 2e6) req.destroy(); });
      res.on('end', () => {
        if (res.statusCode !== 200) return finish({ status: res.statusCode, error: 'HTTP ' + res.statusCode + ': ' + buf.slice(0, 400) });
        try{ finish({ status: 200, data: JSON.parse(buf) }); }
        catch(e){ finish({ status: 200, error: 'ugyldigt JSON-svar: ' + (e.message || e) }); }
      });
    });
    req.setTimeout(timeout, () => { req.destroy(); finish({ error: 'timeout efter ' + timeout + ' ms' }); });
    req.on('error', e => finish({ error: String(e.message || e) }));
    req.end(payload);
  });
}

/* Transport failures worth trying once more.
 *
 * Measured on NVIDIA's free tier 2026-07-27: a request either answered in
 * 4-13s or the connection was reset by the server at a consistent ~37.5s.
 * That is shared-capacity load, not anything about our request — the same
 * payload succeeded on the next call. Retrying converts a class of failures
 * into successes at no cost to correctness, and the debrief is asynchronous
 * so the extra wait costs the user nothing.
 *
 * Deliberately NOT retried: 429 (retrying a rate limit is how you stay rate
 * limited), and every 4xx that is a real answer about a bad request.
 */
function isTransient(res){
  if (!res) return false;
  // 11/12: a transport can mark a failure `final` — the Claude Code row does for
  // its timeout, where a second attempt means starting a program once more
  // while the game runs, for a card that is already half a minute late.
  if (res.final === true) return false;
  if (res.status === 502 || res.status === 503 || res.status === 504) return true;
  if (res.status) return false;                       // a real HTTP answer: not transient
  return /ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|timeout efter/i.test(String(res.error || ''));
}

/* `send` is the row's own transport when it has one (11/12: the Claude Code
 * row starts a program); every HTTP row goes through post(). Same arguments,
 * same promise, so retry, pause and accounting below do not know the difference. */
async function postWithRetry(ep, headers, body, timeout, label, send){
  const call = typeof send === 'function' ? send : post;
  let res = await call(ep, headers, body, timeout);
  if (isTransient(res)){
    log('[voice] ' + label + ' svigtede (' + res.error + ') — ét genforsøg');
    cfg.used++; save();                 // the retry is a real call against the day's limit (22/9)
    res = await call(ep, headers, body, timeout);
  }
  if (isHardFailure(res)) noteHardFailure(res);
  else if (res && res.status === 200 && !res.error) noteSuccess();
  return res;
}

/* Does this error look like "I don't know that parameter"? Only then is
 * degrading the right move — a 400 about a bad model name must not silently
 * turn into a weaker structured-output mode. */
function isFormatRejection(res){
  if (!res || (res.status !== 400 && res.status !== 422)) return false;
  return /response_format|json_schema|guided|unsupported|unknown|not supported|invalid.*format/i.test(String(res.error || ''));
}

function accountFor(d, u){
  if (!u) return;
  if (d.supportsCache){
    const inTok = u.inputTokens + u.cacheWrite * 2 + u.cacheRead * 0.1;   // 1h TTL: write 2x, read 0.1x
    cfg.spentUsd = Math.round((cfg.spentUsd + (inTok * d.priceIn + u.outputTokens * d.priceOut) / 1e6) * 1e6) / 1e6;
    if (!cacheWarned && !u.cacheRead && !u.cacheWrite){
      cacheWarned = true;
      log('[voice] ADVARSEL: intet blev cachet — hvert kald koster fuld pris.');
    }
  }
}

/* A VALIDATED answer -> the three voiced lines, tagged. Pure, so the tagging
 * can be tested without a network.
 *
 * Who owns which tag (19/8-2026, after three debriefs in one afternoon carried
 * engine tags next to sentences about other metrics):
 *  - ros.metricId      = the model's ros_metric_id — the metric it PRAISED,
 *                        which grounding.js has checked is better than normal
 *                        and is the row the line quotes. Until 19/8 this was
 *                        metric_ids[0], i.e. whichever id the model happened
 *                        to list first — usually the problem's.
 *  - problem.metricId,
 *    problem.ruleId    = the engine's. grounding.js has rejected any answer
 *                        whose problem_metric_id is not the template's, so
 *                        the engine tag and the model's sentence now name the
 *                        same row — and the tape receipt, the advice
 *                        cool-down, the continuity streak and the focus chain
 *                        keep one author.
 *  - advice.ruleId     = the engine's fired rule; the bank entry the model
 *                        chose is one of that rule's metric's own phrasings
 *                        (grounding.js: the instruction must address the
 *                        problem metric), and its id rides along as bankId.
 */
function compose(debrief, answer, L, meta){
  const rosId = typeof answer.ros_metric_id === 'string' ? answer.ros_metric_id.trim() : '';
  return {
    ros: { text: String(answer.ros).trim(), metricId: rosId || null },
    problem: { text: String(answer.problem).trim(),
               metricId: debrief.problem ? debrief.problem.metricId : null,
               ruleId: debrief.problem ? debrief.problem.ruleId : null },
    // The advice is the ENGINE's, untouched (22/9). Until then the model's
    // instruks_id picked the bank entry, and measured over the owner's voiced
    // cards since 19/8 it chose the FIRST entry for the problem metric in 192
    // of 199 — the rotation (persona.pickFor) never reached a voiced card, the
    // advice line flipped 20-27 s after the card appeared, and the cool-down
    // was charged for entries he never saw. speak() now offers the model only
    // the engine's own id; this is the belt to that brace.
    // A silent template advice (null — repetition suppressed, see
    // applyAdviceSilence in director.js) stays silent.
    advice: debrief.advice || null,
    meta: meta || {}
  };
}

/* Which instruks_id the model may name (22/9). The engine already chose the
 * advice by rotation, so the model gets exactly that id: the validator's
 * coupling check then holds by construction, and 'hold_the_line' can no longer
 * sit under a fired rule (it passed before — grounding skips the coupling
 * check for it). Only a card with no fired rule offers 'hold_the_line'; a card
 * whose advice was silenced, or whose rule has no bank entry, keeps the full
 * list — its instruks_id is never rendered, so there is nothing to bind. */
function allowedIdsFor(debrief, payload){
  const a = debrief.advice;
  if (a && a.bankId) return [a.bankId];
  if (!(debrief.problem && debrief.problem.ruleId)) return ['hold_the_line'];
  return persona.allowedInstructionIds(payload.metrics.map(m => m.id));
}

/* ---------------- main entry ----------------
 * Returns { ros, problem, advice, meta } on success, or null. NEVER throws.
 * `advice` is null when the template's advice was null (silence preserved).
 */
async function speak(debrief, history){
  if (!ready()) return null;
  const q = quota();
  if (q.exhausted){ log('[voice] dagsloft nået (' + q.used + '/' + q.limit + ') — skabelon-debrief beholdes'); return null; }

  const d = def(), p = pcfg();
  const ep = resolveEndpoint(d, p);
  if (!ep) return null;
  if (d.warn && !providerWarned){ providerWarned = true; log('[voice] ' + d.warn); }

  const payload = buildPayload(debrief, history);
  const allowedIds = allowedIdsFor(debrief, payload);
  // the per-metric menus say the same thing as the allowed list, or the model
  // picks a sibling from them and burns the retry on a rejection
  for (const m of payload.metrics) m.instruksIds = m.instruksIds.filter(id => allowedIds.includes(id));
  const L = lang();
  const userMsg = (L === 'en'
      ? 'Write the debrief for this match.\n\nAllowed instruction ids: '
      : 'Skriv debriefen for denne kamp.\n\nTilladte instruks-id\'er: ')
    + JSON.stringify(allowedIds) + '\n\n'
    + JSON.stringify(payload) + '\n\n' + (L === 'en' ? FORM_RULE_EN : FORM_RULE);

  const key = capsKey();
  if (!cfg.caps[key]) cfg.caps[key] = {};
  if (d.structured === 'native') cfg.caps[key].responseFormat = 'native';
  else if (!cfg.caps[key].responseFormat) cfg.caps[key].responseFormat = 'json_schema';

  let messages = [{ role: 'user', content: userMsg }];
  let lastProblems = null;

  for (let attempt = 0; attempt < 2; attempt++){
    let res = null;

    // Capability ladder. A rejection of the FORMAT parameter is not a failed
    // attempt — it costs no quota, is retried immediately one rung down, and
    // the outcome is remembered so the same 400 is only ever paid once.
    // Anthropic never enters the ladder: output_config is documented, so a 400
    // there means something else is wrong and must surface as an error.
    for (let rung = 0; rung < 3; rung++){
      const level = cfg.caps[key].responseFormat;
      const body = d.body(p, persona.systemFor(L), userMsg, OUTPUT_SCHEMA, level);
      // Multi-turn (the corrective retry) replaces the turns, never the system
      // block: Anthropic keeps `system` separate, OpenAI wants it as turn one.
      body.messages = d.structured === 'native'
        ? messages
        : [{ role: 'system', content: persona.systemFor(L) }].concat(messages);

      cfg.used++; save();
      res = await postWithRetry(ep, d.headers(p), body, d.timeout, d.label, d.send);

      if (d.structured === 'native' || !isFormatRejection(res)) break;
      if (level === 'none') break;                  // nothing left to fall back to

      cfg.used--; save();                           // capability probe, not an attempt
      cfg.caps[key].responseFormat = level === 'json_schema' ? 'json_object' : 'none';
      save();
      log('[voice] ' + d.label + ' afviste ' + level + ' — falder tilbage til ' + cfg.caps[key].responseFormat);
    }

    if (res.error){
      cfg.lastError = res.error; save();
      log('[voice] kald fejlede: ' + res.error);
      return null;
    }
    accountFor(d, d.usage(res.data));

    const parsed = d.read(res.data);
    if (parsed.error){
      cfg.lastError = parsed.error; save();
      log('[voice] ' + parsed.error);
      return null;
    }
    const answer = extractJson(parsed.text);
    if (!answer){
      cfg.lastError = 'kunne ikke udtrække JSON af svaret';
      save();
      log('[voice] svaret indeholdt ikke et brugbart JSON-objekt (normal drift uden struktureret output)');
      return null;
    }

    const check = grounding.validateAnswer(answer, payload, allowedIds, id => persona.BANK_BY_ID.get(id));
    if (check.ok){
      const u = d.usage(res.data);
      cfg.lastError = null; cfg.lastOkAt = new Date().toISOString(); save();
      return compose(debrief, answer, L, {
        provider: cfg.provider, model: res.data.model || p.model,
        attempt: attempt + 1,
        responseFormat: cfg.caps[key].responseFormat,
        instruksId: answer.instruks_id,
        cacheRead: u.cacheRead, usage: u
      });
    }

    lastProblems = check.problems;
    log('[voice] grounding afviste svaret (forsøg ' + (attempt + 1) + '): ' + check.problems.join('; '));
    if (attempt === 0){
      // Single turn, not a conversation. Replaying the rejected answer as an
      // assistant turn made this model return an empty content field three
      // times in a row (finish_reason "stop"); folding the correction into one
      // user message keeps it answering.
      // The validator's reason strings are Danish regardless of output
      // language — in English mode they are framed as quoted diagnostics so
      // the model corrects the fault without drifting into Danish prose.
      // The bind is restated by id, so the correction names the row to write
      // about rather than only the row not to.
      const bound = payload.template.problemMetricId;
      messages = [{ role: 'user', content: L === 'en'
        ? userMsg + '\n\nYOUR PREVIOUS REPLY WAS REJECTED. Validator reasons (in Danish):\n- '
          + check.problems.join('\n- ')
          + '\n\nFix exactly that and reply again, in English. Use ONLY numbers that appear '
          + 'verbatim in the input. '
          + (bound
            ? 'The problem line is about "' + bound + '" and nothing else — quote THAT metric\'s '
              + 'valueText and baselineText, set problem_metric_id to "' + bound + '", and pick an '
              + 'instruks_id from its own instruksIds list so the advice answers the problem. '
            : 'The engine found no problem to coach in this match: problem_metric_id is "" and '
              + 'instruks_id is "hold_the_line". ')
          + 'When in doubt about a number, leave it out of the sentence.'
        : userMsg + '\n\nDIT FORRIGE SVAR BLEV AFVIST:\n- ' + check.problems.join('\n- ')
          + '\n\nRet præcis det, og svar igen. Brug KUN tal der står ordret i inputtet. '
          + (bound
            ? 'Problem-linjen handler om "' + bound + '" og intet andet — citér DEN metriks valueText og '
              + 'baselineText, sæt problem_metric_id til "' + bound + '", og vælg et instruks_id fra dens '
              + 'egen instruksIds-liste, så rådet svarer på problemet. '
            : 'Motoren fandt intet problem at coache på i denne kamp: problem_metric_id er "" og '
              + 'instruks_id er "hold_the_line". ')
          + 'Er du i tvivl om et tal, så lad det være ude af sætningen.' }];
    }
  }

  log('[voice] to forsøg afvist — skabelon-debrief beholdes');
  cfg.lastError = 'grounding: ' + (lastProblems || []).join('; ');
  save();
  return null;
}

/* ---------------- the weekly narrative (M4) ----------------
 *
 * Once a week, so the economics are irrelevant and the quality bar is higher:
 * this is the one piece of text in the product that is allowed to be a
 * paragraph. It reuses the SAME cached persona block (the rules about numbers,
 * honesty and "dig mod dig" are identical), and adds only the shape rule.
 *
 * The deterministic report is already written and linked when this runs. A
 * failure here leaves a complete report without a narrative — never a missing
 * report and never an unchecked sentence.
 */
const WEEKLY_MAX_CHARS = 900;

/* Numbers as tokens (22/9) — the half of the rule both languages share. The
 * model sees every figure as {key} with its value in "tal", writes the key,
 * and the engine substitutes. grounding.validateTokenNarrative rejects digits,
 * unknown keys, and a playlist's figure in a sentence that does not name that
 * playlist.
 *
 * Measured on W38 the same evening: with the proof COUNTS as separate tokens,
 * gpt-oss-20b wrote "{fokusIAlt} focuses reached the target" (4, when 0 of 2
 * did). Every token was valid, but the sentence was false. So the proof now
 * travels as ONE token holding the engine's own sentence, and the counts are
 * not sent at all. This is the M4 lesson again, applied to tokens: what cannot
 * be validated is not sent.
 *
 * Keys are English in both languages. With Danish keys, the English prose
 * came out as "In 5 you played 66 matches" ({uge.spilledage} read as a place). */
const WEEKLY_TOKEN_RULE_DA =
  'TAL: du får IKKE tallene at se — hvert tal i inputtet står som {nøgle}, og listen "noegler" rummer dem alle. '
  + 'Skriv nøglen i krøllede parenteser præcis som den står (fx {week.goals}) — motoren sætter tallet ind. '
  + 'Skriv aldrig selv et tal, hverken med cifre eller som ord. '
  + 'week.* er HELE ugen; playlists.<navn>.* og en trends-række gælder KUN den playlist — '
  + 'brug dem kun i en sætning der nævner playlisten (fx "i 2v2").\n';
const WEEKLY_TOKEN_RULE_EN =
  'NUMBERS: you are NOT shown the numbers — every number in the input appears as {key}, and the list "keys" holds them all. '
  + 'Write the key in curly braces exactly as given (e.g. {week.goals}) — the engine inserts the figure. '
  + 'Never write a number yourself, neither as digits nor as a word. '
  + 'week.* is the WHOLE week; playlists.<name>.* and a trends row belong to THAT playlist only — '
  + 'use them only in a sentence that names the playlist (e.g. "in 2v2").\n';

const WEEKLY_FORM_RULE_EN =
  'Write the week\'s summary as CONNECTED PLAIN ENGLISH PROSE — 3 to 5 sentences, at most '
  + WEEKLY_MAX_CHARS + ' characters. No headings, no bullet points, no markdown.\n'
  + 'Structure (without writing the headings): what the week SHOWED in numbers · what the focus proved or did not prove · '
  + 'what the player takes into next week.\n'
  + 'Every trend has the fields "status" and "direction" — use THEM to decide whether a number is good or bad. '
  + 'Never work it out yourself: on "time below 15 boost" a LOWER number is the good one.\n'
  + 'If "trends" is empty, the week\'s normal is not mature enough to judge yet — SAY so, and stick to '
  + 'matches, goals, shots and the proof line. Never dig up a trend to fill space.\n'
  + 'If you say something about the trends AS A WHOLE ("most", "none of them"), use "trendSummary" — '
  + 'claims about how many went up or down must come from there, not from your own count.\n'
  + 'Proof: the ONLY thing you may say about the focus verdicts is the token {proofLine} — the engine\'s own sentence. '
  + 'Write {proofLine} as a sentence of its own; it carries its own full stop. Never name a focus together with a verdict: the engine prints the rows with names right under your text.\n'
  + 'The last sentence should be about "nextWeekFocus" if that field exists — otherwise about what data is missing. '
  + 'Give no advice of your own beyond that: the engine prints training packs and missions right under your text.\n'
  + 'FORBIDDEN: writing a training-pack code (the engine prints them), naming rank as proof of a habit, '
  + 'and using a number that is not in the input.\n'
  + WEEKLY_TOKEN_RULE_EN
  + 'Reply ONLY with one JSON object: {"narrativ": <string>}';

const WEEKLY_FORM_RULE =
  'Skriv ugens opsamling som SAMMENHÆNGENDE DANSK PROSA — 3 til 5 sætninger, højst '
  + WEEKLY_MAX_CHARS + ' tegn. Ingen overskrifter, ingen punktopstilling, ingen markdown.\n'
  + 'Struktur (uden at skrive overskrifterne): hvad ugen VISTE i tal · hvad fokus beviste eller ikke beviste · '
  + 'hvad han tager med ind i næste uge.\n'
  + 'Hver trend har felterne "status" og "direction" — brug DEM til at afgøre om et tal er godt eller skidt. '
  + 'Regn det aldrig ud selv: på "tid under 15 boost" er et LAVERE tal det gode.\n'
  + 'Er "trends" tom, er ugens normal endnu ikke moden nok til at dømme — så SIG det, og hold dig til '
  + 'kampe, mål, skud og bevis-linjen. Find aldrig en trend frem for at fylde plads ud.\n'
  + 'Vil du sige noget om trendene SAMLET ("de fleste", "ingen af dem"), så brug "trendSummary" — '
  + 'påstande om hvor mange der gik op eller ned skal komme derfra, ikke fra din egen optælling.\n'
  + 'Bevis: det ENESTE du må sige om fokus-dommene er tokenet {proofLine} — motorens egen sætning. '
  + 'Skriv {proofLine} som sin egen sætning; den har selv punktum. Nævn ALDRIG et fokus ved navn sammen med en dom: motoren viser rækkerne med navn lige under din tekst.\n'
  + 'Sidste sætning skal handle om "nextWeekFocus", hvis feltet findes — ellers om hvad der mangler data til. '
  + 'Giv ikke dine egne råd ud over det: motoren udskriver træningsbaner og missioner lige under din tekst.\n'
  + 'FORBUDT: at skrive en træningsbane-kode (motoren udskriver dem selv), at nævne rank som bevis for en vane, '
  + 'og at bruge et tal der ikke står ordret i inputtet.\n'
  + WEEKLY_TOKEN_RULE_DA
  + 'Svar KUN med ét JSON-objekt: {"narrativ": <streng>}';

/* The proof rows collapsed to ONE engine-written sentence, in the report's
 * language. The verdict strings are weekly.js's own (proofFor); an unknown
 * verdict counts as nothing rather than as a judgement. Only the sentence is
 * sent (22/9) — the counts behind it were misassembled when sent separately. */
const VERDICT_KEY = { 'opnået': 'opnaaet', 'på vej': 'paaVej', 'ikke rykket': 'ikkeRykket',
                      'tilbagegang': 'tilbagegang', 'ikke målbart': 'ikkeMaalbart' };
function proofSummary(proof, L){
  const c = { opnaaet: 0, paaVej: 0, ikkeRykket: 0, tilbagegang: 0, ikkeMaalbart: 0 };
  for (const p of proof || []){ const k = VERDICT_KEY[p && p.verdict]; if (k) c[k]++; }
  const bedoemte = c.opnaaet + c.paaVej + c.ikkeRykket + c.tilbagegang;
  const parts = [];
  let linje;
  if (L === 'en'){
    if (bedoemte){
      parts.push(c.opnaaet + ' of ' + bedoemte + ' judged focuses reached the target');
      if (c.paaVej) parts.push(c.paaVej + ' on the way');
      if (c.ikkeRykket) parts.push(c.ikkeRykket + ' did not move');
      if (c.tilbagegang) parts.push(c.tilbagegang + ' went back');
    }
    if (c.ikkeMaalbart) parts.push(c.ikkeMaalbart + ' focus' + (c.ikkeMaalbart === 1 ? '' : 'es') + ' had too few matches for a verdict');
    linje = parts.length ? 'Proof: ' + parts.join(' · ') + '.' : 'Proof: no focus was set this week.';
  } else {
    if (bedoemte){
      parts.push(c.opnaaet + ' af ' + bedoemte + ' bedømte fokus nåede målet');
      if (c.paaVej) parts.push(c.paaVej + ' på vej');
      if (c.ikkeRykket) parts.push(c.ikkeRykket + ' stod stille');
      if (c.tilbagegang) parts.push(c.tilbagegang + ' gik tilbage');
    }
    if (c.ikkeMaalbart) parts.push(c.ikkeMaalbart + ' fokus havde for få kampe til en dom');
    linje = parts.length ? 'Bevis: ' + parts.join(' · ') + '.' : 'Bevis: intet fokus var sat i denne uge.';
  }
  return Object.assign({ fokusIAlt: bedoemte + c.ikkeMaalbart, bedoemte }, c, { linje });
}

/* Only what the engine measured, in the form it formatted. English keys in
 * both languages (see above). */
function buildWeeklyPayload(r, L){
  const t = r.totals;
  const en = L === 'en';
  return {
    constants: { minBaseline: M.MIN_BASELINE, boostLowAt: M.BOOST_LOW_AT },
    /* No week number and no dates (22/9): the narrative never needs them, and
     * as allowed numbers they let "vandt 14, tabte 20" through (14 and 20
     * came from 2026-09-14/20). */
    week: {
      matches: t.matches, playDays: t.days, sessions: t.sessions,
      result: t.wl.w + 'W-' + t.wl.l + 'L',
      wins: t.wl.w, losses: t.wl.l,
      goals: t.goals, shots: t.shots,
      conversion: t.conversion === null ? null : Math.round(t.conversion * 100) + '%'
    },
    playlists: Object.keys(r.playlists).map(k => ({
      name: k, matches: r.playlists[k].n,
      result: r.playlists[k].w + 'W-' + r.playlists[k].l + 'L',
      goals: r.playlists[k].goals, shots: r.playlists[k].shots,
      conversion: r.playlists[k].conversion === null ? null : Math.round(r.playlists[k].conversion * 100) + '%'
    })),
    /* What the game said the matches were, per size (17/8): counts by kind, so
     * "40 tournament matches" is a number the model was given, not one it made.
     * An id-less match is listed as exactly that; the model may say the tracker
     * cannot tell what those were, and must never guess. Empty on reports
     * stored before the field existed. */
    matchKinds: Object.keys(r.modes || {}).sort().map(k => {
      const o = { size: k, matches: r.modes[k].n };
      for (const kind of M.KIND_ORDER) if (r.modes[k].kinds[kind]) o[M.kindLabel(kind, en)] = r.modes[k].kinds[kind];
      return o;
    }),
    /* ONLY mature trends, and their numbers are the only trend numbers in the
     * payload at all. Measured 27/7: told that a trend was "mature": false,
     * gpt-oss-20b built the whole narrative on it anyway. Flagging did not work;
     * removing does. `direction` must be non-zero as well: a metric with no
     * direction has no good/bad answer to hand over. */
    trends: r.trends.filter(x => x.mature && x.goodness !== null && x.direction).map(x => ({
      label: x.label, playlist: x.playlist, matches: x.n,
      weekAvg: M.fmt(x.id, x.weekAvg),
      normalAtWeekStart: M.fmt(x.id, x.normStart),
      change: x.deltaPct === null ? null : Math.abs(Math.round(x.deltaPct * 100)) + '%',
      // Direction applied by the engine, exactly as for the debrief. Unaided,
      // the model got this backwards: "keep the boost level lower" on a
      // metric where less time under 15 boost is the GOOD outcome.
      status: en ? (x.goodness > 0 ? "better than the player's normal" : "worse than the player's normal")
                 : (x.goodness > 0 ? 'bedre end hans normal' : 'værre end hans normal'),
      direction: en ? (x.direction > 0 ? 'higher is better' : 'lower is better')
                    : (x.direction > 0 ? 'højere tal er bedre' : 'lavere tal er bedre')
    })),
    trendsNotMatureYet: r.trends.filter(x => !x.mature || x.goodness === null).length,
    /* Counted here so a sentence ABOUT the trends has a source too. Measured:
     * with nine trends, seven worse, the model wrote "none of them is better"
     * — a claim made of words, which no number-validator can catch. */
    trendSummary: (() => {
      const better = r.trends.filter(x => x.mature && x.goodness !== null && x.direction && x.goodness > 0).length;
      const worse = r.trends.filter(x => x.mature && x.goodness !== null && x.direction && x.goodness <= 0).length;
      // in words too: the model sees the counts only as keys (22/9), and
      // "most went up" needs the comparison, not the figures
      const leaning = better > worse ? (en ? 'mostly better' : 'flest bedre')
                    : worse > better ? (en ? 'mostly worse' : 'flest værre') : (en ? 'even' : 'lige mange');
      return { better, worse, leaning };
    })(),
    /* The proof: one sentence, written by the engine (proofSummary). The rows
     * with names are printed under the narrative by the engine. */
    // without the "Proof:" label the stored line carries: the model writes it
    // as a sentence of its own, and the label came out doubled ("Proof: Proof:")
    proofLine: proofSummary(r.proof, L).linje.replace(/^(Proof|Bevis):\s*/, '').replace(/ · /g, ', '),
    /* No "why" (22/9): it carried this week's figure for the same metric
     * ("34% against your normal 45%"), and the model turned it into a verdict
     * on the focus ("the focus did not prove itself") right next to the
     * engine's proof line saying 1 of 1 reached the target. The engine prints
     * the focus with its reason under the narrative. */
    nextWeekFocus: r.focusNext ? { label: r.focusNext.label, playlist: r.focusNext.playlist,
                                   target: r.focusNext.targetText } : null,
    // names only. The engine prints the codes right under the narrative
    packs: r.packs.map(p => p.name),
    tilt: { goalsConcededFirstMinute: r.tilt.earlyConceded, ownGoalsLastMinute: r.tilt.lateOwn,
            sessionsWithStopSignal: r.tilt.stops }
  };
}

/* Turn the payload into the token form the model writes against (22/9).
 * Returns { payload, tal, scope }: payload with every figure replaced by
 * "{key}", tal = key -> the formatted value, scope = key -> playlist name for
 * figures that belong to one playlist. Short value strings ("32%", "13W-7L",
 * "≥ 55%") become one token; a sentence with figures in it keeps its words and
 * gets one token per figure. Playlist names (2v2) are words, never tokens.
 * Array items are keyed by their playlist name when they have one
 * (playlists.2v2.konvertering), else by position (trends.0.ugeSnit). */
const SENTENCE_KEYS = new Set(['proofLine']);
const FIGURE_RE = /(?<![\w.])\d+v\d+(?!\w)|(?<!\d)[-\u2212]?\d+(?:[.,]\d+)?%?/g;
function tokenizeWeekly(payload){
  const tal = {}, scope = {}, words = {};
  const put = (k, v, pl) => { tal[k] = v; if (pl) scope[k] = pl; return '{' + k + '}'; };
  // "2v2", and a playlist with a kind after it ("3v3 Casual") — that one is
  // scoped to both words, so its 38% cannot pass as the ranked 3v3 figure
  const plOf = x => x && typeof x === 'object'
    ? ([x.name, x.playlist, x.size].find(v => typeof v === 'string' && /^\d+v\d+(?: [A-Za-z]+)?$/.test(v)) || null) : null;
  const keyOf = name => String(name).replace(/\s+/g, '_');
  const walk = (v, key, pl) => {
    if (v === null || v === undefined) return v;
    // the engine's own sentences travel whole — one token, one true sentence
    if (typeof v === 'string' && SENTENCE_KEYS.has(key)) return put(key, v, null);
    // a label is the engine's WORDS even when it holds a digit ("time below 15
    // boost"): tokenising the 15 made the label unquotable and every narrative
    // on a boost_low_share week fail twice (review engine-03, 22/9)
    if (typeof v === 'string' && /(^|\.)label$/.test(key)){ words[key] = v; return v; }
    if (typeof v === 'number') return Number.isFinite(v) ? put(key, String(v), pl) : v;
    if (typeof v === 'string'){
      // words and playlist names stay in the payload — and are also accepted
      // as tokens: measured 22/9, the model wrote {nextWeekFocus.label}, and
      // substituting the engine's own words is as safe as quoting them
      if (!/\d/.test(v.replace(/\d+v\d+/g, ''))){ if (key) words[key] = v; return v; }
      if (v.length <= 16 && !/\s\S+\s\S+/.test(v)) return put(key, v, pl); // one formatted value
      let i = 0;
      return v.replace(FIGURE_RE, m => /v/.test(m) ? m : put(key + '.' + (++i), m, pl));
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, key + '.' + (plOf(x) && !v.some((y, j) => j !== i && plOf(y) === plOf(x)) ? keyOf(plOf(x)) : i), plOf(x) || pl));
    if (typeof v === 'object'){
      const o = {};
      // keys with spaces ("no playlist id") could never be matched by TOKEN_RE (review engine-09)
      for (const k of Object.keys(v)) o[k] = walk(v[k], key ? key + '.' + keyOf(k) : keyOf(k), plOf(v) || pl);
      return o;
    }
    return v;
  };
  const out = walk(payload, '', null);
  // constants are rules for the model, not figures for the prose
  out.constants = payload.constants;
  for (const k of Object.keys(tal)) if (k.startsWith('constants.')){ delete tal[k]; delete scope[k]; }
  return { payload: out, tal, scope, words };
}

const WEEKLY_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['narrativ'], properties: { narrativ: { type: 'string' } }
};

async function speakWeekly(report){
  if (!ready()) return null;
  const q = quota();
  if (q.exhausted){ log('[voice] dagsloft nået — ugerapporten står uden narrativ'); return null; }

  const d = def();
  // A paragraph needs more room than three lines, and a reasoning model spends
  // part of the budget before it starts writing. Raised here rather than in the
  // provider table: it is a property of THIS call, not of the backend.
  // `weekly` tells a row which call this is (the Claude Code row thinks one
  // step harder for the paragraph than for a card); HTTP rows ignore it.
  const p = Object.assign({}, pcfg(), { maxTokens: 1600, weekly: true });
  const ep = resolveEndpoint(d, p);
  if (!ep) return null;

  const L = lang();
  const payload = buildWeeklyPayload(report, L);
  const bound = tokenizeWeekly(payload);
  // the values stay with the engine (22/9): shown "tal", the model wrote
  // digits in Danish on every first attempt; with keys only, a number it did
  // not get cannot be written
  const userMsg = (L === 'en' ? 'Write the week\'s summary for the player.\n\n' : 'Skriv ugens opsamling til spilleren.\n\n')
    + JSON.stringify(Object.assign({}, bound.payload, L === 'en' ? { keys: Object.keys(bound.tal) } : { noegler: Object.keys(bound.tal) })) + '\n\n'
    + (L === 'en' ? WEEKLY_FORM_RULE_EN : WEEKLY_FORM_RULE);
  const system = persona.systemFor(L);
  const key = capsKey();
  if (!cfg.caps[key]) cfg.caps[key] = {};
  if (d.structured === 'native') cfg.caps[key].responseFormat = 'native';
  else if (!cfg.caps[key].responseFormat) cfg.caps[key].responseFormat = 'json_schema';

  let messages = [{ role: 'user', content: userMsg }];
  for (let attempt = 0; attempt < 2; attempt++){
    const level = cfg.caps[key].responseFormat;
    const body = d.body(p, system, userMsg, WEEKLY_SCHEMA, level);
    body.messages = d.structured === 'native'
      ? messages
      : [{ role: 'system', content: system }].concat(messages);

    cfg.used++; save();
    const res = await postWithRetry(ep, d.headers(p), body, d.weeklyTimeout || d.timeout, d.label, d.send);
    if (res.error){ cfg.lastError = res.error; save(); log('[voice] uge-kald fejlede: ' + res.error); return null; }
    accountFor(d, d.usage(res.data));

    const parsed = d.read(res.data);
    if (parsed.error){ cfg.lastError = parsed.error; save(); log('[voice] ' + parsed.error); return null; }
    const answer = extractJson(parsed.text);
    const text = answer && typeof answer.narrativ === 'string' ? answer.narrativ : null;
    if (!text){ log('[voice] uge-svaret indeholdt ingen narrativ'); return null; }

    // tokens first (binding), then the old set check on the substituted text
    // as a belt: every figure must still be one the engine measured
    let check = grounding.validateTokenNarrative(text, bound, WEEKLY_MAX_CHARS);
    if (check.ok){
      const belt = grounding.validateNarrative(check.text, payload, WEEKLY_MAX_CHARS);
      if (!belt.ok) check = { ok: false, problems: belt.problems };
    }
    if (check.ok){
      cfg.lastError = null; cfg.lastOkAt = new Date().toISOString(); save();
      return { text: check.text.trim(), model: res.data.model || p.model, provider: cfg.provider,
               at: new Date().toISOString(), attempt: attempt + 1, lang: L, bound: 'token' };
    }
    log('[voice] grounding afviste ugens narrativ (forsøg ' + (attempt + 1) + '): ' + check.problems.join('; '));
    if (attempt === 0)
      messages = [{ role: 'user', content: L === 'en'
        ? userMsg + '\n\nYOUR PREVIOUS REPLY WAS REJECTED. Validator reasons (in Danish):\n- '
          + check.problems.join('\n- ') + '\n\nFix exactly that and reply again, in English. Every number as a {key} from "keys".'
        : userMsg + '\n\nDIT FORRIGE SVAR BLEV AFVIST:\n- '
          + check.problems.join('\n- ') + '\n\nRet præcis det, og svar igen. Hvert tal som {nøgle} fra "noegler".' }];
  }
  log('[voice] ugens narrativ afvist to gange — rapporten står uden');
  return null;
}

function status(){
  if (!cfg) return { ready: false };
  const q = quota(), d = def();
  return { ready: ready(), provider: cfg.provider, providerLabel: d ? d.label : '?',
           model: pcfg().model, used: q.used, limit: q.limit, exhausted: q.exhausted,
           spentUsd: d && d.supportsCache ? cfg.spentUsd : null,
           responseFormat: (cfg.caps[capsKey()] || {}).responseFormat || null,
           lastError: cfg.lastError, notReady: ready() ? null : reasonNotReady(),
           paused: paused(), hardFails: cfg.hardFail ? cfg.hardFail.count : 0,
           lastOkAt: cfg.lastOkAt || null };
}

module.exports = { init, speak, speakWeekly, ready, status, quota, lang,
                   buildPayload, buildWeeklyPayload, tokenizeWeekly, compose, allowedIdsFor, extractJson, OUTPUT_SCHEMA,
                   _test: { postWithRetry, isHardFailure, paused, setPost: fn => { post = fn; } } };
