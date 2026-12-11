/* RL Director — metric engine (M1).
 * Pure functions only: digest in, numbers out. No I/O, no clocks, no LLM.
 * Contract per rl-director/DESIGN.md §3: every number the coach ever says
 * is born here; templates and rules may only quote these values.
 */
'use strict';

const MIN_BASELINE = 10;   // matches folded into a baseline before advice fires (DESIGN §4)
const EWMA_ALPHA = 0.1;    // ~ last 20 matches carry the weight
const BOOST_LOW_AT = 15;   // recorder counts samples with Boost < 15 (fixed at capture time)

/* ---------------- speed units (M4b) ----------------
 * Players[].Speed is a bare scalar. The feed never names its unit, so it was
 * measured instead, against a running match on 2026-07-27:
 *
 *   - across 50k+ frames and three players the value NEVER exceeded 82.800,
 *     and hit exactly 82.800 repeatedly — a clamp, not a coincidence
 *   - Rocket League's own constants are supersonic 2200 uu/s and max car speed
 *     2300 uu/s, with 1 uu = 1 cm  (RLBot, "Useful Game Values":
 *     https://github.com/RLBot/RLBot/wiki/Useful-Game-Values — "1 uu = 1 cm
 *     (e.g. 2778 uu/s = 100 km/h)")
 *   - 2300 uu/s x 0.036 = 82.80 km/h exactly, and the observed supersonic
 *     crossings cluster at 2200 uu/s x 0.036 = 79.2
 *
 * So this feed speaks km/h, and the speed is NOT unitless after all — the M4b
 * spec assumed it might be and forbade writing a unit; the measurement settles
 * it, and §3c of that spec is explicit that a settled unit may be shown.
 *
 * It is still a per-installation fact, not a universal one: the value tracks
 * the game's own INTERFACE metric/imperial setting, so somebody else's copy can
 * hand out mph. Hence a stored choice with an Auto default, and an auto-detect
 * that reads the unit off the physics rather than guessing: the fastest sample
 * seen WHILE bSupersonic is true must lie between the supersonic threshold and
 * the speed cap, and those two bands do not overlap between unit systems.
 *
 * Distances are derived from speed x time and are therefore in real metres —
 * that part needs no setting, only the right divisor.
 */
const UNITS = {
  kmh: { speed: 'km/t', dist: 'm',  toDist: v => v / 3.6,      cap: 82.8,  ssMin: 60 },
  mph: { speed: 'mph',  dist: 'yd', toDist: v => v * 0.48889,  cap: 51.45, ssMin: 30 },
  uus: { speed: 'uu/s', dist: 'm',  toDist: v => v / 100,      cap: 2300,  ssMin: 1500 }
};
const UNIT_AUTO_ORDER = ['uus', 'kmh', 'mph'];   // tested high band first

/* The unit the surfaces print. Set once from profile.json at director init —
 * a configuration constant like BOOST_LOW_AT, not runtime state, so fmt() stays
 * the pure (id, value) function every caller already relies on. */
let unitResolved = null;                         // null until measured or chosen
/* `choice` is what the player picked ('auto'|'kmh'|'mph'|'uus'); `detected` is
 * what detectUnit() has read off the feed so far. An explicit choice always
 * wins — the player knows which units his own game is set to. */
function configureUnits(choice, detected){
  unitResolved = UNITS[choice] ? choice : (UNITS[detected] ? detected : null);
  return unitResolved;
}
/* Read the unit off a digest's own movement record. Needs one supersonic
 * moment in the match; without one it returns null and the surfaces print the
 * number with no unit rather than a guessed one. */
function detectUnit(src){
  if (!src) return null;
  const mv = src.movement || src;
  let best = 0;
  for (const k of Object.keys(mv || {})){
    const v = mv[k] && mv[k].ssMaxSpd;
    if (typeof v === 'number' && v > best) best = v;
  }
  if (!best) return null;
  // Both edges, not just the lower one. The fastest sample taken WHILE
  // supersonic must lie between the supersonic threshold and the speed cap, so
  // a value outside every band is not evidence for the nearest one — it is
  // evidence that something is wrong, and the honest answer is "unknown".
  for (const u of UNIT_AUTO_ORDER)
    if (best >= UNITS[u].ssMin && best <= UNITS[u].cap * 1.02) return u;
  return null;
}
function unitInfo(){ return UNITS[unitResolved] || null; }
function currentUnit(){ return unitResolved; }
/* Suffix for a metric, for the HTML surfaces only. It is deliberately NOT part
 * of fmt(): the LLM grounding validator canonicalises every number it is shown,
 * and "46 km/t" canonicalises to null — a unit inside a value string would make
 * every true number the model quotes look invented and reject the whole answer
 * (grounding.js canon()). Units live in labels and in HTML, never in values.
 *
 * `lang` ('da'|'en') overrides the engine language for this one call. Omitted,
 * both functions follow configureLanguage() as before. A caller that is TOLD
 * its language (events.textOf's `en`) passes it, or the sentence and the name
 * inside it can come out in two languages (24/9: "Holdets førstetouch på
 * kickoffs 100% — your best in 191 3v3 matches."). */
function unitFor(id, lang){
  const u = unitInfo(), d = DEFS[id];
  if (!u || !d || !d.unit) return '';
  // km/t is Danish; English surfaces say km/h (22/9, audit UI-03 — the English
  // reports printed "Average speed (km/t)", and the EN persona promised km/h).
  // The unit KEY stays 'kmh' everywhere it is stored.
  if (d.unit === 'speed') return u.speed === 'km/t' && (lang || langResolved) === 'en' ? 'km/h' : u.speed;
  return d.unit === 'dist' ? u.dist : '';
}
function labelWithUnit(id, lang){
  const d = DEFS[id];
  // label_da exists once configureLanguage() has run; before that .label IS Danish
  const label = !lang ? d.label
    : lang === 'en' ? (LABELS_EN[id] || d.label_da || d.label)
    : (d.label_da || d.label);
  const s = unitFor(id, lang);
  return s ? label + ' (' + s + ')' : label;
}
/* speed x seconds -> distance in the unit system's short distance unit. */
function toDist(speedSeconds){
  const u = unitInfo();
  return u ? u.toDist(speedSeconds) : null;
}
/* "Slow" has no in-game constant to anchor to, so it is anchored to the car
 * instead: 30% of the speed cap. Expressing it as a FRACTION rather than a
 * number of km/h is what keeps it the same physical speed for a player whose
 * game reports mph. Measured against 5 minutes of live 3v3 it sits at roughly
 * a fifth of playing time for all three players — low enough to mean something,
 * common enough to move. The recorder stores a full speed histogram precisely
 * so this line can be redrawn later without re-recording anything. */
const SLOW_FRACTION = 0.30;
function slowThreshold(){
  const u = unitInfo();
  return u ? Math.round(u.cap * SLOW_FRACTION) : null;
}

/* Field orientation. Calibrated from observed goals when the digest carries
 * goal impact Y (recorder >= 1.1.0), like the board's tactical calls.
 * Fallback is the engine constant: Blue (team 0) defends -Y, attacks +Y
 * (RLBot wiki, "Useful game values": back walls y=±5120, negative Y is
 * towards Blue's goal). Teams never switch ends in Rocket League.
 */
function attackSign(digest, teamNum){
  for (const g of digest.goals || []){
    if (typeof g.impactY === 'number' && Math.abs(g.impactY) > 4000)
      return g.team === teamNum ? Math.sign(g.impactY) : -Math.sign(g.impactY);
  }
  return teamNum === 0 ? 1 : -1;
}

/* Playlist from max team size — final rosters can be uneven (leavers,
 * tournament shorthanded play), so the larger side names the playlist.
 *
 * Unless the game's own id fixes the size (22/9, audit engine-03): a leaver
 * shrinks the final roster, and 2 of 238 id-stamped ranked matches were filed
 * one size down and folded there — 2026-08-26T00-59-46 (id 11, Doubles
 * Ranked) went into 1v1 with 19 metrics. The table holds only ids whose name
 * says the size; tournaments (34), rumble-casual (18), private (6/22) and
 * every other id keep the roster reading. */
const SIZE_BY_ID = { 1: 1, 10: 1, 2: 2, 11: 2, 27: 2, 3: 3, 13: 3, 28: 3, 29: 3, 30: 3, 4: 4, 61: 4 };
function playlistOf(digest){
  const id = digest && typeof digest.playlistId === 'number' ? digest.playlistId : null;
  if (id !== null && SIZE_BY_ID[id]) return SIZE_BY_ID[id] + 'v' + SIZE_BY_ID[id];
  const n = [0, 0];
  for (const p of digest.players || []) if (p.team === 0 || p.team === 1) n[p.team]++;
  const size = Math.max(n[0], n[1]);
  return size >= 1 && size <= 4 ? size + 'v' + size : 'other';
}

/* ---------------- match type from the game's own playlist id ----------------
 * envelope.playlistId (adapterVersion 1.4.0+) is the RAW Game.PlaylistId the
 * feed sent — stamped because team size alone cannot see a private lobby:
 * 14/8-2026 a private match with 4 active players landed as "1v1" (final
 * roster held 2) and polluted the week's 1v1 numbers.
 *
 * Names verbatim from the BakkesMod SDK reference "Known Playlist IDs"
 * (last updated October 2025):
 *   https://bakkesplugins.com/wiki/bakkesmod-sdk/code-snippets/playlist-id
 * The table is data; every INTERPRETATION of it lives in this file so the
 * mapping can be revised without re-recording anything (same principle as
 * BOOST_LOW_AT and the speed histogram).
 */
