/* RL Director — M3 grounding validator.
 *
 * The trust boundary. rl-director/DESIGN.md §4 makes one promise the whole
 * product rests on: "hvert tal i outputtet skal findes ordret i inputtet".
 * This file is what actually enforces it. If it is wrong, the product lies —
 * so it is deliberately strict and deliberately separate from the code that
 * talks to the network, and it has no dependencies.
 *
 * Strategy: build the set of numbers the engine actually measured, extract
 * every number the model wrote, and reject the whole answer if a single one
 * is unaccounted for. There is no partial pass — a debrief with one invented
 * number is not "mostly true", it is untrustworthy.
 *
 * False rejections are cheap (one retry, then the template ships). A false
 * ACCEPT is the failure that costs the user's trust, so every judgement call
 * below leans towards rejecting.
 *
 * Since 19/8 the same file also holds the second promise the tags depend on:
 * a line is ABOUT the metric its id names. The problem is bound to the
 * engine's own choice (template.problemMetricId), and both lines must quote
 * numbers from the row they claim — see validateAnswer.
 */
'use strict';

/* Canonical string form of a number, so "31%", "+2", "5,2" and 5.2 all
 * compare cleanly. Returns null for anything that isn't a finite number. */
function canon(x){
  if (typeof x === 'number') return Number.isFinite(x) ? String(x) : null;
  if (typeof x !== 'string') return null;
  const s = x.trim().replace(/%$/, '').replace(',', '.').replace(/^\+/, '').replace(/^\u2212/, '-');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? String(n) : null;
}

/* Every number the model is allowed to write, gathered from the payload it
 * was given. Anything not in here is, by definition, invented.
 *
 * Both the raw value and its formatted form go in: the engine says "31%"
 * (rounded) while the underlying value is 0.3142, and the model is expected
 * to quote the formatted one.
 */
function allowedNumbers(payload){
  const set = sharedNumbers(payload);
  for (const own of metricNumberSets(payload).values()) for (const c of own) set.add(c);
  return set;
}

/* The numbers that say nothing about WHICH metric a line is about: the
 * constants, the score, the player's own line, the continuity streak — and
 * every baselineN, because "normalen hviler på 7 kampe" must be sayable about
 * any row, and most rows share the same count anyway. */
function sharedNumbers(payload){
  const set = new Set();
  const add = v => { const c = canon(v); if (c !== null) set.add(c); };

  // Structural constants the model is told about in the persona block:
  // the boost threshold appears inside a metric's own name, and the
  // minimum-baseline figure is used in honest "still learning" sentences.
  add(payload.constants && payload.constants.boostLowAt);
  add(payload.constants && payload.constants.minBaseline);

  const m = payload.match || {};
  add(m.playlistSize);
  if (typeof m.myScore === 'string') for (const part of m.myScore.split('-')) add(part);

  for (const k of Object.keys(payload.me || {})) add(payload.me[k]);

  for (const met of payload.metrics || []) add(met.baselineN);

  // Continuity numbers are grounded too — a streak the model may cite has to
  // come from the payload, never from counting the history array itself.
  for (const k of Object.keys(payload.continuity || {})) add(payload.continuity[k]);

  return set;
}

/* Which numbers belong to which metric row: its value (raw and formatted), its
 * baseline (both forms) and its evidence counts. This is the set a line ABOUT
 * that metric can quote — and, read the other way, the receipt that a line
 * quoting one of them is about that row. */
function metricNumberSets(payload){
  const own = new Map();
  for (const met of payload.metrics || []){
    const set = new Set();
    const add = v => { const c = canon(v); if (c !== null) set.add(c); };
    add(met.valueText); add(met.value);
    add(met.baselineText); add(met.baseline);
    for (const k of Object.keys(met.evidence || {})) add(met.evidence[k]);
    own.set(met.id, set);
  }
  return own;
}

/* What a line actually cites: the numbers in it that can ONLY have come from a
 * metric row (shared numbers are skipped — a "3" that is also the save count
 * proves nothing about which row the line is about), and the rows they belong
 * to. A number that is in no row at all is not this function's business; the
 * plain grounding check rejects it as invented. */
function citation(text, own, shared){
  const nums = [], rows = new Set();
  for (const n of extractNumbers(text)){
    if (shared.has(n.canon)) continue;
    let hit = false;
    for (const [id, set] of own) if (set.has(n.canon)){ rows.add(id); hit = true; }
    if (hit) nums.push(n);
  }
  return { nums, rows };
}
function describeCitation(c){
  return 'tal fra "' + [...c.rows].join('"/"') + '" (' + c.nums.map(n => n.raw).join(', ') + ')';
}

/* Same promise, different payload shape.
 *
 * allowedNumbers() enumerates the debrief payload field by field, which is
 * right for a shape that is fixed and small. The weekly payload is neither: it
 * carries per-playlist rows, trend rows, proof rows and totals, and an
 * enumeration would silently fall behind the day a field is added — the worst
 * kind of failure here, because a MISSING allowed number rejects a true
 * sentence and the report quietly loses its narrative.
 *
 * So walk the whole object instead. That is not a loosening of the rule: the
 * payload is built exclusively from the engine's own measurements, so "every
 * number anywhere in the payload" IS the set of numbers the model may write.
 * Strings are mined too, because the engine hands over formatted text
 * ("31W-17L", "63%", "≥ 55%") and the model is expected to quote that form.
 */
function allowedDeep(payload){
  const set = new Set();
  const add = v => { const c = canon(v); if (c !== null) set.add(c); };
  const walk = (v, depth) => {
    if (v === null || v === undefined || depth > 8) return;
    if (typeof v === 'number'){ add(v); return; }
    if (typeof v === 'string'){
      add(v);
      for (const m of v.match(NUM_RE) || []) add(m);
      return;
    }
    if (Array.isArray(v)){ for (const x of v) walk(x, depth + 1); return; }
    if (typeof v === 'object'){ for (const k of Object.keys(v)) walk(v[k], depth + 1); }
  };
  walk(payload, 0);
  return set;
}

