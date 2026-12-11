/* RL Director — the ONE line a card may carry (22/9-2026, audit voice-02).
 *
 * The owner stopped reading debrief sentences (91 debriefs, 8 advice sentences
 * ever repeated verbatim; later 13 of 34 "warnings" said "within normal
 * variance"). Habituation is the correct response to a slot that carries no
 * new information, so the fix is to give the slot new information or nothing.
 *
 * This module finds at most one EVENT per card, from the player's own history
 * in that playlist, and a card with no event carries no highlighted line:
 *   record   — a ranked metric beats every one of >= RECORD_MIN earlier
 *              values in this playlist (direction applied)
 *   recovery — a metric that a rule fired on in >= 2 of the last 3 cards in
 *              this playlist is now more than RECOVERY_MIN better than normal
 *   first    — a rule fires that has not fired in the last FIRST_WINDOW cards
 *              in this playlist
 * Priority record > recovery > first; never the same kind twice in a row;
 * at most DAY_CAP per play day. Every number comes from the snapshot or the
 * stored history (the same rule as everywhere: measured or his own normal).
 *
 * State lives in profile.eventState, per playlist. Pure functions below take
 * the state in and mutate it; director.js persists it with the profile.
 */
'use strict';
const M = require('./metrics');

const RECORD_MIN = 30;         // earlier values in the playlist before "best" means anything
const RECOVERY_MIN = 0.10;     // better than normal by more than this share
const FIRST_WINDOW = 20;       // a rule not seen in this many cards is news again
const DAY_CAP = 3;             // lines per play day
const DAY_START_HOUR = 6;

function playDay(iso){
  const t = new Date(iso || Date.now());
  if (!Number.isFinite(t.getTime())) return null;
  t.setHours(t.getHours() - DAY_START_HOUR);
  return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}
const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;

function laneOf(state, pl){
  if (!state.lanes || typeof state.lanes !== 'object') state.lanes = {};
  const l = state.lanes[pl] || (state.lanes[pl] = { rules: [], fired: [], records: {} });
  if (!Array.isArray(l.rules)) l.rules = [];
  if (!Array.isArray(l.fired)) l.fired = [];
  if (!l.records || typeof l.records !== 'object') l.records = {};
  return l;
}

/* snaps: [{id, value, baseline:{mean,n}|null, gated}] (the card's own metrics).
 * fired: { ruleId, metricId } of this card's problem line, or null.
 * Returns the event (or null) WITHOUT changing state — update() does that. */
function detect(state, pl, snaps, fired, at, en){
  if (!state || !pl) return null;
  const lane = laneOf(state, pl);
  const cands = [];
  for (const s of snaps || []){
    if (!s || !Number.isFinite(s.value) || !M.DEFS[s.id] || !M.ranked(s.id)) continue;
    const dir = M.DEFS[s.id].direction;
    if (!dir) continue;
    const rec = lane.records[s.id];
    if (rec && rec.n >= RECORD_MIN && (s.value - rec.best) * dir > 0 && M.fmt(s.id, s.value) !== M.fmt(s.id, rec.best))
      cands.push({ kind: 'record', metricId: s.id, facts: { value: s.value, prevBest: rec.best, n: rec.n } });
  }
  // recovery: rules fired on this metric in >= 2 of the last 3 cards here
  const last3 = lane.fired.slice(-3);
  const flagged = {};
  for (const m of last3) if (m) flagged[m] = (flagged[m] || 0) + 1;
  for (const id of Object.keys(flagged)){
    if (flagged[id] < 2) continue;
    const s = (snaps || []).find(x => x && x.id === id);
    if (!s || !s.baseline || !Number.isFinite(s.baseline.mean) || s.gated || !M.DEFS[id]) continue;
    const dir = M.DEFS[id].direction, b = s.baseline.mean;
    if (!dir || !b) continue;
    const good = (s.value - b) / Math.abs(b) * dir;
    if (good > RECOVERY_MIN) cands.push({ kind: 'recovery', metricId: id, facts: { value: s.value, normal: b, flagged: flagged[id] } });
  }
  if (fired && fired.ruleId && !lane.rules.slice(-FIRST_WINDOW).includes(fired.ruleId))
    cands.push({ kind: 'first', metricId: fired.metricId, ruleId: fired.ruleId, facts: {} });

  const order = { record: 0, recovery: 1, first: 2 };
  cands.sort((a, b) => order[a.kind] - order[b.kind]);
  const day = playDay(at);
  const dayCount = state.day === day ? (state.dayCount | 0) : 0;
  if (dayCount >= DAY_CAP) return null;
  const pick = cands.find(c => c.kind !== state.lastKind) || null;
  if (!pick) return null;
  pick.text = textOf(pick, pl, en);
  return pick;
}

function textOf(e, pl, en){
  // the name follows `en` like the sentence around it, not the engine language
  const label = M.labelWithUnit(e.metricId, en ? 'en' : 'da');
  const f = e.facts;
  if (e.kind === 'record')
    return en
      ? cap(label) + ' ' + M.fmt(e.metricId, f.value) + ' — your best in ' + (f.n + 1) + ' ' + pl + ' matches.'
      : cap(label) + ' ' + M.fmt(e.metricId, f.value) + ' — din bedste i ' + (f.n + 1) + ' ' + pl + '-kampe.';
  if (e.kind === 'recovery')
    return en
      ? cap(label) + ' ' + M.fmt(e.metricId, f.value) + ' against your normal ' + M.fmt(e.metricId, f.normal)
        + ' — on the right side again after ' + f.flagged + ' of your last 3 ' + pl + ' matches were flagged for it.'
      : cap(label) + ' ' + M.fmt(e.metricId, f.value) + ' mod normalt ' + M.fmt(e.metricId, f.normal)
        + ' — på den rigtige side igen efter at ' + f.flagged + ' af dine sidste 3 ' + pl + '-kampe blev markeret for den.';
  return null;   // 'first' carries the problem line itself — the card already has it
}

/* Fold this card into the lane AFTER detect(): records, rule history, the
 * fired-metric ring, and the day counter when a line was shown. Private and
 * collecting cards are not passed here (nothing to learn from them). */
function update(state, pl, snaps, fired, at, shown){
  if (!state || !pl) return;
  const lane = laneOf(state, pl);
  for (const s of snaps || []){
    if (!s || !Number.isFinite(s.value) || !M.DEFS[s.id] || !M.ranked(s.id) || !M.DEFS[s.id].direction) continue;
    const dir = M.DEFS[s.id].direction;
    const rec = lane.records[s.id];
    if (!rec) lane.records[s.id] = { best: s.value, n: 1 };
    else { if ((s.value - rec.best) * dir > 0) rec.best = s.value; rec.n++; }
  }
  lane.rules.push(fired && fired.ruleId ? fired.ruleId : null);
  if (lane.rules.length > FIRST_WINDOW) lane.rules.splice(0, lane.rules.length - FIRST_WINDOW);
  lane.fired.push(fired && fired.ruleId ? fired.metricId : null);
  if (lane.fired.length > 3) lane.fired.splice(0, lane.fired.length - 3);
  const day = playDay(at);
  if (state.day !== day){ state.day = day; state.dayCount = 0; }
  // "never the same kind twice in a row" is about consecutive CARDS: a card
  // with no line clears it, so a kind is not locked out for the rest of time
  if (shown){ state.dayCount = (state.dayCount | 0) + 1; state.lastKind = shown.kind; }
  else state.lastKind = null;
}

module.exports = { detect, update, textOf, RECORD_MIN, RECOVERY_MIN, FIRST_WINDOW, DAY_CAP };