const PLAYLIST_NAMES = {
  '-2': 'Intermission', 0: 'Casual', 1: 'Duel', 2: 'Doubles', 3: 'Standard',
  4: 'Chaos', 6: 'Private Match', 7: 'Season', 8: 'Exhibition', 9: 'Training',
  10: 'Duel (Ranked)', 11: 'Doubles (Ranked)', 13: 'Standard (Ranked)',
  15: 'Snow Day', 16: 'Rocket Labs', 17: 'Hoops', 18: 'Rumble', 19: 'Workshop',
  20: 'Custom Training Editor', 21: 'Custom Training', 22: 'Tournament Match (Custom)',
  23: 'Dropshot', 24: 'Local Match', 26: 'External Match (Ranked)', 27: 'Hoops (Ranked)',
  28: 'Rumble (Ranked)', 29: 'Dropshot (Ranked)', 30: 'Snow Day (Ranked)',
  31: 'Ghost Hunt', 32: 'Beach Ball', 33: 'Spike Rush', 34: 'Tournament Match (Automatic)',
  35: 'Rocket Labs', 37: 'Dropshot Rumble', 38: 'Heatseeker', 41: 'Boomer Ball',
  43: 'Heatseeker Doubles', 44: 'Winter Breakaway', 46: 'Gridiron', 47: 'Super Cube',
  48: 'Tactical Rumble', 49: 'Spring Loaded', 50: 'Speed Demon', 52: 'Gotham City Rumble',
  54: 'Knockout', 55: 'confidential_thirdwheel_test', 61: 'Ranked 4v4 Quads',
  62: 'MagnusFutball', 64: 'GodBallSpooky', 65: 'GodBallHaunted', 66: 'GodBallRicochet',
  67: 'CubicSpooky', 68: 'GForceFrenzy', 70: 'RumShotDoubles', 72: 'Territory',
  73: 'OnlineFreeplay', 74: 'TerritoryDoubles', 75: 'GodballTerritory',
  76: 'GodballTerritoryDoubles', 77: 'NonStandardSoccar', 79: 'SnowdayTerritory',
  80: 'RunItBack', 81: 'CarWars', 82: 'PizzaParty', 83: 'PushThePuck', 84: 'Possession',
  86: 'FCShowdown', 87: 'Sacrifice', 88: 'JumpJam'
};
/* Ids counted as a private/self-arranged lobby rather than matchmade play.
 * 6 'Private Match' is the proven case (14/8). 22 'Tournament Match (Custom)'
 * is a self-arranged bracket by its own name — automatic tournaments (34) are
 * matchmade competitive play and stay out. Scope decided by the user 15/8. */
const PRIVATE_PLAYLIST_IDS = new Set([6, 22]);

function playlistIdOf(digest){
  return typeof digest.playlistId === 'number' ? digest.playlistId : null;
}
function playlistNameOf(digest){
  const id = playlistIdOf(digest);
  return id === null ? null : PLAYLIST_NAMES[id] || ('ukendt playlist-id ' + id);
}
/* Where a digest's privacy verdict comes from, and what it is.
 *   { private: true|false, source: 'playlistId' }  — MEASURED off the feed
 *   { private: true|false, source: 'attested'   }  — the USER's own statement
 *       (digest.attested = { private, by: 'user', at, note }): the only way an
 *       old digest, recorded before the id was stamped, can be classified.
 *       Never written by the engine — it is his word, and the field says so.
 *   { private: null,       source: null         }  — cannot know
 * The measured id always wins over an attestation; both are kept apart from
 * "unknown" so no surface can quote a guess as a measurement. */
function privacyOf(digest){
  const id = playlistIdOf(digest);
  if (id !== null) return { private: PRIVATE_PLAYLIST_IDS.has(id), source: 'playlistId' };
  const a = digest && digest.attested;
  if (a && typeof a.private === 'boolean') return { private: a.private, source: 'attested' };
  return { private: null, source: null };
}
/* Tri-state on purpose: true/false is known (measured or attested — see
 * privacyOf for which), null is "cannot know" — an old digest with no
 * attestation, or a feed that never sent the id. Policy downstream treats null
 * as not-private, but must never claim it was measured (missing is not zero —
 * the M4b movement lesson). */
function isPrivate(digest){
  return privacyOf(digest).private;
}
/* What a private match IS, for a surface that names it: the playlist's own
 * name when measured, "privat (din vurdering)" when attested. */
function privateLabel(digest, en){
  const p = privacyOf(digest);
  if (p.private !== true) return null;
  if (p.source === 'playlistId') return playlistNameOf(digest);
  return en ? 'private (your own call)' : 'privat (din vurdering)';
}

/* ---------------- match kind + baseline bucket (17/8-2026) ----------------
 * Team size alone cannot tell Ranked Standard from an automatic tournament,
 * and the archive proved it matters: of the 63 "3v3" matches in W33 only 8
 * carried id 13 (Ranked Standard), 3 were tournaments (34), 2 Rumble (28) and
 * 50 were written by adapters < 1.4.0 that never stamped the id — while TRN
 * showed ~45 tournament matches the same week. Tournament opponents are a
 * different population, so folding them into "your normal in 3v3" makes the
 * normal a blend that is true in neither.
 *
 * KIND is what the game's own id says the match was; the BUCKET is which
 * baseline the match is measured against and folded into.
 *
 * The USER's decision (17/8-2026): tournaments COUNT, on equal footing with
 * ranked — "jeg gir den lige så meget gas i turneringer som i competitive,
 * måske endda mere". Measurement follows where the effort actually goes, and
 * splitting tournaments out would remove half the data that describes his real
 * game. So the id is used to SHOW the distribution ("3v3: 20 ranked · 40
 * turnering") and to match TRN's separate counters — never to split a normal
 * between ranked and tournament. Rumble: not decided; keeps the behaviour it
 * had (counted under the size), to be asked about at some point.
 *
 *   ranked  (10/11/13)      -> the size key itself:   '3v3'
 *   tournament (34)         -> the size key itself:   '3v3'   (user's decision)
 *   rumble (18/28)          -> the size key itself:   '3v3'   (undecided, unchanged)
 *   unknown (no id at all)  -> the size key itself:   '3v3'   (kindKnown:false)
 *   casual (0-4)            -> '3v3 Casual'                    (out of the normal)
 *   other (any other id)    -> '3v3 <the game's own playlist name>'
 *   private (6/22)          -> the size key (never folded — director.privateCard)
 *
 * The size key therefore means "competitive play at that team size" — the
 * same thing it has meant since day one — and no mature row goes immature on
 * the day this landed (M4's rule: maturity is judged on the baseline as it
 * stood at the week's start, immature rows are grey and unjudged). `idWeight`
 * on the bucket (snapshotAndFold) says how much of a normal rests on matches
 * whose kind the game itself stamped, and `kinds` counts what went in.
 *
 * An id-less match is NEVER reclassified from context (roster shape, time of
 * day, TRN counts): it keeps the size label and says so. Missing is not
 * "ranked" any more than missing is zero.
 *
 * The bucket words are the game's own UI words (Casual, …): the game UI stays
 * English in every report language, and a stored profile key must not change
 * with the language setting. */
const KIND_IDS = {
  ranked:     [10, 11, 13],            // Duel / Doubles / Standard (Ranked)
  tournament: [34],                    // automatic tournaments — counted with ranked (user, 17/8)
  rumble:     [18, 28],                // Rumble / Rumble (Ranked) — counted under the size (undecided)
  casual:     [0, 1, 2, 3, 4],         // Casual / Duel / Doubles / Standard / Chaos — own bucket
  private:    [6, 22]                  // = PRIVATE_PLAYLIST_IDS
};
const KIND_BY_ID = {};
for (const k of Object.keys(KIND_IDS)) for (const id of KIND_IDS[k]) KIND_BY_ID[id] = k;
/* Kinds that get a bucket of their own, and the game-UI word that names it.
 * Everything not listed here (and not 'other') shares the size key. */
const KIND_WORD = { casual: 'Casual' };
const KIND_ORDER = ['ranked', 'tournament', 'rumble', 'casual', 'other', 'unknown', 'private'];
/* Share of a bucket's EWMA weight that must come from id-stamped matches before
 * the distribution behind the normal counts as KNOWN rather than estimated
 * (<= 10% id-less weight left). Reached after 22 consecutive stamped folds at
 * alpha 0.1: 1 - 0.9^22 = 0.90. */
const ID_COVERAGE_OK = 0.9;

function matchKindOf(digest){
  const id = playlistIdOf(digest);
  if (id === null) return 'unknown';
  return KIND_BY_ID[id] || 'other';
}
function bucketOf(digest){
  const size = playlistOf(digest);
  const id = playlistIdOf(digest);
  const kind = matchKindOf(digest);
  let key = size;
  if (KIND_WORD[kind]) key = size + ' ' + KIND_WORD[kind];
  else if (kind === 'other') key = size + ' ' + (PLAYLIST_NAMES[id] || ('id ' + id));
  return { key, size, kind, id, known: id !== null, name: id === null ? null : playlistNameOf(digest) };
}
/* Report word for a kind — Danish by default, English on the EN switch. */
function kindLabel(kind, en){
  const da = { ranked: 'ranked', tournament: 'turnering', rumble: 'rumble', casual: 'casual',
               other: 'andet', unknown: 'uden playlist-id', private: 'privat' };
  const enW = { ranked: 'ranked', tournament: 'tournament', rumble: 'rumble', casual: 'casual',
                other: 'other', unknown: 'no playlist id', private: 'private' };
  return (en ? enW : da)[kind] || kind;
}