/* Pull every number out of a sentence.
 *
 * The lookbehind is load-bearing: without it "4-3" yields 4 and -3, and the
 * -3 fails against an allowed set that holds 3 — a false rejection on every
 * scoreline. With it, a hyphen sitting between two digits is read as a
 * separator (score, range) rather than a minus sign, while a genuine "-4"
 * after a space still parses as negative.
 */
// U+2212 is a minus sign too: dropping it would accept an invented negative
// value whenever its positive counterpart appears in the engine's input.
const NUM_RE = /(?<!\d)[-\u2212]?\d+(?:[.,]\d+)?%?/g;

function extractNumbers(text){
  if (typeof text !== 'string') return [];
  const out = [];
  for (const raw of text.match(NUM_RE) || []){
    const c = canon(raw);
    if (c !== null) out.push({ raw, canon: c });
  }
  return out;
}

/* A line has to say WHAT was measured, not just quote figures.
 *
 * Measured failure: "17% mod normalt 34%." — every number real, grounding
 * passed it, and it is useless. It names a shortfall without naming the thing
 * that fell short, so the player is told he did badly without being told at
 * what, when, or how. That is blame, not coaching, and it is worse than
 * silence: it cannot be acted on and it cannot be checked.
 *
 * Strip the numbers and see whether a sentence is left. Short words are
 * dropped too ("af", "på", "i") because a line can clear a raw word count
 * while still being pure filler around two figures.
 *
 * Threshold calibrated against real output, not guessed. It started at 4 and
 * that rejected "Holdets førstetouch på 67% — normalt 58%" (three long words),
 * which does name what was measured — a false rejection, and those cost a
 * usable debrief. At 3 the genuine failures still fall: "17% mod normalt 34%"
 * leaves two, "62% mod 53%" leaves one.
 */
function hasSubstance(text){
  const words = String(text || '')
    .replace(/[\d.,%/+\-–—:]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2);
  return words.length >= 3;
}

/* Check one or more model-written strings against the allowed set.
 * Returns { ok, offenders: [{field, raw}] } — offenders are reported back to
 * the model on the single retry, which makes the retry a correction rather
 * than a reroll.
 */
function validateText(fields, allowed){
  const offenders = [];
  for (const [field, text] of Object.entries(fields)){
    for (const n of extractNumbers(text)){
      if (!allowed.has(n.canon)) offenders.push({ field, raw: n.raw });
    }
  }
  return { ok: offenders.length === 0, offenders };
}

/* "Third match running" is the engine's count or it is not written (11/12-2026).
 *
 * A streak written as a WORD is a number the digit check above cannot see.
 * Measured 11/12 over 150 replayed cards from six models: every other fact in a
 * voiced line was pinned to the payload, but "tredje kamp i træk" passed when
 * continuity.sameProblemStreak was 2 — one model wrote it on the same two
 * Danish cards in both rounds, two others in English. The persona already
 * forbids counting the history array ("use only the streak numbers you are
 * handed"); this is that rule as code.
 *
 * What is read, in Danish or English:
 *   - N matches (games, debriefs) IN A ROW: as an ordinal ("anden kamp i træk",
 *     "3rd match running"), a count ("to kampe i træk", "three straight
 *     games"), a streak named as one ("a three-match streak", "en stribe på tre
 *     kampe") or "back-to-back matches", which says "two or more";
 *   - the same with a few words before "in a row" ("third match with this gap
 *     in a row", "tredje kamp med samme problem i træk"), and, as the first
 *     words of a sentence, with the noun left out or put first ("Third in a row
 *     with this gap.", "Kamp tre i træk.");
 *   - "the Nth TIME in a row", with an ordinal only. "Three times in a row"
 *     counts something inside one match (kickoffs, saves) and is not this streak;
 *   - a streak of RESULTS: "third loss in a row", "lost three matches in a
 *     row", "to sejre i træk" (kind 'result'). The payload shows the last
 *     results but hands no win or loss streak, so such a line is always the
 *     model's own count — and "lost two matches in a row" must not pass because
 *     the PROBLEM happens to be two matches old.
 * The numeral nearest the noun is the claim: a word numeral may have up to two
 * plain words between it and the noun ("third ranked match running"), a digit
 * only a word for the kind of match ("3rd ranked match running") — "normalt 49.
 * Anden kamp i træk" must read as 2, not as 49.
 * Every wording that counts matches in a row is held against the one streak the
 * engine hands, also when the sentence means something else ("you played three
 * matches in a row today"): the model is handed no other count of matches, so
 * such a number is its own, and a card held back costs one retry while a wrong
 * number on the board is a false statement to the player.
 * What is NOT read: a line with no such claim, and streaks of anything else
 * (goals, saves) — the payload carries one streak, and this guards that one.
 * The engine never hands a streak above four (three debriefs of history plus
 * this one), so word numerals stop at twelve; digits are read at any size.
 */
const STREAK_NUM = {
  second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  anden: 2, andet: 2, tredje: 3, fjerde: 4, femte: 5, sjette: 6, syvende: 7, ottende: 8, niende: 9, tiende: 10, ellevte: 11, tolvte: 12,
  to: 2, tre: 3, fire: 4, fem: 5, seks: 6, syv: 7, otte: 8, ni: 9, ti: 10, elleve: 11, tolv: 12
};
/* A match-noun claim is about RESULTS when the player's own win/loss verb leads
 * straight into it ("you lost the last three matches in a row", "du har tabt
 * tre kampe i træk", "Lost three matches in a row.", "after losing three games
 * in a row") or a result word follows it ("three matches in a row without a
 * win"). The verb must be the PLAYER's: "your boost dropped for the third match
 * running" and "kickoffs lost for the third match running" say what a metric
 * did, and stay a problem streak. Only a few small words may stand between the
 * verb and the numeral, and no punctuation: "You lost. Third match running
 * with the boost problem" stays a problem streak too. Tested against the text
 * just before the claim, with ". " put in front when that is where the whole
 * text starts. */
const RESULT_BEFORE = (() => {
  const SUBJ = '(?:you|we|they|he|she|i|(?:your|the|our)\\s+(?:team|side)|du|vi|de|holdet|(?:dit|jeres|vores)\\s+hold)';
  const AUX = '(?:(?:have|has|had|now|just|also|then|still|again|har|havde|nu|lige|også|igen|så)\\s+){0,3}';
  const FILL = '(?:(?:for|the|a|your|our|their|his|her|last|past|previous|all|now|de|den|det|dine|jeres|seneste|sidste|alle|nu)\\s+){0,3}';
  // "you (have now) lost (the last) …": the subject is the player or a team
  const own = '[^\\p{L}\\p{N}]' + SUBJ + "(?:['’]ve)?\\s+" + AUX
            + '(?:lost|lose|loses|losing|dropped|drop|drops|won|win|wins|winning|tabt|tabte|taber|vundet|vandt|vinder)\\s+' + FILL;
  // Danish with the verb first: "i dag tabte du (igen) …"
  const inv = '[^\\p{L}\\p{N}](?:tabte|taber|vandt|vinder)\\s+(?:du|vi|i|de|holdet|(?:dit|jeres|vores)\\s+hold)\\s+'
            + '(?:(?:nu|lige|også|igen|så)\\s+){0,2}' + FILL;
  // the subject left out: "Lost three …", "…, but lost the last three …"
  const bare = '(?:[.!?;:]\\s+|,\\s+(?:and|but|then|og|men|så)\\s+)(?:lost|won|tabt|tabte|vundet|vandt)\\s+' + FILL;
  // "after losing three …", "having lost …", "efter at have tabt …"
  const lead = '[^\\p{L}\\p{N}](?:after|since|despite|while|having|efter\\s+at\\s+have|efter|trods)\\s+(?:having\\s+)?'
             + '(?:losing|winning|lost|won|tabt|vundet)\\s+' + FILL;
  return new RegExp('(?:' + [own, inv, bare, lead].join('|') + ')$', 'iu');
})();
/* … or follows it: "three matches in a row lost.", "the third match in a row
 * you have lost", "tre kampe i træk uden sejr". After "lost"/"won" the clause
 * must end — "the third match in a row you lost the kickoff" names a metric. */
const RESULT_AFTER = (() => {
  const WHO = "(?:(?:(?:that|som)\\s+)?(?:you|we|they|du|vi|i|de|holdet)(?:['’]ve)?\\s+(?:(?:have|has|had|har|havde)\\s+)?)?";
  const END = '(?=\\s*(?:[.!?;:,)]|$)|\\s+(?:and|but|og|men)(?![\\p{L}\\p{N}]))';
  return new RegExp('^\\s+(?:' + WHO + '(?:lost|won|tabt|tabte|taber|vundet|vandt|vinder)' + END
    + '|(?:without\\s+a\\s+win|unbeaten|winless|uden\\s+(?:en\\s+)?sejr|ubesejret)(?![\\p{L}\\p{N}]))', 'iu');
})();
/* … or stands between the numeral and the noun: "the third lost match in a row",
 * "tre tabte kampe i træk". */
const RESULT_HEAD = /(?<![\p{L}\p{N}])(?:lost|losing|won|winning|winless|unbeaten|tabte|tabt|tabende|vundne|vundet|vindende|ubesejrede|ubesejret)(?![\p{L}\p{N}])/iu;
/* … or is all there is between the noun and "in a row": "three matches lost in
 * a row", "the third match without a win in a row", "tre kampe uden sejr i
 * træk". "Third match with lost kickoffs in a row" names a metric and is not this. */
const RESULT_MID = new RegExp("^(?:(?:(?:that|som)\\s+)?(?:(?:you|we|they|du|vi|i|de|holdet)(?:['’]ve)?\\s+)?(?:(?:have|has|had|har|havde)\\s+)?"
  + '(?:lost|won|tabt|tabte|vundet|vandt)'
  + '|(?:without|with|uden|med)\\s+(?:(?:a|an|en|et)\\s+)?(?:win|loss|defeat|victory|sejr|nederlag))\\s+$', 'iu');