/* ---------------- mutators (6/9-2026) ----------------
 * The feed never names a mutator, and the digest has no field for one — so a
 * mutator is READ OFF the telemetry, the same way the speed unit is. The one
 * that matters is "unlimited boost": on 5/9-2026 three automatic-tournament
 * matches (playlist 34, NeoTokyo_Arcade / Labs_PillarWings) ran with boost
 * pinned at 100. The engine measured 0% under 15 boost and an average of
 * 99.6-99.95, the session report crowned boost_low_share/boost_avg "strongest"
 * (a mutator artefact, not discipline), the EWMA normals for boost moved by
 * fifteen points in one evening, and dist_per_touch 221/291 m — driving with
 * infinite boost is a different sport — dragged the evening's mission target
 * up. None of it was measured on the game the normal describes.
 *
 * Calibrated on the whole archive (574 matches carrying a movement record):
 *   - every normal match spends at most 45% of its seconds at boost >= 95
 *     (max 0.454, average never above 70.3)
 *   - every unlimited-boost match spends >= 99.4% there, average >= 99.6
 * The K4W blind test (rl-director/k4w-rosen-blindtest/merge.js) drew its line
 * at an average of 95 over the old sample accumulator and called everything
 * above it "boost-100 mode". Same line here, on the time-weighted record the
 * boost metrics themselves are computed from (movement[].bhist / boostInt),
 * plus the share of time at the top so that a single number cannot trip it.
 * The seconds at kickoff spawn (33 boost) are why it is "almost" the whole
 * match: 0.3-2.3 s per match in bin 30-35, then the mutator pins it again.
 *
 * What a detected mutator DOES is decided by the metric registry: every DEF
 * marked boostBound is left absent for that match (missing, not zero — the
 * M4b lesson), so no surface can fold, rank, praise, blame or aim at it.
 * Bound: boost, the whole movement family, and — since the evening of 6/9 —
 * touch power and kickoff touch power (see the DEFS comment: ball speed off a
 * touch is car speed, and car speed is the mutator's). W/L, goals, first
 * touches on kickoffs, touches, demos and passes still count: the mutator
 * does not change whose touch it was. A partial (in-flight) record shorter
 * than UNLIMITED_BOOST_MIN_SEC is not judged — early in a normal match the
 * first 100-pad can hold the level at the top for most of a few seconds.
 */
const UNLIMITED_BOOST_AVG = 95;          // the blind test's line (merge.js: boostAvg0 < 95 = real play)
const UNLIMITED_BOOST_TOP_AT = 95;       // a second counts as "at the top" from this boost level
const UNLIMITED_BOOST_TOP_SHARE = 0.9;   // ...and this share of the measured seconds must sit there
const UNLIMITED_BOOST_MIN_SEC = 60;      // shorter records (live meter) are not judged
const UNLIMITED_BOOST_MIN_SAMPLES = 500; // pre-1.2.0 digests: the sample accumulator needs this many

/* ---- "Ball Max Speed" (17/9-2026) ----
 * The ball is clamped at 6000 uu/s and the car at 2300 (RLBot "Useful Game
 * Values"), so the ball's ceiling is 6000/2300 = 2.6087 x the car cap in
 * whatever unit the feed speaks: 216 km/t, 134.2 mph, 6000 uu/s. The mutator
 * "Ball Max Speed: Fast / Super Fast" lifts that clamp, and nothing else can:
 * on 3/9-2026 (a tester) and on 3/8, 13/8 and 6/9 (the owner) every player's
 * hits pinned at exactly 540 km/t = 2.5 x the ceiling — all of them Pentathlon
 * tournament rounds (official, playlist 34, five modes rotating per round; the
 * owner 17/9): the "Speed Demon" round is unlimited boost + a super-fast ball
 * + demolition on contact, which is exactly what the telemetry shows. Calibrated on 626 + 378 online matches with a
 * per-hit record: not one normal match holds a single hit above the ceiling —
 * the ceiling itself IS reached (215/216 pinned in hard-shooting matches),
 * hence the margin — while the mutator matches hold 5 to 310 of them.
 *
 * Read off ALL players' hits, never just the tracked player's: in the 16:01
 * match that day his own hardest touch was 170 while two opponents sat at
 * 540. A lobby setting shows in everybody's ball. What it blocks is decided by
 * the registry (DEFS[id].ballBound): touch power and kickoff touch power — the
 * ball's speed off a touch is the mutator's ceiling, not the player's power.
 * Boost and movement are the car's and stay measured. */
const BALL_CAP_PER_CAR = 6000 / 2300;
const BALL_SPEED_MARGIN = 1.03;       // a hit must clear the ceiling by this before it counts as impossible
const BALL_SPEED_MIN_EVENTS = 3;      // ...and be seen this many times — or
const BALL_SPEED_MIN_PLAYERS = 2;     // ...from this many different players (a glitch has one author)

/* ---- "Boost Amount: Recharge" (17/9-2026) ----
 * Boost never rises smoothly in Rocket League: a small pad is +12 at once, a
 * big pad +100, a kickoff or a respawn sets 33 — every increase is a jump.
 * Under "Boost Amount: Recharge (Slow / Fast)" the tank refills by itself, a
 * few points a second, for as long as the boost button is up. That is a ramp
 * no pad line can draw. Calibrated on 699 ranked/casual/private matches with a
 * per-second boost record (timeline[me].bst): the longest run of consecutive
 * seconds rising by less than a pad (0 < Δ < 12) is 8 s and gains at most +48
 * (a pad line with the boost feathered in between) — while the five Pentathlon
 * tournament rounds found with the mutator (owner 17/8, 23/8, 5/9, 6/9; a
 * tester 2/9; all playlist 34) hold runs of 9-12 s gaining +67 to +96. Both are demanded, once,
 * for the tracked player. Bound like unlimited boost (the owner's call, 17/9):
 * a self-filling tank is a different boost economy, so boost, movement and
 * touch power are the mutator's. A record shorter than UNLIMITED_BOOST_MIN_SEC
 * is not judged, and a tank pinned at 100 draws no ramp — the two boost
 * verdicts cannot overlap. */
const RECHARGE_STEP_MAX = 12;      // a rise of a full small pad or more is a pickup, not a ramp
const RECHARGE_MIN_RUN = 9;        // consecutive seconds of sub-pad rises...
const RECHARGE_MIN_RISE = 55;      // ...gaining at least this much boost, together

const MUTATOR_WORDS = {
  unlimited_boost: { da: 'ubegrænset boost',   en: 'unlimited boost' },
  boost_recharge:  { da: 'genopladende boost', en: 'recharging boost' },
  ball_max_speed:  { da: 'hurtig bold',        en: 'fast ball' }
};
/* What each mutator leaves unmeasured — the honest half of every note. */
const MUTATOR_NOTES = {
  unlimited_boost: { da: 'boost, afstand og slagkraft ikke målt', en: 'boost, distance and touch power not measured' },
  boost_recharge:  { da: 'boost, afstand og slagkraft ikke målt', en: 'boost, distance and touch power not measured' },
  ball_max_speed:  { da: 'slagkraft ikke målt',                   en: 'touch power not measured' }
};
/* Which registry flag a mutator blocks. A new mutator = a word, a note, a
 * flag on the DEFS it invalidates, and a reader in mutatorsOf — nothing else. */
const MUTATOR_BINDS = { unlimited_boost: 'boostBound', boost_recharge: 'boostBound', ball_max_speed: 'ballBound' };

/* ---- The head before the first kickoff (22/9-2026, audit engine-01) ----
 * The recorder books every second the clock moves, and in an automatic
 * tournament the clock also moves BEFORE the match: a countdown 150 -> 1 with
 * the cars parked, then the real kickoff at 300. Ranked curves often carry a
 * second or two of the previous match's clock the same way (115, then 300).
 * All of it went into the movement totals as play. Measured on the archive:
 * 120 of 529 online curves had a head of >= 10 s (73 tournament, 47 id-less,
 * 0 ranked/casual), mean speed 0-4 and boost 33-98 in it, 0 own touches.
 * 2026-09-18T16-01-17: boost_low_share 0.415 recorded against 0.529 without
 * the head, speed_avg 38.6 against 48.9; touches_per_min read a median 18% low
 * in 85 matches. Tournaments share the normal with ranked (the owner's call,
 * 17/8), so the ranked normals carried it.
 *
 * The head is recognisable on the per-second curve: the clock JUMPS UP into
 * the match (1 -> 300, 115 -> 300). Inside a match it never does — regulation
 * counts down, overtime counts up ONE second at a time. So everything before
 * the first jump of >= HEAD_JUMP_MIN is the head. Each head bucket is one tick
 * of a running clock, i.e. one second, and holds that second's mean speed,
 * boost and air share (server.js mvCompact) — so the head's share of the
 * totals is taken back out: sums exactly, seconds by bucket count.
 * The recorder drops the head itself from adapter 1.6.0 (digest.liveAt); on
 * such a digest the curve has no jump and nothing here changes. */
const HEAD_JUMP_MIN = 30;
const HEAD_LONG = 10;          // from this many head seconds a histogram metric we cannot correct is left absent
function headLen(t){
  if (!Array.isArray(t)) return 0;
  for (let i = 1; i < t.length; i++)
    if (typeof t[i] === 'number' && typeof t[i - 1] === 'number' && t[i] - t[i - 1] >= HEAD_JUMP_MIN) return i;
  return 0;
}
/* The player's head: seconds and the sums the movement record holds for them,
 * or null when his curve has none. */
function headOf(digest, me){
  const tl = digest && me && digest.timeline ? digest.timeline[me.name] : null;
  if (!tl || !Array.isArray(tl.t)) return null;
  const h = headLen(tl.t);
  if (!h) return null;
  const num = (a, i) => (Array.isArray(a) && typeof a[i] === 'number' ? a[i] : 0);
  const out = { sec: h, spd: 0, bst: 0, air: 0, minBoost: Infinity, maxSpeed: 0, top: 0 };
  for (let i = 0; i < h; i++){
    const s = num(tl.spd, i), b = num(tl.bst, i);
    out.spd += s; out.bst += b; out.air += num(tl.air, i);
    if (b < out.minBoost) out.minBoost = b;
    if (s > out.maxSpeed) out.maxSpeed = s;
    if (b >= UNLIMITED_BOOST_TOP_AT) out.top++;
  }
  return out;
}
/* The movement record's totals for the match itself — the head taken out.
 * null when nothing is left (a record that was all head). */