const STREAK_RES = (() => {
  const B0 = '(?<![\\p{L}\\p{N}])', B1 = '(?![\\p{L}\\p{N}])';
  const START = '(?<=^\\s*|[.!?;:]\\s+)';           // the first word of a sentence
  const CLAUSE_END = '(?=\\s*(?:[.!?;:,)]|$))';      // nothing more in this clause
  const EN_ORD = 'second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth';
  const EN_CARD = 'two|three|four|five|six|seven|eight|nine|ten|eleven|twelve';
  const DA_ORD = 'anden|andet|tredje|fjerde|femte|sjette|syvende|ottende|niende|tiende|ellevte|tolvte';
  const DA_CARD = 'to|tre|fire|fem|seks|syv|otte|ni|ti|elleve|tolv';
  const EN_NUM = '(?:' + EN_ORD + '|' + EN_CARD + '|\\d+(?:st|nd|rd|th)?)';
  const DA_NUM = '(?:' + DA_ORD + '|' + DA_CARD + '|\\d+\\.?)';
  const ANY_NUM = '(?:' + [EN_ORD, EN_CARD, DA_ORD, DA_CARD].join('|') + '|\\d+(?:st|nd|rd|th|\\.)?)';
  // small words that start a new phrase: "two kickoffs THIS match in a row" counts kickoffs, not matches
  const STOP = '(?:this|that|these|those|per|each|every|in|on|at|a|an|and|or|with|for|from'
             + '|denne|dette|disse|hver|pr|i|på|en|et|og|eller|med|fra)';
  // up to two plain words between a WORD numeral and its noun ("third ranked match"):
  // never another numeral, never one of the small words above
  const GAP = '(?:(?!(?:' + ANY_NUM + '|' + STOP + ')' + B1 + ')[\\p{L}\\p{N}][\\p{L}\\p{N}-]*\\s+){0,2}';
  // one word saying what kind of match, between a DIGIT and its noun ("3rd ranked match running").
  // A digit takes no other word: "normally 49. Second match running" must read as 2, not as 49.
  const SORT = '(?:(?:ranked|competitive|casual|tournament|online|standard|doubles|duel|solo|rangerede|rangeret|[1-4]v[1-4])\\s+)?';
  // one to four plain words between the noun and "in a row" ("third match with this gap in a row"):
  // no numeral of that language, and no punctuation — a comma or a full stop ends the claim
  const mid = NUM => '((?:(?!' + NUM + B1 + ")[\\p{L}\\p{N}][\\p{L}\\p{N}'’-]*\\s+){1,4})";
  const EN_MID = mid(EN_NUM), DA_MID = mid(DA_NUM);
  const EN_SOON = '(?:(?:now|again)\\s+)?', DA_SOON = '(?:(?:nu|igen)\\s+)?';
  const EN_MATCH = '(?:match(?:es)?|games?|debriefs?)';
  const EN_RESULT = '(?:loss(?:es)?|defeats?|wins?|victor(?:y|ies))';
  const EN_TAIL = '(?:in\\s+a\\s+row|running|straight|consecutively|in\\s+succession|on\\s+the\\s+trot|on\\s+the\\s+bounce|on\\s+the\\s+spin|back[- ]to[- ]back)';
  // with words in between, only the tails that can be nothing else. "Running" and "straight" count
  // when the clause ends there ("third match with this gap running."), not in "third match with you
  // running out of boost"; "on the bounce" is also how a ball is hit.
  const EN_MIDTAIL = '(?:in\\s+a\\s+row|consecutively|in\\s+succession|on\\s+the\\s+trot|back[- ]to[- ]back|(?:running|straight)' + CLAUSE_END + ')';
  const EN_ADJ = '(?:straight|consecutive|successive)';
  const DA_MATCH = '(?:[\\p{L}\\p{N}]+-)?(?:kamp(?:ene|en|e)?|debriefs?|debriefen)';
  const DA_RESULT = '(?:nederlag(?:et|ene)?|sejr(?:ene|en|e)?)';
  const DA_TAIL = '(?:i\\s+træk|på\\s+stribe|i\\s+rap|i\\s+streg|på\\s+rad|på\\s+række|i\\s+række|efter\\s+hinanden)';
  const re = src => new RegExp(src, 'dgiu');         // d: streakClaims() needs to know where a group starts
  const out = [];
  // The same shapes for a match noun and for a result noun.
  for (const [EN_N, DA_N, kind] of [[EN_MATCH, DA_MATCH, 'match'], [EN_RESULT, DA_RESULT, 'result']]){
    out.push(
      // English: "third match running", "three ranked games in a row", "third match now running",
      // "3rd match running", "3 ranked matches in a row"
      { kind, re: re(B0 + '(' + EN_ORD + '|' + EN_CARD + ')\\s+' + GAP + EN_N + '\\s+' + EN_SOON + EN_TAIL + B1) },
      { kind, re: re(B0 + '(\\d+)(?:st|nd|rd|th)?\\s+' + SORT + EN_N + '\\s+' + EN_SOON + EN_TAIL + B1) },
      // words between the noun and the tail: "third match with this gap in a row"
      { kind, mid: 2, re: re(B0 + '(' + EN_ORD + '|' + EN_CARD + ')\\s+' + GAP + EN_N + '\\s+' + EN_MID + EN_MIDTAIL + B1) },
      { kind, mid: 2, re: re(B0 + '(\\d+)(?:st|nd|rd|th)?\\s+' + SORT + EN_N + '\\s+' + EN_MID + EN_MIDTAIL + B1) },
      // "third straight match", "3 consecutive ranked games"
      { kind, re: re(B0 + '(' + EN_ORD + '|' + EN_CARD + ')\\s+' + EN_ADJ + '\\s+' + GAP + EN_N + B1) },
      { kind, re: re(B0 + '(\\d+)(?:st|nd|rd|th)?\\s+' + EN_ADJ + '\\s+' + SORT + EN_N + B1) },
      // "match number three in a row"
      { kind, re: re(B0 + EN_N + '\\s+(?:number|no\\.?|#)\\s*(' + EN_ORD + '|' + EN_CARD + '|\\d+)\\s+' + EN_TAIL + B1) },
      // "back-to-back matches" says two OR MORE: true at a streak of three as well
      { kind, re: re(B0 + 'back[- ]to[- ]back\\s+' + GAP + EN_N + B1), fixed: 2, min: true },
      // Danish: "anden kamp i træk", "to kampe i træk", "tredje 2v2-kamp på stribe", "tredje kamp nu i træk",
      // "2. kamp i træk", "3 rangerede kampe i træk"
      { kind, re: re(B0 + '(' + DA_ORD + '|' + DA_CARD + ')\\s+' + GAP + DA_N + '\\s+' + DA_SOON + DA_TAIL + B1) },
      { kind, re: re(B0 + '(\\d+)\\.?\\s+' + SORT + DA_N + '\\s+' + DA_SOON + DA_TAIL + B1) },
      // "tredje kamp med samme problem i træk"
      { kind, mid: 2, re: re(B0 + '(' + DA_ORD + '|' + DA_CARD + ')\\s+' + GAP + DA_N + '\\s+' + DA_MID + DA_TAIL + B1) },
      { kind, mid: 2, re: re(B0 + '(\\d+)\\.?\\s+' + SORT + DA_N + '\\s+' + DA_MID + DA_TAIL + B1) },
      // "kamp nummer tre i træk"
      { kind, re: re(B0 + DA_N + '\\s+(?:nummer|nr\\.?)\\s*(' + DA_ORD + '|' + DA_CARD + '|\\d+)\\s+' + DA_TAIL + B1) }
    );
  }
  out.push(
    // a streak named as one: "a three-match streak", "3-game run", "a two-match losing streak",
    // "a streak of three matches", "en stribe på tre kampe"
    { kind: 'match', resultGroup: 2,
      re: re(B0 + '(' + EN_CARD + '|\\d+)[- ](?:match|game)[- ](?:(winning|losing|unbeaten|winless)[- ])?(?:streak|run)' + B1) },
    { kind: 'match', re: re(B0 + '(?:streak|run)\\s+of\\s+(' + EN_CARD + '|\\d+)\\s+' + GAP + EN_MATCH + B1) },
    { kind: 'match', re: re(B0 + 'stribe\\s+på\\s+(' + DA_CARD + '|\\d+)\\s+' + GAP + DA_MATCH + B1) },
    // "the third time in a row", "3rd time running", "anden gang i træk", "3. gang i træk": an ORDINAL only
    { kind: 'match', re: re(B0 + '(' + EN_ORD + ')\\s+time\\s+' + EN_TAIL + B1) },
    { kind: 'match', re: re(B0 + '(\\d+)(?:st|nd|rd|th)\\s+time\\s+' + EN_TAIL + B1) },
    { kind: 'match', re: re(B0 + '(' + EN_ORD + ')\\s+' + EN_ADJ + '\\s+time' + B1) },
    { kind: 'match', re: re(B0 + '(\\d+)(?:st|nd|rd|th)\\s+' + EN_ADJ + '\\s+time' + B1) },
    { kind: 'match', re: re(B0 + '(' + DA_ORD + ')\\s+gang\\s+' + DA_TAIL + B1) },
    { kind: 'match', re: re(B0 + '(\\d+)\\.\\s+gang\\s+' + DA_TAIL + B1) },
    // the noun left out or put first — only as the first words of a sentence, where it can only be
    // the match streak ("the third in a row" in the middle of one counts whatever that sentence is about):
    // "Third in a row with this gap.", "Tredje i træk med samme problem.", "Match three in a row.", "Kamp tre i træk."
    { kind: 'match', re: re(START + '(' + EN_ORD + ')\\s+in\\s+a\\s+row' + B1) },
    { kind: 'match', re: re(START + '(' + DA_ORD + ')\\s+(?:i\\s+træk|på\\s+stribe)' + B1) },
    { kind: 'match', re: re(START + '(?:match|game)\\s+(' + EN_CARD + '|\\d+)\\s+(?:in\\s+a\\s+row|in\\s+succession|on\\s+the\\s+trot)' + B1) },
    { kind: 'match', re: re(START + 'kamp\\s+(' + DA_CARD + '|\\d+)\\s+' + DA_TAIL + B1) }
  );
  return out;
})();

/* Every "N in a row" claim in a text, in reading order:
 * [{ raw, n, kind: 'match' | 'result', min }] — `min` when the words say "N or
 * more". Two patterns can read the same words ("third straight match in a
 * row") — the earliest, longest reading of a stretch is kept and the rest
 * dropped. */
function streakClaims(text){
  const s = typeof text === 'string' ? text : '';
  const found = [];
  for (const p of STREAK_RES){
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(s)) !== null){
      const w = String(m[1] || '').toLowerCase();
      const n = p.fixed || (/^\d/.test(w) ? parseInt(w, 10) : STREAK_NUM[w]);
      if (Number.isFinite(n)){
        const end = m.index + m[0].length;
        let kind = p.kind;
        if (p.resultGroup && m[p.resultGroup]) kind = 'result';
        if (kind === 'match'){
          // the words of the claim itself: numeral … noun (head), then what stands before "in a row" (mid)
          const midAt = p.mid && m.indices && m.indices[p.mid] ? m.indices[p.mid][0] : end;
          const from = Math.max(0, m.index - 96);
          if (RESULT_HEAD.test(s.slice(m.index, midAt))
              || (p.mid && RESULT_MID.test(m[p.mid] || ''))
              || RESULT_BEFORE.test((from === 0 ? '. ' : '') + s.slice(from, m.index))
              || RESULT_AFTER.test(s.slice(end, end + 48))) kind = 'result';
        }
        found.push({ raw: m[0].replace(/\s+/g, ' ').trim(), n, kind, min: !!p.min, at: m.index, end });
      }
      if (m[0].length === 0) p.re.lastIndex++;
    }
  }
  found.sort((a, b) => a.at - b.at || b.end - a.end);
  const out = [];
  let lastEnd = -1;
  for (const c of found){
    if (c.at < lastEnd) continue;
    out.push({ raw: c.raw, n: c.n, kind: c.kind, min: c.min });
    lastEnd = c.end;
  }
  return out;
}

/* Full check of a model answer. Text grounding plus the two structural rules:
 * the instruction must be a bank id that was offered, and the cited metric
 * ids must be metrics that actually exist in this payload.
 */