function liveOf(mv, head){
  if (!mv || !(mv.sec > 0)) return null;
  if (!head) return { sec: mv.sec, spdInt: mv.spdInt, boostInt: mv.boostInt, airSec: mv.airSec, head: 0 };
  const sec = mv.sec - head.sec;
  if (!(sec > 0)) return null;
  return { sec, spdInt: Math.max(0, mv.spdInt - head.spd), boostInt: Math.max(0, mv.boostInt - head.bst),
           airSec: Math.max(0, mv.airSec - head.air), head: head.sec };
}

/* The tracked player's boost profile for the match, from the record the boost
 * metrics are computed from — or, for a digest older than adapter 1.2.0, from
 * the sample accumulator the blind test used. null when neither exists.
 * The pre-kickoff head is taken out (engine-01): a tournament countdown
 * parked at 33 boost would otherwise pull a pinned-at-100 match under the line. */
function boostProfile(digest, me){
  if (!digest || !me) return null;
  const mv = (digest.movement || {})[me.name];
  if (mv && mv.sec > 0 && Array.isArray(mv.bhist) && mv.bhistW > 0){
    let top = 0;
    for (let i = 0; i < mv.bhist.length; i++){
      const lo = i * mv.bhistW, hi = lo + mv.bhistW;
      if (lo >= UNLIMITED_BOOST_TOP_AT) top += mv.bhist[i];
      else if (hi > UNLIMITED_BOOST_TOP_AT) top += mv.bhist[i] * ((hi - UNLIMITED_BOOST_TOP_AT) / mv.bhistW);   // part-bin
    }
    const head = headOf(digest, me), live = liveOf(mv, head);
    if (live) return { source: 'movement', sec: live.sec, avg: live.boostInt / live.sec,
                       topShare: Math.max(0, top - (head ? head.top : 0)) / live.sec };
  }
  const bo = (digest.boost || {})[me.name];
  if (bo && bo.samples > 0)
    return { source: 'samples', sec: null, samples: bo.samples, avg: bo.sum / bo.samples, topShare: null, low: bo.low | 0 };
  return null;
}

/* boost profile -> is the boost pinned at the top for the whole match? */
function isUnlimitedBoost(bp){
  if (!bp) return false;
  if (bp.source === 'movement'){
    if (bp.sec < UNLIMITED_BOOST_MIN_SEC) return false;
    return bp.avg >= UNLIMITED_BOOST_AVG && bp.topShare >= UNLIMITED_BOOST_TOP_SHARE;
  }
  // sample accumulator only (no boost metrics exist for these digests anyway,
  // so this can only ever LABEL a match): the blind test's line, and not a
  // single sample under BOOST_LOW_AT
  if (bp.samples < UNLIMITED_BOOST_MIN_SAMPLES) return false;
  return bp.avg >= UNLIMITED_BOOST_AVG && bp.low === 0;
}

/* The tracked player's boost ramps: runs of consecutive seconds where the tank
 * rose by less than a pad. From the per-second record (timeline[me].bst);
 * null when the digest has none. */
function rechargeProfile(digest, me){
  if (!digest || !me) return null;
  const tl = digest.timeline && digest.timeline[me.name];
  // The WHOLE curve, the pre-kickoff head included (engine-01 takes the head
  // out of the metrics, not out of this): parked in a recharge round's
  // countdown the tank refills by itself — 2026-09-06T16-16-50 climbs
  // 33 -> 100 in +6/+7 steps while the car stands still, the cleanest ramp
  // the mutator draws. The 0-false calibration above was read on whole curves.
  const b = tl && Array.isArray(tl.bst) ? tl.bst : null;
  if (!b || b.length < 2) return null;
  let run = 0, rise = 0, longest = 0, biggest = 0, ramps = 0;
  const close = () => {
    if (run >= RECHARGE_MIN_RUN && rise >= RECHARGE_MIN_RISE) ramps++;
    if (run > longest) longest = run;
    if (rise > biggest) biggest = rise;
    run = 0; rise = 0;
  };
  for (let i = 1; i < b.length; i++){
    const d = (typeof b[i] === 'number' && typeof b[i - 1] === 'number') ? b[i] - b[i - 1] : NaN;
    if (d > 0 && d < RECHARGE_STEP_MAX){ run++; rise += d; }
    else close();
  }
  close();
  return { sec: b.length, ramps, longest, biggest };
}
function isBoostRecharge(rp){
  if (!rp || rp.sec < UNLIMITED_BOOST_MIN_SEC) return false;
  return rp.ramps >= 1;
}

/* The ball's speed ceiling in the resolved unit — null until a unit is known,
 * and then no ball verdict is given rather than a guessed one. */
function ballCap(){
  const u = unitInfo();
  return u ? u.cap * BALL_CAP_PER_CAR : null;
}
/* The lobby's ball-speed profile: how many hits — by how many different
 * players — sat above the ceiling. From the per-hit record (adapter 1.3.0+),
 * else from each player's hardest touch, where one impossible value per player
 * is all that survives and it takes two players to call it the lobby's. */
function ballSpeedProfile(digest){
  const cap = ballCap();
  if (!digest || !cap) return null;
  const line = cap * BALL_SPEED_MARGIN;
  let over = 0, max = 0;
  const players = new Set();
  const ev = Array.isArray(digest.hitEvents) ? digest.hitEvents : null;
  if (ev && ev.length){
    for (const h of ev){
      if (!h || typeof h.spd !== 'number') continue;
      if (h.spd > max) max = h.spd;
      if (h.spd > line){ over++; players.add(h.name); }
    }
    return { source: 'hitEvents', cap, over, players: players.size, max, events: ev.length };
  }
  const hits = digest.hits && typeof digest.hits === 'object' ? digest.hits : null;
  if (!hits) return null;
  for (const name of Object.keys(hits)){
    const m = hits[name] && hits[name].maxSpeed;
    if (typeof m !== 'number') continue;
    if (m > max) max = m;
    if (m > line){ over++; players.add(name); }
  }
  return { source: 'hits', cap, over, players: players.size, max, events: null };
}
function isBallMaxSpeed(bp){
  if (!bp) return false;
  if (bp.source === 'hitEvents') return bp.over >= BALL_SPEED_MIN_EVENTS || bp.players >= BALL_SPEED_MIN_PLAYERS;
  return bp.players >= BALL_SPEED_MIN_PLAYERS;
}

/* digest -> the mutators read off it, e.g. ['unlimited_boost', 'ball_max_speed'],
 * in registry order; [] for a normal match. Pure, no clock.
 *
 * A boost mutator is the LOBBY's (22/9, audit engine-02): read off the tracked
 * player alone, two Pentathlon recharge rounds on 17/9 (13-08-24, 13-20-20)
 * slipped through — his longest ramp was 8 s / 7 s, one under the 9 s gate,
 * while his team-mates drew 9-10 s ramps of +72 to +80 in the same match — and
 * folded into the 3v3 normal (boost_low_share 0.13 / 0.05 against 0.33). So the
 * verdict is his OR any player whose record is time-weighted: a movement
 * record or a per-second curve, which the feed gives for his own team. Never
 * the sample accumulator: from opponents' replay rows it read 7 false
 * "unlimited boost" verdicts in ranked and casual. Measured with the union:
 * exactly those 2 matches added, nothing else in 535 normal ones. The verdict
 * is the same for every player of the match, so the seeded standard (seed.js,
 * one computeMetrics per player) cannot fold a team-mate's recharge round.
 *
 * For "unlimited boost" a team-mate's record must also cover the MATCH: on
 * the first run of this union two tournament team-mates who sat through the
 * pre-kickoff countdown at 100 boost and left before the kickoff (2026-08-11
 * 21-02-09, 98 s; 2026-09-16 21-01-53, 87 s — curves that never reach the
 * jump to 300) read as pinned at the top. So a team-mate counts only when his
 * curve reaches the kickoff whenever the tracked player's does, and his live
 * seconds are at least half the tracked player's. The recharge union reads
 * whole curves as calibrated: a tank refilling in sub-pad steps is the
 * lobby's setting even in the countdown, and it added no false verdict. */
function mutatorsOf(digest, me){
  const out = [];
  const names = [me && me.name, ...Object.keys((digest && digest.movement) || {}), ...Object.keys((digest && digest.timeline) || {})]
    .filter((n, i, a) => n && a.indexOf(n) === i);
  const tlOf = n => ((digest && digest.timeline) || {})[n];
  const meTl = me && tlOf(me.name);
  const meHead = !!(meTl && headLen(meTl.t) > 0);
  const meBp = boostProfile(digest, me);
  const inMatch = n => {
    const r = (digest.movement || {})[n], tl = tlOf(n);
    if (!(r && r.sec > 0 && Array.isArray(r.bhist) && r.bhistW > 0) || !tl || !Array.isArray(tl.t)) return false;
    if (meHead && !(headLen(tl.t) > 0)) return false;            // never reached the kickoff
    const bp = boostProfile(digest, { name: n });
    return !!bp && (!meBp || !meBp.sec || bp.sec >= meBp.sec / 2);
  };
  if (isUnlimitedBoost(meBp) || names.some(n => n !== (me && me.name) && inMatch(n) && isUnlimitedBoost(boostProfile(digest, { name: n }))))
    out.push('unlimited_boost');
  if (names.some(n => isBoostRecharge(rechargeProfile(digest, { name: n })))) out.push('boost_recharge');
  if (isBallMaxSpeed(ballSpeedProfile(digest))) out.push('ball_max_speed');
  return out;
}