function validateAnswer(answer, payload, allowedInstructionIds, bankFor){
  const problems = [];

  if (!answer || typeof answer !== 'object') return { ok: false, problems: ['svar er ikke et objekt'] };
  for (const f of ['ros', 'problem']){
    if (typeof answer[f] !== 'string' || !answer[f].trim()){ problems.push('feltet "' + f + '" mangler eller er tomt'); continue; }
    if (!hasSubstance(answer[f]))
      problems.push('"' + f + '" er tal uden indhold ("' + answer[f].trim()
                    + '") — sig HVAD der blev målt, ikke kun hvor meget');
  }

  if (!allowedInstructionIds.includes(answer.instruks_id))
    problems.push('instruks_id "' + String(answer.instruks_id) + '" er ikke på listen over tilladte id\'er');

  const byId = new Map((payload.metrics || []).map(m => [m.id, m]));
  for (const id of Array.isArray(answer.metric_ids) ? answer.metric_ids : []){
    if (!byId.has(id)) problems.push('metric_id "' + id + '" findes ikke i denne kamps målinger');
  }

  /* The praise must be true, not just numerically real.
   *
   * A model can quote two genuine numbers and still invert their meaning —
   * measured: "Touchkraft 59 i snit mod normalt 65 — dine hårdeste touches i
   * denne playlist", praising a metric that fell. Numbers alone cannot catch
   * that, so the engine states which metrics actually beat their own baseline
   * (direction applied) and the claim is checked against it. This matters most
   * on the inverted metric, boost_low_share, where lower is better. */
  const rosId = typeof answer.ros_metric_id === 'string' ? answer.ros_metric_id.trim() : '';
  if (rosId){
    const m = byId.get(rosId);
    if (!m) problems.push('ros_metric_id "' + rosId + '" findes ikke i denne kamps målinger');
    else if (m.betterThanNormal === false)
      problems.push('rosen hænger på "' + rosId + '", som ligger DÅRLIGERE end spillerens normal ('
                    + m.valueText + ' mod ' + m.baselineText + ') — det er ikke en ros');
    // null = motoren giver ingen dom (under 2 %-gulvet, samme tal på skærmen,
    // ingen retning): så er det heller ikke en ros (22/9, audit voice-09)
    else if (m.betterThanNormal !== true)
      problems.push('rosen hænger på "' + rosId + '", som ikke er målbart bedre end spillerens normal ('
                    + m.valueText + ' mod ' + (m.baselineText || '—') + ') — ros et andet tal, eller lad ros_metric_id være tom');
  }

  /* The same check, mirrored — and it is the one that actually bit.
   *
   * Measured on real matches 27/7: two of four voiced debriefs put boost in
   * the problem slot at 11% and 13% against a normal of 20% and 19%, then
   * advised collecting pads. The player's best metric of the night, presented
   * as the thing to fix. Numbers all real, praise correctly placed, and the
   * advice still pointed at the wrong habit — because only the praise was
   * being checked for direction. */
  const probId = typeof answer.problem_metric_id === 'string' ? answer.problem_metric_id.trim() : '';
  if (probId){
    const m = byId.get(probId);
    if (!m) problems.push('problem_metric_id "' + probId + '" findes ikke i denne kamps målinger');
    else if (m.betterThanNormal === true)
      problems.push('problemet hænger på "' + probId + '", som ligger BEDRE end spillerens normal ('
                    + m.valueText + ' mod ' + m.baselineText + ') — det er ikke et problem');
    // A metric the engine does not yet trust to judge cannot become the
    // match's problem, no matter how the persona is worded. The persona asks
    // for this in prose; prose is a request, and this is the rule. (M4b: the
    // movement metrics are measured and shown long before they are believed.)
    else if (m.coachable === false)
      problems.push('problemet hænger på "' + probId + '", som endnu kun MÅLES — den er ikke godkendt '
                    + 'til at bære et råd, og må kun nævnes');
  }

  /* The instruction has to answer the problem that was just stated.
   *
   * The allowed-id list is derived from every metric measured in the match, so
   * a kickoff drill stays legal even when the problem is about positioning —
   * and the model took that liberty: "32% af dine touches faldt på
   * modstanderhalvdelen" followed by "Kickoffs er spillets eneste faste
   * situation". Both halves true, the pair useless. Bind them here rather than
   * narrowing the list up front: the model picks the problem, so the coupling
   * can only be checked once it has. */
  if (probId && bankFor && typeof answer.instruks_id === 'string' && answer.instruks_id !== 'hold_the_line'){
    const entry = bankFor(answer.instruks_id);
    if (entry && Array.isArray(entry.metrics) && !entry.metrics.includes(probId))
      problems.push('instruksen "' + answer.instruks_id + '" handler ikke om "' + probId
                    + '", som problemet peger på — rådet skal svare på problemet');
  }

  /* The problem is the ENGINE's to choose. The voice rephrases it.
   *
   * Measured 18/8 on three real debriefs in one afternoon: the engine fired
   * driving_not_touching (dist_per_touch) and the model wrote about kickoffs;
   * the engine fired stuck_in_own_half (off_touch_share) and the model wrote
   * about boost. Every number real, every direction right, the instruction
   * matched the model's own problem — and the stored debrief still carried
   * the engine's metricId/ruleId next to a sentence about something else.
   * Those tags are what the tape's receipt row, the advice cool-down, the
   * continuity streak and the focus chain are all computed from, so a voice
   * that quietly picks a different problem leaves every one of them pointing
   * at a metric the player never read about.
   *
   * The bind is the template's own problemMetricId: rule fired or "weakest
   * today", that is the match's problem, and the model may only change the
   * words. No metric below normal (null) means no problem: "" and
   * hold_the_line, as the persona already says. Re-mapping the tags to
   * whatever the model chose instead would make the voice a second decision
   * maker — with a ruleId that may never have fired and a cool-down that was
   * charged to a different rule. */
  const tpl = payload.template && typeof payload.template === 'object' ? payload.template : null;
  const own = metricNumberSets(payload), shared = sharedNumbers(payload);
  let boundId = '';
  if (tpl){
    boundId = typeof tpl.problemMetricId === 'string' ? tpl.problemMetricId.trim() : '';
    const bound = boundId ? byId.get(boundId) : null;
    // A bound metric the engine does not trust to judge cannot be required of
    // the model either (the coachable rule above would then reject every
    // answer) — the expected id is "" and the line may still quote the row.
    const expected = bound && bound.coachable !== false ? boundId : '';
    if (probId !== expected){
      if (expected)
        problems.push('problem_metric_id skal være "' + expected + '" (' + bound.label + ') — den metrik motoren '
                      + 'valgte som kampens problem; skift ordlyd og vinkel, aldrig metrik'
                      + (probId ? ' (du skrev "' + probId + '")' : ' (du skrev "")'));
      else
        problems.push('motoren fandt intet problem at coache på i denne kamp — problem_metric_id skal være "" '
                      + 'og instruks_id "hold_the_line"' + (probId ? ' (du skrev "' + probId + '")' : ''));
    }
  }

  /* And the LINE has to be about the id it carries. An id is a claim, and a
   * claim about "which row is this sentence about" cannot be checked by
   * numbers being real — it is checked by WHOSE numbers they are. A line that
   * quotes a metric-only number must quote at least one from its own row; a
   * line that quotes metric-only numbers with an empty id has a row and is
   * hiding it (which is also the one way left to praise a metric that fell,
   * or to blame one that rose: leave the id blank and skip the direction
   * check above). Shared numbers — score, saves, a streak, baselineN — carry
   * no such signal and are ignored here. */
  const rosCite = citation(answer.ros, own, shared);
  if (rosId && own.has(rosId) && rosCite.nums.length && !rosCite.nums.some(n => own.get(rosId).has(n.canon)))
    problems.push('rosen hænger på "' + rosId + '" men citerer ingen af dens tal (' + byId.get(rosId).valueText
                  + ' mod ' + byId.get(rosId).baselineText + ') — den bruger ' + describeCitation(rosCite)
                  + '; sæt ros_metric_id på den metrik rosen faktisk handler om');
  if (!rosId && rosCite.nums.length)
    problems.push('rosen citerer ' + describeCitation(rosCite) + ' men ros_metric_id er tom — sæt id\'et på den '
                  + 'metrik rosen hænger på');

  if (tpl){
    const probCite = citation(answer.problem, own, shared);
    const rowSet = boundId ? own.get(boundId) : null;
    if (probCite.nums.length && !(rowSet && probCite.nums.some(n => rowSet.has(n.canon))))
      problems.push(rowSet
        ? 'problemet hænger på "' + boundId + '" men citerer ingen af dens tal (' + byId.get(boundId).valueText
          + ' mod ' + byId.get(boundId).baselineText + ') — den bruger ' + describeCitation(probCite)
          + ', som hører til en anden række; skriv om "' + boundId + '"'
        : 'problemet citerer ' + describeCitation(probCite) + ', men motoren fandt intet problem at coache på '
          + 'i denne kamp — lad tallet stå i tabellen');
  }

  // No problem named, no instruction owed: a drill with nothing to answer is
  // the bank text the persona forbids for exactly this case.
  if (!probId && typeof answer.instruks_id === 'string' && answer.instruks_id !== 'hold_the_line'
      && allowedInstructionIds.includes(answer.instruks_id))
    problems.push('uden et problem_metric_id skal instruks_id være "hold_the_line" — et råd uden et problem at '
                  + 'svare på hænger i luften');

  // The streak (11/12, see streakClaims): the payload carries exactly one, the
  // problem's. It may be said in the problem line, with the engine's number
  // ("back-to-back" = two or more). Anywhere else, with another number, or
  // about wins and losses, the model counted it itself.
  const streak = Number(payload.continuity && payload.continuity.sameProblemStreak) || 0;
  for (const f of ['ros', 'problem']){
    for (const c of streakClaims(answer[f])){
      if (c.kind === 'result'){
        problems.push('"' + c.raw + '" er en stribe af resultater — motoren giver dig ingen sejrs- eller '
                      + 'nederlagsstribe at nævne (kun continuity.sameProblemStreak, og den handler om problemet); udelad den');
        continue;
      }
      if (f === 'problem' && streak >= 2 && (c.min ? streak >= c.n : c.n === streak)) continue;
      problems.push(f === 'ros'
        ? 'rosen nævner en stribe ("' + c.raw + '") — motoren tæller kun problemets stribe '
          + '(continuity.sameProblemStreak); udelad den'
        : streak >= 2
          ? '"' + c.raw + '" passer ikke — motoren har talt samme problem ' + streak + ' kampe i træk '
            + '(continuity.sameProblemStreak er ' + streak + '); skriv det tal, eller udelad striben'
          : '"' + c.raw + '" passer ikke — der er ingen stribe at nævne (continuity.sameProblemStreak er '
            + streak + '); udelad den');
    }
  }

  const allowed = allowedNumbers(payload);
  const v = validateText({ ros: answer.ros, problem: answer.problem }, allowed);
  for (const o of v.offenders)
    problems.push('tallet ' + o.raw + ' i ' + o.field + ' findes ikke i inputtet');

  return { ok: problems.length === 0, problems };
}

/* A training-pack code, e.g. 2D89-9321-42D2-48BA. The engine prints these from
 * the curated bank; a model writing one has invented a code that will send the
 * player to whatever pack happens to own it. Cheaper to forbid the shape than
 * to check it against the bank — the narrative has no business quoting codes. */
const PACK_CODE_RE = /\b[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}\b/;

/* The weekly narrative: free-running Danish prose rather than three fixed
 * lines, so the checks are the ones prose can break — every number grounded,
 * something actually said, no invented pack codes, and a length the board and
 * the report can both hold. */
function validateNarrative(text, payload, maxChars){
  const problems = [];
  const s = typeof text === 'string' ? text.trim() : '';
  if (!s) return { ok: false, problems: ['narrativen er tom'] };
  if (s.length > (maxChars || 1200))
    problems.push('narrativen er ' + s.length + ' tegn — over grænsen på ' + (maxChars || 1200));
  if (!hasSubstance(s)) problems.push('narrativen er tal uden indhold — sig HVAD der blev målt');
  const code = s.match(PACK_CODE_RE);
  if (code) problems.push('træningsbane-koden ' + code[0] + ' må ikke skrives af dig — motoren udskriver koderne');
  const allowed = allowedDeep(payload);
  for (const n of extractNumbers(s))
    if (!allowed.has(n.canon)) problems.push('tallet ' + n.raw + ' findes ikke i inputtet');
  return { ok: problems.length === 0, problems };
}