/* Is this metric meaningless under these mutators? Decided by the registry
 * (DEFS[id].boostBound / ballBound via MUTATOR_BINDS), never by a list kept
 * elsewhere. */
function blockedBy(id, mutators){
  if (!Array.isArray(mutators) || !mutators.length) return false;
  const d = DEFS[id];
  if (!d) return false;
  return mutators.some(m => MUTATOR_BINDS[m] && d[MUTATOR_BINDS[m]]);
}
/* hasMutator(list) = any mutator at all; hasMutator(list, id) = that one. */
function hasMutator(mutators, m){
  return Array.isArray(mutators) && (m ? mutators.includes(m) : mutators.length > 0);
}
/* The game-facing word(s): "ubegrænset boost" / "unlimited boost", joined by
 * " + " when a match ran under more than one. */
function mutatorLabel(mutators, en){
  if (!Array.isArray(mutators) || !mutators.length) return '';
  return mutators.map(m => (MUTATOR_WORDS[m] || { da: m, en: m })[en ? 'en' : 'da']).join(' + ');
}
/* The honest sentence every surface prints instead of hiding the match — one
 * clause per mutator: "ubegrænset boost — boost, afstand og slagkraft ikke
 * målt · hurtig bold — slagkraft ikke målt". */
function mutatorNote(mutators, en){
  if (!hasMutator(mutators)) return '';
  const k = en ? 'en' : 'da';
  return mutators.map(m => mutatorLabel([m], en) + ' — ' + ((MUTATOR_NOTES[m] || {})[k] || (en ? 'not measured' : 'ikke målt'))).join(' · ');
}
/* Counts per mutator KIND over a list of matches' mutator arrays. A match under
 * two mutators counts once for each: the chips say what was seen, not rows. */
function mutatorCounts(lists){
  const c = {};
  for (const l of (Array.isArray(lists) ? lists : []))
    for (const m of (Array.isArray(l) ? l : [])) c[m] = (c[m] || 0) + 1;
  return c;
}
/* "3 × ubegrænset boost", "1 × hurtig bold" — one chip per kind seen. */
function mutatorChips(lists, en){
  const c = mutatorCounts(lists);
  return Object.keys(c).map(m => c[m] + ' × ' + mutatorLabel([m], en));
}
/* The report's first-line clause: "3 med ubegrænset boost — boost, afstand og
 * slagkraft ikke målt · 1 med hurtig bold — slagkraft ikke målt". */
function mutatorSummary(lists, en){
  const c = mutatorCounts(lists), k = en ? 'en' : 'da';
  return Object.keys(c).map(m => c[m] + (en ? ' with ' : ' med ') + mutatorLabel([m], en) + ' — ' + ((MUTATOR_NOTES[m] || {})[k] || (en ? 'not measured' : 'ikke målt'))).join(' · ');
}
/* The metric ids a match under these mutators carries no number for — for a
 * surface that reads a STORED card (session, weekly) and must not trust a
 * value a card written before the flag landed still holds. */
function blockedIds(mutators){
  return Object.keys(DEFS).filter(id => blockedBy(id, mutators));
}

/* ---------------- uneven teams (22/9-2026, audit engine-03) ----------------
 * A leaver turns a 3v3 into a 2v3 and the player's numbers into a different
 * game's. Measured over the 570 folded debriefs, split by the final roster
 * (460 even, 37 short-handed, 73 man-up), mean change against the pre-match
 * normal — even rows stay within +-4% on every metric:
 *   short-handed: kickoff_self_ft +46%, touches_per_min +21%, boost_low_share
 *     +20%, kickoff_team_ft +15%, boost_avg -13%, dist_per_touch -24%,
 *     pass_count -23%, off_touch_share -9%, supersonic_share +9%
 *   man-up: kickoff_team_ft +18%, pass_count +14%, supersonic_share +11%,
 *     kickoff_self_ft +11%, touches_per_min +10%, dist_per_touch -9%
 *   unmoved (both): hit power, kickoff touch power, speed, distance per
 *     minute, top speed — the car is his either way.
 * So an uneven match keeps its W/L, goals and the unmoved metrics, and leaves
 * every DEF marked sizeBound absent (missing, not zero), exactly the way a
 * mutator leaves its bound metrics absent. It is a separate list from the
 * mutators on purpose: a leaver is no lobby setting — the shot map, the weekly
 * "measurable" count and every "mutator" word stay as they were.
 *
 * Read off the final roster, the only record older digests have. From adapter
 * 1.6.0 the recorder also counts the live seconds each way (digest.roster);
 * then a match counts as uneven only when that held for UNEVEN_MIN_SHARE of
 * the live seconds, so a leaver in the last seconds no longer costs the whole
 * match. That share is a choice (a minute of a five-minute match), not a
 * calibration — revisit it once digests with roster seconds exist. */
const UNEVEN_MIN_SHARE = 0.2;
const CONDITION_WORDS = {
  shorthanded: { da: 'i undertal', en: 'short-handed' },
  man_up:      { da: 'i overtal',  en: 'man advantage' }
};
const CONDITION_NOTES = {
  shorthanded: { da: 'kickoffs, touches, boost og afleveringer ikke målt', en: 'kickoffs, touches, boost and passes not measured' },
  man_up:      { da: 'kickoffs, touches, boost og afleveringer ikke målt', en: 'kickoffs, touches, boost and passes not measured' }
};
function conditionsOf(digest, me){
  if (!digest || !me || (me.team !== 0 && me.team !== 1)) return [];
  const r = digest.roster;
  if (r && r.sec > 0 && typeof r.shortSec === 'number' && typeof r.upSec === 'number'){
    if (r.shortSec / r.sec >= UNEVEN_MIN_SHARE) return ['shorthanded'];
    if (r.upSec / r.sec >= UNEVEN_MIN_SHARE) return ['man_up'];
    return [];
  }
  const n = [0, 0];
  for (const p of digest.players || []) if (p.team === 0 || p.team === 1) n[p.team]++;
  const mine = n[me.team], theirs = n[1 - me.team];
  if (!mine || !theirs || mine === theirs) return [];
  return [mine < theirs ? 'shorthanded' : 'man_up'];
}
function conditionBlocks(id, conditions){
  return Array.isArray(conditions) && conditions.length > 0 && !!(DEFS[id] && DEFS[id].sizeBound);
}
function conditionLabel(conditions, en){
  if (!Array.isArray(conditions) || !conditions.length) return '';
  return conditions.map(c => (CONDITION_WORDS[c] || { da: c, en: c })[en ? 'en' : 'da']).join(' + ');
}
function conditionNote(conditions, en){
  if (!Array.isArray(conditions) || !conditions.length) return '';
  const k = en ? 'en' : 'da';
  return conditions.map(c => conditionLabel([c], en) + ' — ' + ((CONDITION_NOTES[c] || {})[k] || (en ? 'not measured' : 'ikke målt'))).join(' · ');
}
/* The card's one note for everything the engine left unmeasured: mutators
 * first, then an uneven roster. null when there is nothing to say. */
function matchNote(mutators, conditions, en){
  const s = [mutatorNote(mutators, en), conditionNote(conditions, en)].filter(Boolean).join(' · ');
  return s || null;
}

/* A digest is a coachable match when the tracked player was in it, both
 * teams existed and at least one kickoff was observed. This drops solo
 * freeplay AND the post-game artifacts (same guid, zero kickoffs) that the
 * pre-1.1.0 recorder wrote after every match. A genuine forfeit — opponents
 * gave up, MatchDestroyed without MatchEnded — HAS kickoffs and both teams,
 * so it passes and its de-facto result is read from the final score.
 */
function validity(digest, trackedPid){
  const me = (digest.players || []).find(p => p.pid === trackedPid);
  if (!me) return { ok: false, reason: 'tracked player not in match' };
  const n = [0, 0];
  for (const p of digest.players) if (p.team === 0 || p.team === 1) n[p.team]++;
  if (!n[0] || !n[1]){
    // The roster is the FINAL snapshot — an opponent who leaves before the
    // last UpdateState (fx efter at have tabt 6-7) vacates it. The match
    // HISTORY still proves two-sided play: a guid only exists for online/LAN
    // matches, and goals/kickoff first-touches carry team numbers. Freeplay
    // has none of these (no guid, all touches one team), so it still drops.
    const twoSided = !!digest.guid
      || new Set((digest.goals || []).map(g => g.team)).size > 1
      || new Set((digest.kickoffs || []).map(k => k.team)).size > 1;
    if (!twoSided) return { ok: false, reason: 'one-sided roster (freeplay/solo)' };
  }
  if (!(digest.kickoffs || []).length) return { ok: false, reason: 'no kickoffs observed (post-game artifact)' };
  return { ok: true, me };
}

function resultOf(digest, myTeam){
  const s = digest.teams && digest.teams.length === 2 ? [digest.teams[0].score, digest.teams[1].score] : null;
  if (digest.winnerTeamNum === 0 || digest.winnerTeamNum === 1)
    return digest.winnerTeamNum === myTeam ? 'W' : 'L';
  if (digest.abandoned && s && s[0] !== s[1])        // forfeit: the lead stands as the de-facto result
    return (s[0] > s[1] ? 0 : 1) === myTeam ? 'W' : 'L';
  return null;
}

/* Metric registry. direction: +1 = higher is better, -1 = lower is better.
 * fmt: how the value reads in a sentence. Names stay honest — plusY/minusY
 * is "touches on the opponent half", never "rotation" (DESIGN §4).
 */
const DEFS = {
  // sizeBound (22/9, audit engine-03): left absent in a short-handed or man-up
  // match — see conditionsOf for the measured shifts behind each flag.
  kickoff_team_ft:   { label: 'holdets førstetouch på kickoffs', direction: 1,  fmt: 'pct',  minSamples: 3, sizeBound: true },
  kickoff_self_ft:   { label: 'dine førstetouch på kickoffs',    direction: 1,  fmt: 'pct',  minSamples: 3, sizeBound: true },
  // boostBound (6/9, the same evening the guard landed): the speed of the
  // ball off a touch scales with the speed of the car INTO it, and with boost
  // pinned at 100 the car is always at full speed. Measured in 2v2 that
  // evening: hit_power_max 265 / hit_power_avg 130 / kickoff_self_speed 159 in
  // the unlimited-boost match against 124-134 / 58-72 / 97-106 in the three
  // normal ones. The session report crowned both "strongest" (+28%, +21%) and
  // read a +57% "touch power drift" that was the mutator sitting in the second
  // half of the evening, not tilt; the debrief praised a kickoff touch of 159
  // against a normal of 94. None of it was the player's power. First touches,
  // touches, demos and passes still count: the mutator does not change WHOSE
  // touch it was, only how hard it went.
  // ballBound (17/9): under "Ball Max Speed" the ball's speed off a touch is
  // the mutator's ceiling (540 against 216), so these three are the lobby's
  // numbers, not the player's — while boost and movement stay the car's.
  kickoff_self_speed:{ label: 'kickoff-touchkraft',              direction: 1,  fmt: 'int',  minSamples: 2, boostBound: true, ballBound: true },
  hit_power_avg:     { label: 'touchkraft (snit)',               direction: 1,  fmt: 'int',  minSamples: 8, boostBound: true, ballBound: true },
  hit_power_max:     { label: 'hårdeste touch',                  direction: 1,  fmt: 'int',  minSamples: 8, boostBound: true, ballBound: true },
  off_touch_share:   { label: 'touches på modstanderhalvdelen',  direction: 1,  fmt: 'pct',  minSamples: 8, sizeBound: true },
  // minSamples is in SECONDS of measured play from adapterVersion 1.2.0 — the
  // old definition counted frames, where 300 meant three seconds. Same number,
  // very different gate; 120 s is half a short match, matching the M4b metrics.
  // boostBound (6/9): meaningless under the unlimited-boost mutator — left
  // absent for such a match (see mutatorsOf), never folded, ranked or aimed at
  boost_low_share:   { label: 'tid under ' + BOOST_LOW_AT + ' boost', direction: -1, fmt: 'pct', minSamples: 120, boostBound: true, sizeBound: true },
  boost_avg:         { label: 'boost-niveau (snit)',             direction: 1,  fmt: 'int',  minSamples: 120, boostBound: true, sizeBound: true },
  touches_per_min:   { label: 'touches pr. minut',               direction: 1,  fmt: 'dec1', minSamples: 1, sizeBound: true },
  // noPct: a signed count centred near zero — percentage change against a
  // baseline like 0.28 explodes ("-615%") and would hijack every ranking.
  // Compared in absolute terms instead; never ranked by percentage.
  demo_diff:         { label: 'demo-differens',                  direction: 1,  fmt: 'sign', minSamples: 0, noPct: true, sizeBound: true },

  /* --- movement (M4b) -------------------------------------------------
   * Every one of these is measured, stored and shown from the first match.
   * `coachable: false` keeps a metric out of the praise line, the problem
   * line, the day's focus and the weekly ranking, while still letting it
   * build a baseline and appear on the tape.
   *
   * That is not timidity, it is the spec's own instruction. dist_per_touch's
   * direction is called a working hypothesis there — "verificér fortegnet mod
   * data før den får lov at fyre et råd" — and the same debt is owed to the
   * rest: these are proxies for behaviour, not the behaviour. A metric with a
   * real in-game threshold behind it (supersonic) is no more proven as COACHING
   * than one without. Flip the flag one metric at a time as the archive
   * settles its sign — Spearman against match result per playlist, pooled via
   * Fisher (rl-director/m4b-fortegn-analyse.js), 95%-CI clear of zero.
   *
   * dist_per_touch woke first (9/8-2026): pooled r −0.21 over 124 matches,
   * same sign in every playlist — the spec's own hypothesis, in the predicted
   * direction. supersonic_share must NOT wake as +1: it trends NEGATIVE in
   * 2v2 (−0.29/61) — likely chase-time, not speed quality.
   *
   * minSamples is in SECONDS of measured play for the time-weighted ones —
   * 120 s means half a short match, which is what it takes before a share is
   * anything but noise.
   * --- */
  // Every movement metric is boostBound (6/9): with boost pinned at 100 the
  // car is driven in a different physics regime — speed, air time, distance
  // and even the within-match ratios describe that regime, not the player.
  speed_avg:         { label: 'gennemsnitsfart',                 direction: 1,  fmt: 'dec1', minSamples: 120, unit: 'speed', coachable: false, boostBound: true },
  speed_max:         { label: 'højeste fart',                    direction: 1,  fmt: 'dec1', minSamples: 120, unit: 'speed', coachable: false, boostBound: true },
  supersonic_share:  { label: 'tid i supersonic',                direction: 1,  fmt: 'pct',  minSamples: 120, coachable: false, boostBound: true, sizeBound: true },
  // No direction at all: being off the ground is neither good nor bad in
  // itself, and the feed cannot tell an aerial from a bump or a bad landing.
  // direction 0 keeps it out of the RANKING, but coachable is a separate gate
  // and both are needed: rules fire on their own thresholds, not on deltaPct.
  airborne_share:    { label: 'tid uden hjul på jorden',         direction: 0,  fmt: 'pct',  minSamples: 120, coachable: false, boostBound: true, sizeBound: true },
  // The owner's declared learning goal (22/9, audit product-03): touches with
  // the ball in the air, from hitEvents' height (since 26/8). Measured, never
  // judged — direction 0, not coachable: in his archive it does not predict
  // wins, it is a learning curve. Absent when the digest carries no height.
  air_touch_rate:    { label: 'berøringer med bolden i luften pr. 5 min', direction: 0, fmt: 'dec1', minSamples: 10, coachable: false, boostBound: true, sizeBound: true },
  slow_share:        { label: 'tid ved lav fart',                direction: -1, fmt: 'pct',  minSamples: 120, coachable: false, boostBound: true },
  distance_per_min:  { label: 'kørt distance pr. minut',         direction: 1,  fmt: 'int',  minSamples: 120, unit: 'dist', coachable: false, boostBound: true },
  // The spec lists distance in total; per minute is the version that survives
  // matches of different length, which the spec itself asks for. The total is
  // kept in evidence so the tape can still show it.
  dist_per_touch:    { label: 'kørt distance pr. touch',         direction: -1, fmt: 'int',  minSamples: 120, unit: 'dist', boostBound: true, sizeBound: true },
  speed_drift:       { label: 'fart-drift, sidste mod første tredjedel', direction: 1, fmt: 'dec2', minSamples: 30, coachable: false, boostBound: true },
  // No direction: after conceding, both a collapse and a frantic spike are
  // deviations, and nothing measured here says which one this is.
  post_concede_speed:{ label: 'fart efter indkasseret mål',      direction: 0,  fmt: 'dec2', minSamples: 2, coachable: false, boostBound: true, sizeBound: true },
  pass_count:        { label: 'afleveringer til makker',         direction: 1,  fmt: 'int',  minSamples: 0, noPct: true, coachable: false, sizeBound: true },
  // The team's share of all ball touches (22/9, audit product-07): the
  // strongest win correlate in the archive (pooled Spearman r 0.31: 1v1 0.25,
  // 2v2 0.37, 3v3 0.29), and it DESCRIBES the match, it does not predict it —
  // touch share over the first two minutes of a level match says nothing
  // about the result (rho 0.05). So: context on the tape, no direction, never
  // praise, problem or focus, and never phrased as being about team-mates.
  team_touch_share:  { label: 'holdets andel af berøringerne',   direction: 0,  fmt: 'pct',  minSamples: 20, coachable: false, sizeBound: true }
};

/* English metric names — the same words the English persona dictionary teaches
 * the model, so engine surfaces and LLM prose never disagree on a name. */
const LABELS_EN = {
  kickoff_team_ft:   'team first touch on kickoffs',
  kickoff_self_ft:   'your first touches on kickoffs',
  kickoff_self_speed:'kickoff touch power',
  hit_power_avg:     'touch power (average)',
  hit_power_max:     'hardest touch',
  off_touch_share:   'touches on the opponent half',
  boost_low_share:   'time below ' + BOOST_LOW_AT + ' boost',
  boost_avg:         'boost level (average)',
  touches_per_min:   'touches per minute',
  demo_diff:         'demo differential',
  speed_avg:         'average speed',
  speed_max:         'top speed',
  supersonic_share:  'time at supersonic',
  airborne_share:    'time with wheels off the ground',
  air_touch_rate:    'touches with the ball in the air per 5 min',
  team_touch_share:  "your team's share of the touches",
  slow_share:        'time at low speed',
  distance_per_min:  'distance driven per minute',
  dist_per_touch:    'distance driven per touch',
  speed_drift:       'speed drift, last third vs first',
  post_concede_speed:'speed after conceding',
  pass_count:        'passes to a teammate'
};

/* Language is engine-wide DEF state, set once at director init (same pattern
 * as configureUnits): every consumer reads DEFS[id].label directly, so the
 * switch swaps the labels in place rather than teaching each caller a new
 * lookup. The Danish original survives in label_da, so the swap is reversible
 * within a process and idempotent across calls. */
let langResolved = 'da';
function configureLanguage(choice){
  langResolved = choice === 'en' ? 'en' : 'da';
  for (const id of Object.keys(DEFS)){
    const d = DEFS[id];
    if (!d.label_da) d.label_da = d.label;
    d.label = (langResolved === 'en' && LABELS_EN[id]) ? LABELS_EN[id] : d.label_da;
  }
  return langResolved;
}
function currentLanguage(){ return langResolved; }