/* ---------------- the weekly narrative, bound by token (22/9) ----------------
 *
 * W38 shipped "51% af dine skud blev konverteret". The week was 32%; 51% was
 * the 2v2 row. validateNarrative could not see it, because every number
 * anywhere in the payload counts as allowed. Probed on the same payload:
 * "I ugen vandt du 14 kampe og tabte 20" also passed, with 14 and 20 taken from
 * the week's dates. A number that is real but belongs to the wrong row is out of
 * reach of any set-membership check.
 *
 * The fix moves the binding to the writing step. Every figure in the payload
 * travels as a named token. The payload says "{uge.konvertering}" where it used
 * to say "32%", the values sit next to it in `tal`, the model writes the
 * token, and the engine puts the figure in. What is left to check can actually
 * be checked:
 *   - no bare digits in the prose (playlist names like 2v2 excepted)
 *   - every token exists in `tal`
 *   - a playlist-scoped token (playlists.2v2.*, a 2v2 trend) stands in a
 *     sentence that names that playlist, so a row's figure cannot pose as the
 *     week's
 * Number WORDS ("two of three") are not caught here. The form rule forbids
 * them, and the few that slip through can only restate a token's count.
 */
const TOKEN_RE = /\{([A-Za-z0-9_.\-]+)\}/g;
const PL_NAME_RE = /(?<![\w.])\d+v\d+(?![\w])/g;
function sentencesOf(s){ return s.split(/(?<=[.!?])\s+/); }
// "{tal.week.wins}" is the model reading the values' home into the key — the
// key after it is exact, so it is read as "{week.wins}" (measured 22/9)
const tokenKey = k => String(k).replace(/^tal\./, '');
function substituteTokens(text, tal){
  return String(text).replace(TOKEN_RE, (m, k) => Object.prototype.hasOwnProperty.call(tal, tokenKey(k)) ? tal[tokenKey(k)] : m);
}
function validateTokenNarrative(text, bound, maxChars){
  const problems = [];
  let s = typeof text === 'string' ? text.trim() : '';
  if (!s) return { ok: false, problems: ['narrativen er tom'], text: '' };
  const tal = (bound && bound.tal) || {}, scope = (bound && bound.scope) || {};
  // word tokens ({nextWeekFocus.label}) are the engine's own words: put them in
  // first, so the playlist check below reads the sentence as it will print
  const words = (bound && bound.words) || {};
  const isWord = k => Object.prototype.hasOwnProperty.call(words, tokenKey(k));
  s = s.replace(TOKEN_RE, (m, k) => isWord(k) ? words[tokenKey(k)] : m);
  const has = k => Object.prototype.hasOwnProperty.call(tal, tokenKey(k));
  for (const m of s.matchAll(TOKEN_RE))
    if (!has(m[1])) problems.push('{' + m[1] + '} findes ikke — brug kun nøgler fra listen');
  // the engine's own labels may hold digits ("time below 15 boost") — written
  // out in full they are its words, not the model's numbers (review engine-03)
  let bare = s.replace(TOKEN_RE, ' ').replace(PL_NAME_RE, ' ');
  for (const w of Object.values(words).sort((a, b) => b.length - a.length))
    if (w && /\d/.test(w)) bare = bare.split(w).join(' ');
  for (const n of extractNumbers(bare))
    problems.push('skriv tallet ' + n.raw + ' som {nøgle} fra listen — aldrig som cifre');
  // the playlist must be named in the WORDS of the sentence — a token's own
  // key ("{playlists.2v2.konvertering}") contains "2v2" and proves nothing
  for (const sent of sentencesOf(s)){
    const words = sent.replace(TOKEN_RE, ' ').toLowerCase();
    for (const m of sent.matchAll(TOKEN_RE)){
      const pl = scope[tokenKey(m[1])];
      if (pl && !String(pl).toLowerCase().split(/\s+/).every(w => words.includes(w)))
        problems.push('{' + m[1] + '} er et ' + pl + '-tal og skal stå i en sætning der nævner ' + pl);
    }
  }
  // a sentence token brings its own full stop; the model often adds one too
  // a sentence token brings its own full stop, and a target token its own
  // comparison sign — the model often writes them again ("≥ ≥ 45%")
  const out = substituteTokens(s, tal).replace(/\.\.(?!\.)/g, '.').replace(/([≥≤])\s*\1/g, '$1');
  if (out.length > (maxChars || 1200))
    problems.push('narrativen er ' + out.length + ' tegn — over grænsen på ' + (maxChars || 1200));
  if (!hasSubstance(out)) problems.push('narrativen er tal uden indhold — sig HVAD der blev målt');
  const code = out.match(PACK_CODE_RE);
  if (code) problems.push('træningsbane-koden ' + code[0] + ' må ikke skrives af dig — motoren udskriver koderne');
  return { ok: problems.length === 0, problems, text: out };
}

module.exports = { canon, allowedNumbers, allowedDeep, sharedNumbers, metricNumberSets, citation,
                   extractNumbers, validateText, validateAnswer, validateNarrative, hasSubstance, streakClaims,
                   validateTokenNarrative, substituteTokens, TOKEN_RE, PL_NAME_RE,
                   NUM_RE, PACK_CODE_RE };