/* May this metric be ranked, praised, blamed or made the day's focus?
 * noPct metrics are counts centred near zero and were never rankable; the M4b
 * movement metrics are measured but not yet trusted to judge. */
function coachable(id){
  const d = DEFS[id];
  return !!d && d.coachable !== false;
}
function ranked(id){
  return coachable(id) && !DEFS[id].noPct;
}

/* digest -> { id: {value, samples, evidence} } for the tracked player.
 * A metric is simply absent when the match holds too little data for it.
 */
const AIR_TOUCH_Z = 300;   // uu: well above a grounded touch (ball radius ~93) — audit product-03
function computeMetrics(digest, me){
  const out = {};
  // A mutator read off the telemetry (6/9) leaves every boostBound metric
  // absent for this match: missing, not zero, and never a number a baseline
  // could fold. Every caller — the debrief, the live focus meter, the seeded
  // standard — goes through here, so there is exactly one gate.
  const mutators = mutatorsOf(digest, me);
  const conditions = conditionsOf(digest, me);
  const add = (id, value, samples, evidence) => {
    if (blockedBy(id, mutators) || conditionBlocks(id, conditions)) return;
    if (samples >= DEFS[id].minSamples && Number.isFinite(value))
      out[id] = { value, samples, evidence: evidence || {} };
  };

  const kicks = digest.kickoffs || [];
  if (kicks.length){
    const teamWon = kicks.filter(k => k.team === me.team).length;
    const selfWon = kicks.filter(k => k.firstTouch === me.name);
    add('kickoff_team_ft', teamWon / kicks.length, kicks.length, { won: teamWon, total: kicks.length });
    add('kickoff_self_ft', selfWon.length / kicks.length, kicks.length, { won: selfWon.length, total: kicks.length });
    const speeds = selfWon.map(k => k.speed).filter(s => typeof s === 'number');
    if (speeds.length)
      add('kickoff_self_speed', speeds.reduce((a, b) => a + b, 0) / speeds.length, speeds.length, { n: speeds.length });
  }

  // The movement record backs both the M4b metrics and, from 1.2.0, boost.
  // head/live: the seconds before the first kickoff taken out (engine-01).
  const mvRec = (digest.movement || {})[me.name];
  const head = headOf(digest, me);
  const live = liveOf(mvRec, head);
  const longHead = !!(head && head.sec >= HEAD_LONG);
  // A head that never moved (parked for the countdown) sits wholly in the
  // slow band and never in supersonic, so those two histogram readings can be
  // corrected by its seconds. Judged per second against half the slow line.
  const slowLine = slowThreshold();
  const headParked = !!head && Number.isFinite(slowLine) && head.maxSpeed < slowLine / 2;

  const h = (digest.hits || {})[me.name];
  if (h && h.count){
    add('hit_power_avg', h.sumSpeed / h.count, h.count, { hits: h.count });
    add('hit_power_max', h.maxSpeed, h.count, {});
    const oriented = (h.plusY || 0) + (h.minusY || 0);
    if (oriented){
      const offHits = attackSign(digest, me.team) > 0 ? h.plusY : h.minusY;
      add('off_touch_share', offHits / oriented, oriented, { off: offHits, total: oriented });
    }
  }

  /* Boost, measured the same way movement is (adapterVersion 1.2.0+).
   *
   * The old accumulator counted SAMPLES with `Boost` present, and both of its
   * assumptions turned out to be wrong when the feed was probed on 2026-07-27:
   *   - it counted goal-replay frames, where the boost is frozen at whatever it
   *     was when the goal went in, and where the feed hands out opponents' rows
   *   - the feed OMITS falsy values, so `typeof p.Boost !== 'number'` skipped
   *     exactly the frames at zero boost — the metric threw away the very state
   *     it exists to measure
   * Measured over 53 archived matches: median boost_low_share 19.0% against a
   * corrected 31.7%, and the error is NOT constant (1.31x to 1.98x across
   * matches, worst in the matches where the player was most boost-starved), so
   * it does not cancel in a comparison against his own normal.
   *
   * Digests older than 1.2.0 carry only the old numbers, and they are LEFT
   * ABSENT rather than converted: the correction can be estimated but not
   * measured, and a baseline of estimates is what this change exists to end.
   * That is also why director.js resets these two baselines once. */
  const bh = live && Array.isArray(mvRec.bhist) && mvRec.bhistW > 0 ? mvRec : null;
  if (bh){
    let low = 0;
    for (let i = 0; i < bh.bhist.length; i++){
      const lo = i * bh.bhistW, hi = lo + bh.bhistW;
      if (hi <= BOOST_LOW_AT) low += bh.bhist[i];
      else if (lo < BOOST_LOW_AT) low += bh.bhist[i] * ((BOOST_LOW_AT - lo) / bh.bhistW);
    }
    // The head's seconds sit above the low line when every head second's mean
    // boost clears it by a full bin (a parked car holds its boost): then only
    // the denominator changes. Otherwise a long head cannot be separated from
    // the histogram, and the share is left absent rather than estimated.
    const headAbove = !head || head.minBoost >= BOOST_LOW_AT + bh.bhistW;
    if (headAbove || !longHead) add('boost_low_share', Math.min(1, low / live.sec), live.sec, { under: BOOST_LOW_AT });
    add('boost_avg', live.boostInt / live.sec, live.sec, {});
  }

  // Wall-clock minutes of the match itself: from the recorder's first kickoff
  // (liveAt, adapter 1.6.0) or with the head's seconds taken off (engine-01).
  const t0 = Date.parse(digest.liveAt) || Date.parse(digest.startedAt);
  const mins = (Date.parse(digest.endedAt) - t0) / 60000 - (digest.liveAt || !head ? 0 : head.sec / 60);
  if (mins >= 3 && typeof me.touches === 'number')
    add('touches_per_min', me.touches / mins, 1, { touches: me.touches, mins: Math.round(mins * 10) / 10 });

  /* Touches with the ball in the air (22/9, product-03): the ball above
   * AIR_TOUCH_Z uu at the touch, off the side and back walls, below the
   * ceiling. A popped ball touched on a small jump also counts — the label says
   * "the ball in the air", never "an aerial". Per 5 minutes, because a single
   * match's count is Poisson-noisy; the weekly shows it averaged. */
  if (mins >= 3){
    const own = (digest.hitEvents || []).filter(h => h && h.name === me.name
      && Number.isFinite(h.z) && Number.isFinite(h.x) && Number.isFinite(h.y));
    if (own.length){
      const air = own.filter(h => h.z > AIR_TOUCH_Z && h.z < 1900 && Math.abs(h.x) < 3700 && Math.abs(h.y) < 4800).length;
      add('air_touch_rate', air / (mins / 5), own.length, { air, touches: own.length, mins: Math.round(mins * 10) / 10 });
    }
  }

  const demos = digest.demos || [];
  const inflicted = demos.filter(d => d.attacker === me.name).length;
  const received = demos.filter(d => d.victim === me.name).length;
  add('demo_diff', inflicted - received, demos.length ? demos.length : 0, { inflicted, received });
  // zero demos is a measurement — unless the match leaves demo_diff unmeasured
  if (!demos.length && !blockedBy('demo_diff', mutators) && !conditionBlocks('demo_diff', conditions))
    out.demo_diff = { value: 0, samples: 0, evidence: { inflicted: 0, received: 0 } };

  /* --- movement (M4b) ---------------------------------------------------
   * Absent for every match recorded before adapterVersion 1.2.0, and absent
   * for a player the feed carries no movement fields for (opponents). Missing,
   * not zero — a match that could not be measured must not drag a baseline
   * down as if the player had stood still.
   */
  const mv = mvRec;
  if (live){
    const sec = live.sec;
    add('speed_avg', live.spdInt / sec, sec, { sekunder: Math.round(sec) });
    add('speed_max', mv.spdMax, sec, {});
    if (!longHead || headParked) add('supersonic_share', Math.min(1, mv.ssSec / sec), sec, {});
    add('airborne_share', live.airSec / sec, sec, {});

    // Distance is speed x time, so it only becomes a real length once the unit
    // is known. Until then these stay absent rather than printing a number that
    // means nothing.
    const dist = toDist(live.spdInt);
    if (Number.isFinite(dist)){
      add('distance_per_min', dist / (sec / 60), sec, { total: Math.round(dist), sekunder: Math.round(sec) });
      if (typeof me.touches === 'number' && me.touches > 0)
        add('dist_per_touch', dist / me.touches, sec, { total: Math.round(dist), touches: me.touches });
    }

    /* Time below a low-speed line, read back out of the stored histogram so the
     * line itself stays a decision this file makes — and can revise — instead
     * of one frozen into the archive at capture time. */
    const slowAt = slowThreshold();
    if (Number.isFinite(slowAt) && Array.isArray(mv.hist) && mv.binWidth > 0){
      const last = mv.hist.length - 1;
      const ceiling = last * mv.binWidth;          // everything at or above this is in the overflow bin
      /* The histogram spans 0..ceiling with one unbounded bin on top, which
       * covers km/h and mph outright but not uu/s, where every sample lands in
       * the overflow. Refuse rather than answer: a threshold outside the range,
       * or a fifth of the match sitting in the unbounded bin, means the
       * histogram cannot see where the line falls — and a slow_share of 0% or
       * 100% arrived at that way would be the "SOFT TOUCH from day one" bug
       * again, with a number that looks measured and is not. */
      const overflow = mv.hist[last] || 0;
      if (slowAt < ceiling && overflow <= sec * 0.05 && (!longHead || headParked)){
        let below = 0;
        for (let i = 0; i < last; i++){          // the overflow bin is never "below" anything
          const lo = i * mv.binWidth, hi = lo + mv.binWidth;
          if (hi <= slowAt) below += mv.hist[i];
          else if (lo < slowAt) below += mv.hist[i] * ((slowAt - lo) / mv.binWidth);   // part-bin
        }
        // a parked head's seconds are all below the line (engine-01)
        if (head && headParked) below = Math.max(0, below - head.sec);
        add('slow_share', Math.min(1, below / sec), sec, { under: slowAt });
      }
    }
  }

  /* Inside the match, not just its total. The per-second curve is what makes
   * "when" answerable at all — a sum can say what happened, never when.
   * Both readings below are RATIOS against the player's own match average, so
   * they carry no unit and need no baseline to be readable. */
  const tl = (digest.timeline || {})[me.name];
  const h0 = tl && Array.isArray(tl.t) ? headLen(tl.t) : 0;   // the head is not the match (engine-01)
  if (tl && Array.isArray(tl.spd) && tl.spd.length - h0 >= 9){
    const spd = tl.spd.slice(h0), n = spd.length;
    const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
    const third = Math.floor(n / 3);
    const first = mean(spd.slice(0, third)), last = mean(spd.slice(n - third));
    if (first > 0) add('speed_drift', last / first, n, { foerste: Math.round(first), sidste: Math.round(last) });

    // The 15 seconds after the opponent scores, against this same match's own
    // pace. Named for what is measured — speed after conceding — and not for
    // what it might mean. The curve already excludes the replay and the
    // countdown, so these are the first 15 seconds of play back on the clock.
    // curveIndexAt indexes the WHOLE curve (it skips the head itself).
    const matchMean = mean(spd);
    if (matchMean > 0){
      const after = [];
      let goals = 0;
      for (const g of digest.goals || []){
        if (g.team === me.team || typeof g.clock !== 'number') continue;
        const i = curveIndexAt(tl.t, g);
        if (i < 0) continue;
        const slice = tl.spd.slice(i + 1, i + 16);
        if (slice.length >= 5){ after.push(...slice); goals++; }
      }
      if (goals >= 2)
        add('post_concede_speed', mean(after) / matchMean, goals,
            { maal: goals, sekunder: after.length });
    }
  }

  // The team's share of the touches (product-07), from the per-hit record. A
  // truncated record (hitEventsDropped) would count only the first part of
  // the match, so it is left absent.
  const hev = Array.isArray(digest.hitEvents) && !digest.hitEventsDropped ? digest.hitEvents : null;
  if (hev && (me.team === 0 || me.team === 1)){
    let ours = 0, total = 0;
    for (const x of hev){
      if (!x || (x.team !== 0 && x.team !== 1)) continue;
      total++; if (x.team === me.team) ours++;
    }
    if (total) add('team_touch_share', ours / total, total, { ours, total });
  }

  // Zero passes is a measurement, not a missing one. Keying on the presence of
  // the `passes` OBJECT (which only digests from adapterVersion 1.2.0 carry)
  // separates "no passes this match" from "this match predates pass counting" —
  // reading a missing player entry as absent would quietly drop every quiet
  // match from the baseline and leave it describing only the busy ones.
  if (digest.passes && playlistOf(digest) !== '1v1'){
    const passes = digest.passes[me.name] || 0;
    add('pass_count', passes, 1, { afleveringer: passes });
  }

  return out;
}

/* Where on the per-second curve a goal happened.
 *
 * The match clock is NOT monotonic. Regulation counts DOWN from 300 to 0, then
 * overtime RESTARTS at 0 and counts UP — verified against the archive, where
 * every overtime match's kickoffs end at clock 0 and the golden goal then sits
 * at 33, 37, 24, 5. Every one of those values also exists in the regulation
 * half, so a plain "first bucket at or below this clock" search finds the
 * REGULATION one and reads fifteen seconds of ordinary mid-match play as the
 * reaction to a goal that ended the match. Measured on
 * 2026-07-27T17-16-16: an overtime goal resolved to curve index 267 of 335,
 * and the bogus sample was also what lifted the metric over its two-goal gate.
 *
 * So find the turn first, then search the half the goal actually belongs to,
 * in that half's own direction. Roughly one match in twelve goes to overtime.
 *
 * The curve also often starts BEFORE the kickoff: the feed attaches during the
 * previous match's ending, so the first buckets carry that match's clock (say
 * 115, then 300) — 273 of the archive's 1007 curves on 6/9, 50 of 150 in
 * overtime matches. A plain "first rise" fired on that head (115 -> 300), so
 * regulation goals resolved into the stale head and overtime goals onto the
 * kickoff bucket. Everything before the curve's highest t is that head; the
 * turn must come after it AND rise from t <= OT_TURN_MAX_PREV (overtime
 * counts up from 0, so 115 -> 300 is never overtime). Same rule as
 * pitch.liveFrom/otTurn over hitEvents.
 */
const OT_TURN_MAX_PREV = 10;
function curveIndexAt(t, g){
  if (!Array.isArray(t) || !t.length) return -1;
  let peak = 0;
  for (let i = 1; i < t.length; i++) if (t[i] > t[peak]) peak = i;
  let turn = -1;
  for (let i = peak + 1; i < t.length; i++)
    if (typeof t[i - 1] === 'number' && t[i] > t[i - 1] && t[i - 1] <= OT_TURN_MAX_PREV){ turn = i; break; }
  if (g && g.ot && turn >= 0){
    for (let i = turn; i < t.length; i++) if (t[i] >= g.clock) return i;
    return t.length - 1;                    // golden goal: the curve ends on it
  }
  const end = turn >= 0 ? turn : t.length;
  for (let i = peak; i < end; i++) if (t[i] <= g.clock) return i;
  return -1;
}

/* Compare against the stored per-playlist baseline, then fold the match in.
 * Returns MetricSnapshots; mutates `plProfile.metrics` (EWMA + n).
 * Baseline shown in a snapshot is always the PRE-match value — the coach
 * compares tonight's match with who you were before it.
 */
function snapshotAndFold(matchMetrics, plProfile, fold){
  const snaps = {};
  for (const id of Object.keys(matchMetrics)){
    const m = matchMetrics[id];
    const base = plProfile.metrics[id] || null;
    const gated = !base || base.n < MIN_BASELINE;
    const delta = base ? m.value - base.mean : null;
    snaps[id] = {
      id, value: m.value, samples: m.samples, evidence: m.evidence,
      baseline: base ? { mean: base.mean, n: base.n } : null,
      delta,
      deltaPct: base && ranked(id) && Math.abs(base.mean) > 1e-9 ? delta / Math.abs(base.mean) : null,
      gated
    };
    if (base){ base.mean += EWMA_ALPHA * (m.value - base.mean); base.n++; }
    else plProfile.metrics[id] = { mean: m.value, n: 1 };
  }
  plProfile.n = (plProfile.n || 0) + 1;
  /* Provenance of the bucket (17/8): how much of its EWMA weight rests on
   * matches whose kind the game itself stamped, and how many of each kind went
   * in. Same alpha as the metrics, so idWeight IS the share of the normal that
   * comes from measured-id matches (approximate for a metric that skips some
   * matches, exact for the ones present every match). Old buckets start at 0:
   * everything before adapter 1.4.0 is id-less by construction. */
  const known = !!(fold && fold.idKnown);
  plProfile.idWeight = (plProfile.idWeight || 0) + EWMA_ALPHA * ((known ? 1 : 0) - (plProfile.idWeight || 0));
  const kind = (fold && fold.kind) || 'unknown';
  if (!plProfile.kinds || typeof plProfile.kinds !== 'object') plProfile.kinds = {};
  plProfile.kinds[kind] = (plProfile.kinds[kind] | 0) + 1;
  return snaps;
}

/* value -> sentence fragment, per metric formatting */
function fmt(id, v){
  switch (DEFS[id].fmt){
    case 'pct':  return Math.round(v * 100) + '%';
    case 'int':  return String(Math.round(v));
    case 'dec1': return String(Math.round(v * 10) / 10);
    case 'dec2': return String(Math.round(v * 100) / 100);
    case 'sign': return (v > 0 ? '+' : '') + Math.round(v);
    default:     return String(v);
  }
}

module.exports = { MIN_BASELINE, EWMA_ALPHA, BOOST_LOW_AT, DEFS, playlistOf, validity, resultOf,
  attackSign, computeMetrics, snapshotAndFold, fmt, ranked, coachable, curveIndexAt, OT_TURN_MAX_PREV,
  UNITS, configureUnits, detectUnit, currentUnit, unitFor, labelWithUnit, slowThreshold,
  configureLanguage, currentLanguage,
  PLAYLIST_NAMES, PRIVATE_PLAYLIST_IDS, playlistIdOf, playlistNameOf, privacyOf, isPrivate, privateLabel,
  KIND_IDS, KIND_ORDER, ID_COVERAGE_OK, matchKindOf, bucketOf, kindLabel,
  // mutators (6/9-2026)
  UNLIMITED_BOOST_AVG, UNLIMITED_BOOST_TOP_AT, UNLIMITED_BOOST_TOP_SHARE, UNLIMITED_BOOST_MIN_SEC,
  BALL_CAP_PER_CAR, BALL_SPEED_MARGIN, BALL_SPEED_MIN_EVENTS, BALL_SPEED_MIN_PLAYERS, MUTATOR_BINDS,
  RECHARGE_STEP_MAX, RECHARGE_MIN_RUN, RECHARGE_MIN_RISE,
  boostProfile, rechargeProfile, ballCap, ballSpeedProfile, mutatorsOf, blockedBy, blockedIds, hasMutator,
  mutatorLabel, mutatorNote, mutatorCounts, mutatorChips, mutatorSummary,
  // the pre-kickoff head (engine-01) and uneven teams (engine-03), 22/9-2026
  HEAD_JUMP_MIN, HEAD_LONG, headLen, headOf, SIZE_BY_ID,
  UNEVEN_MIN_SHARE, conditionsOf, conditionBlocks, conditionLabel, conditionNote, matchNote };
