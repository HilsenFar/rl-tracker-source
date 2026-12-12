# RL Live Tracker

Portable live stats tracker for Rocket League. One HTML file plus a
zero-dependency Node server — works fully offline. Data comes from Rocket
League's official local **Stats API**. The server listens on this machine only
by default; `HOST=0.0.0.0` opens it to LAN devices.

**Reality check (verified against the live game, July 2026):** despite the
official docs calling it a WebSocket, the Stats API is a **raw TCP stream** of
back-to-back JSON objects (and `Data` is double-JSON-encoded). Browsers cannot
read raw TCP, so live game data flows through the companion server's TCP→SSE
bridge. The single HTML file alone still gives you demo mode, stored history,
rank tracking and exports.

## Install

Windows: run `RL-Tracker-Setup.exe` (from the
[latest release](https://github.com/HilsenFar/rl-tracker-releases/releases/latest)).
It installs per user into `%LOCALAPPDATA%\Programs\RL Tracker` — no admin rights —
and puts **RL Tracker** and **Stop RL Tracker** in the Start menu. The installer is
not code-signed, so SmartScreen shows its "unknown publisher" box once: *More
info → Run anyway*. Updating = run the newer installer on top; it replaces the
app and never touches your data. A first install can import the data from an old
`RL-Tracker-Portable` folder (the zip era, up to v2026.09.08).

The installed folder (since 10/9-2026):

```
RL Tracker\
  RLTracker.exe        start — hidden server + overlay, opens the board (arg `stop` closes both)
  RLTrackerServer.exe  the server (Node single-executable); RLOverlay.exe + WebView2 dlls
  app\                 the board, ds.css, fonts, skins, director\ (coach engine), ranks\ (badges)
  data\                YOUR data: profile, matches\, reports\, rank cache, labels, log
  tools\               second-screen board, overlay on/off, feedback export
  docs\                this file and COACH/INSTALL-AI as .txt
```

`server.js` tells the two layouts apart by `app\RLLiveTracker.html`: with it, data
lives in `data\` (and any old data files found next to the exe are moved in on
first start); without it (the flat zip layout, Linux, `node server.js`) everything
stays in one folder as before. `RL_ROOT` / `RL_DIRECTOR_DIR` still override for dev.

## What leaves this machine

`director-ai.json` below is `data\director-ai.json` in the installed folder. The
server creates it on first start.

- Rank lookups (on by default): the player ids in your lobby, and your own id
  after each online match, go to `https://collect.gitato.net/v1/rank`, which
  sends back their ranks (see *Default: the gitato relay* below). Like any web
  server, the relay sees your IP address. Turn it off with `"rankRelay": false`
  in `director-ai.json` or `RANK_RELAY=off`.
- Update check: one anonymous request to api.github.com a day. Turn it off with
  `"updateCheck": false` in `director-ai.json` or `UPDATE_CHECK=0`.
- Feedback box: the text you type and the app version, sent to
  collect.gitato.net when you press Send. While you are in the test round,
  your tester name and upload id go with it.
- Test round, only if you joined: see *Test round* below.

The tracker sends nothing else unless you set up one of the optional services
yourself: a reader account of your own, a RapidAPI key, or an AI provider for
the voice layer. The reader-account and RapidAPI sections below say what those
services receive. An AI provider receives each match's debrief numbers and your
last three debriefs.

## Quick start

1. Enable the game's Stats API once:
   - Close Rocket League.
   - Open `<install dir>\TAGame\Config\TAStatsAPI.ini` (`DefaultStatsAPI.ini` if
     you don't have that file; the game reads TAStatsAPI.ini first)
     - Steam: `...\Steam\steamapps\common\rocketleague\TAGame\Config\`
     - Epic: `...\Epic Games\rocketleague\TAGame\Config\`
   - Set `PacketSendRate` to `120` (0 = disabled; 120 is the game's own cap and
     what the movement metrics are calibrated for). Keep `Port` at `49123`.
   - Start the game.
   - Game updates occasionally reset this file to `PacketSendRate=0`. The
     tracker guards against it: it finds the ini via the Epic launcher's
     install records, repairs the rate automatically and tells you on the board if
     the game needs a restart. Unusual install locations can point the guard
     with the `STATSAPI_INI` environment variable.

Updates: the tracker checks once a day whether a newer release exists
(github.com/HilsenFar/rl-tracker-releases; one anonymous GitHub API call that
carries no player data) and shows a quiet card on the board linking the
download page. Disable with `"updateCheck": false` in
`director-ai.json` or the `UPDATE_CHECK=0` environment variable.
2. Start the tracker: Start menu > **RL Tracker** in the installed version, or
   `node server.js` from a source checkout. Then open `http://localhost:8341/`
   (the installed version opens it for you).
3. The tracker auto-connects while a match is running (online, offline or LAN).
   Click your own row once to track your personal stats across matches.

## Ranks ("own tracking" model)

The Stats API feed carries **no rank/MMR fields** (verified empirically), and
since Easy Anti-Cheat became mandatory for online play, BakkesMod cannot run in
online matches. The rank card therefore uses an honest self-tracking model:

- Anchor your rank/division as the game shows it (Set rank).
- The app auto-counts your W/L per playlist (by team size) and shows net wins
  since the last division change.
- Tap **▲ Div up / ▼ Div down** when the game shows a division change — the app
  builds your personal progression history ("last div up: net +4 over 9 games").
- Emblems ship with the app in `ranks\` (see *Rank badges on every player*),
  served as PNG by the companion server. A locally installed RocketStats plugin
  folder covers a name the bundle lacks, and original SVG shields are the last
  fallback.

**Offline/LAN sessions** (game launched without EAC): the RocketStats
BakkesMod plugin broadcasts live MMR on `ws://localhost:8085`; the tracker
lights up the MMR panel automatically. Never use EAC workarounds online — ban
risk.

## Rank badges on every player

Each player row shows a rank badge (e.g. `D2` = Diamond II; hover for
division + MMR) so you can read the lobby mid-match. Because the local feed
has no rank data, badges use an **online lookup** via the companion server.
Two sources, in order of preference:

**The emblem artwork** (`ranks\*.png`) ships with the app since 9/9-2026, so the
real Rocket League badges show on every machine — before that the server read
them from the RocketStats BakkesMod plugin's folder, which only exists where
BakkesMod is installed (the SVG shields are the fallback when a name is missing
from both). The images are Epic's; they are used under the
[Epic Games Fan Content Policy](https://legal.epicgames.com/en-US/epicgames/fan-art-policy)
(free, non-commercial, freely accessible tool) with the required disclaimer in
the board footer, `README.txt` and the Notes below. The files themselves come
from the open-source plugin [RocketStats](https://github.com/Lyliya/RocketStats)
(MIT) — converted TGA→PNG once with the server's own `tgaToPng`; see
`ranks\CREDITS.txt`.

### Default: the gitato relay — since 18/8-2026

Out of the box the companion server asks `https://collect.gitato.net/v1/rank`
(`director/rankrelay.js`), which reads ranks straight from Rocket League's own
backend through one shared reader account: exact tier, division and MMR for the
whole lobby in one call, no daily limit, and your own MMR after every match (the
debrief line shows the delta, the weekly curve gets one point per match).
Nothing to set up. What leaves the machine: the lobby's player ids. Turn it off
with `RANK_RELAY=off` or `"rankRelay": false` in `director-ai.json`.

### Optional: your own reader account (game backend)

The same lookup can run from this machine (`director/psynet.js`), independent
of the relay — it then takes precedence. It signs in as a **separate, free Epic
account** — one account allows only one session, so your playing account must
never be used here (it would disconnect the game). The reader account never has
to start the game.

1. Create a free Epic account for the tracker.
2. Setup → **Rank lookup (online)** → open the Epic login link in a *private*
   browser window, sign in as the reader account, copy the `authorizationCode`
   from the small JSON page and paste it into the tracker. Once.
3. The login is kept in `psynet-auth.json` next to the server (never served,
   never zipped) and renews itself for a year while the tracker is in use.

What leaves the machine: the reader account's login and the lobby's player ids.
`PsyBuildID`/`FeatureSet` change with every game patch; the module reads the
current values out of `RocketLeague.exe` itself, so a patch does not switch
badges off. If neither the relay nor a reader session answers, the RapidAPI
fallback below takes over automatically.

### Fallback: RapidAPI key

1. Create a free account on rapidapi.com
2. Subscribe to "Rocket League API" (`rocket-league10`, free plan)
3. Paste your `X-RapidAPI-Key` under **Setup → Opponent rank lookup**

The provider is keyed by **platform + in-game name** (`/stats/epic/DXXØ`), so that
is what leaves the machine — the five platforms it serves are epic, steam,
playstation, xbox and switch, and Steam alone is looked up by its id64. A player
whose platform the feed reports as `Unknown` is never sent anywhere.

The key is kept in your browser and by the companion server in `rank-cache.json`
(`data\rank-cache.json` in the installed folder), so every window on this PC can
look up; the server never serves that file. The free plan allows only **10 player lookups per
day** and a 3v3 lobby holds six players, so a successful lookup is cached for
**30 days** per player on both client and server — the server's cache persists to
disk and survives restarts, and opponents are looked up before teammates. A
player the provider has never heard of (404) is remembered as unknown for a week,
so the same six strangers cannot eat a day's quota every evening; a rename
re-opens the question. Failed lookups are retried after ~10 min, and a 429 (or a
403 from a lapsed subscription) pauses lookups for an hour rather than burning
the quota on retries. The daily counter follows the provider's own
`x-ratelimit-requests-remaining`, so it stays right across restarts and after
lookups made from the RapidAPI console. When the day's quota is spent, badges
show `?` until the next day; the same happens without a key (your own badge falls
back to your Rank card anchor). Demo mode uses a built-in mock provider through
the same pipeline.

Click a player row to **track** that player: the tracker records their
goals/assists/saves/shots/demos/points per match, W–L record and match history
(stored locally, exportable as JSON/CSV). Press **▶ Demo** to see the UI with a
simulated match.

## Companion server (live bridge + online extras)

`node server.js` (Node 22+, no dependencies) serves the tracker at
`http://localhost:8341/`. Node 18-21 also runs it, but rank lookups then go
through the relay or RapidAPI only; a reader account of your own (PsyNet)
needs the built-in WebSocket that arrived in Node 22.

Tests: `node scripts/run-tests.js` runs every `director/test/*.test.js` file
(no network, nothing written outside the temp directory).

**This machine only, by default.** The server binds `127.0.0.1`, because it
holds your RapidAPI key and your personal telemetry and `/api/playerranks` has
no authentication — on an open port anyone on the network could spend your
10 lookups/day. The board and the overlay both run locally, so normal use needs
nothing more. To open a board on another device, start the server with the
environment variable `HOST=0.0.0.0`; replacing the stored key stays restricted
to this machine either way.

**The server is not optional for live play.** A browser cannot read the game's
raw TCP feed, so everything live comes through it:

- **Live match data** — the TCP→SSE bridge (`/api/stream`). One shared upstream
  connection per game endpoint feeds every open page plus the telemetry recorder.
- **Rank badges and emblems** — `/api/playerranks`, `/api/rankimg/<name>.png`
- **The Director** — between-match debrief (`/api/debrief`), after-session report
  (`/api/session`) and today's focus with its live meter (`/api/focus`)

Rank lookups, the optional voice layer and the daily update check are the only
parts that need the internet; everything else runs offline. Opened as a bare
HTML file the tracker still works, just standalone: demo mode, stored history,
self-anchored rank tracking with the built-in SVG emblems, and JSON/CSV export.

Only the page's own assets and the generated reports are served. Everything else
in the folder — the rank cache (which holds your API key), the Director's profile
and the match archive — is refused, so the allow-list still holds if you ever
open the server to the network with `HOST=0.0.0.0`. Adding a new file the page
must fetch means adding it to `PUBLIC_FILES` in `server.js`.

## Overlay (én skærm)

Spiller du på én skærm, kan trackerens kort ligge oven på spillet. Det starter
selv sammen med trackeren; lukkede du det fra bakken, starter `tools\Start-Overlay.bat`
det igen, og filen `overlay-fra.txt` i `data\` holder det slukket.

Siden 23/8-2026 er overlayet et **gennemsigtigt vindue** (`RLOverlay.exe`,
kilde i `overlay-host/`): kun kortene tegnes, og hver anden pixel er spillet
bagved — intet bånd, ingen titelbjælke, ingen ramme. Det viser den samme side
som altid (`?overlay&glass`) i en WebView2, så designet vedligeholdes ét sted.

- Kræver at Rocket League kører i **Borderless Window** eller **Windowed**.
  I exclusive **Fullscreen** ejer spillet skærmen alene: ethvert vindue, der
  viser sig oven på det, sparker spillet ud på skrivebordet (målt 7/9-2026:
  ét `Show()` af et Topmost-vindue minimerede spillet på 1,5 s — det var
  testerens "alt-tab ved kickoff"). Værten genkender tilstanden
  (`SHQueryUserNotificationState` = D3D fullscreen), holder kortene parkeret
  uden for skærmen og skriver `overlay-status.json` med `fullscreen:true`, så
  main-siden og boardet viser chippen »Overlayet kræver Borderless Window
  (Settings → Video → Window Mode)«. Skift til Borderless, og kortene kommer
  af sig selv.
- Tager aldrig fokus (v1.1.0, 7/9): vinduet vises én gang, parkeret uden for
  skærmen, og flyttes derefter kun ind/ud med `SetWindowPos(SWP_NOACTIVATE |
  SWP_NOZORDER)` — aldrig `Show()`/`Hide()` igen. Klik på kortene besvares
  `MA_NOACTIVATE`; skulle browseren alligevel aktivere vinduet, får spillet
  forgrunden tilbage med det samme. Ingen dialoger, ingen nye vinduer, ingen
  ekstern drop. Versionen står i bakke-ikonets tooltip. Selvtest:
  `RLOverlay.exe --selftest` (logger forgrund, fullscreen-tilstand og
  ruder hvert sekund i `overlay-selftest.log`).
- ToS-rent: et separat vindue oven på spillet — ingen injection, og der
  ændres intet i spillets filer.
- **Flyt det:** hold `Alt` nede og træk, eller træk med midterste museknap.
  Positionen huskes i `overlay-glass.json`.
- **Luk det:** højreklik på bakke-ikonet → *Luk overlay* (eller
  `Stop-Overlay.bat`). Samme menu har *Klik gaar igennem*, hvis musen skal
  kunne ramme spillet gennem kortene.
- Start et bestemt sted: `Start-Overlay.bat -X 380 -Y 960`.

Mangler WebView2-runtimen (den følger med Edge og er der på enhver opdateret
Windows), falder `Start-Overlay.bat` tilbage til det gamle Chrome-vindue. Det
kan **ikke** være gennemsigtigt — målt 23/8-2026 med skærmkopi som facit:
color-key bider ikke (fladen stod malet, RGB 1,1,1), `SetWindowRgn` klipper
kun Chromes egen tegning mens vinduets flade stadig males, og et
fullscreen-startet app-vindue (som er uden titelbjælke) nægter at krympe
bagefter. Chrome-udgaven syr derfor vinduet stramt om kortene i stedet, og
Chromes egen 30 px titelbjælke bliver stående. Den tager fortsat `-Alpha`,
`-ClickThrough` og `-X -Y -W -H` (`overlay-pos.json`).

## Coachen (RL Director) — virker uden AI, taler pænere med

Coachen er indbygget og kører **helt uden AI-nøgler**: efter hver kamp får du en
3-linjers debrief målt mod dine egne baselines, efter hver session en rapport
med trends/missioner/træningsbaner, og hver uge en fremgangsrapport med
bevis-sektion. Alt dette er deterministisk og lokalt.

**Valgfrit AI-lag (naturligt sprog):** serveren opretter `director-ai.json` ved
første start. Åbn den og sæt `provider` — tre gratis-venlige muligheder:

```json
{ "provider": "ollama",
  "providers": { "ollama": { "key": "", "model": "gemma3:12b" } } }
```

- **Ollama (lokal, gratis, ingen nøgle):** installér Ollama, `ollama pull gemma3:12b`,
  sæt `"provider": "ollama"`. OBS (målt): Ollamas /v1-endpoint afkorter lange
  systemprompter *stille* på små GPU'er — kommer debriefs på engelsk, lav en
  afledt model med `PARAMETER num_ctx 8192` i en Modelfile.
- **NVIDIA NIM (gratis dev-konto):** nøgle fra build.nvidia.com i
  `providers.nvidia.key`, `"provider": "nvidia"`. Standardmodellen
  `openai/gpt-oss-20b` (kørt i drift med `"extraBody": {"reasoning_effort": "low"}`)
  lukkede NVIDIA 18/11-2026 (HTTP 410). Sæt en anden model fra build.nvidia.com i
  `providers.nvidia.model`.
- **Anthropic:** nøgle i `providers.anthropic.key`, `"provider": "anthropic"`.

AI'en må kun **omformulere** — hvert tal valideres mod kampens data før det
vises, og fejler kaldet, står skabelon-debriefen der allerede. Nøglefilen
serveres aldrig over HTTP og pakkes aldrig i zips.

## Test round (opt-in)

The first time you open the board, it asks once whether to join the test round.
Your answer is stored in `data\feedback.json`.

- Yes: every 5 minutes, while no match is running, the tracker uploads new or
  changed files to `https://collect.gitato.net`: `matches\*.json|html`,
  `reports\*.json|html`, `profile.json`, `reach-state.json` (daily open counts,
  no content) and the name you typed. It never sends API keys (`rank-cache.json`,
  `director-ai.json`) or `form-state.json`. Your match labels (`labels.json`) go
  only if you set `"includeLabels": true` in `feedback.json` yourself. The server
  log says at startup when sharing is on.
- No: none of these files are uploaded, and the question does not come back.
  Rank lookups and the update check above still run unless you turn them off.
- Leave later: stop the tracker, set `"enabled": false` in
  `data\feedback.json`, and start it again.
- By hand: `tools\Export-Feedback.bat` packs your matches, reports, profile
  and a few state files into one zip on your desktop, and you send it yourself.
  It uploads nothing.

## Coach-rapporter med din egen AI

`COACH.md` er en komplet opskrift til din AI-assistent (fx Claude Code) i at
lave dybe efterkamp-rapporter af dine egne data — sig bare *"Læs COACH.md og
lav min rapport"*. Pack-katalogerne følger med i `director\`-mappen.

## Notes

- Offline matches have no `MatchGuid`; they are still recorded.
- Fields like boost/speed are only broadcast for your own team or when
  spectating (per the Stats API docs) — the table shows `–` when absent.
- Unofficial tool; not affiliated with Psyonix or Epic Games.
- Portions of the materials used are trademarks and/or copyrighted works of
  Epic Games, Inc. All rights reserved by Epic. This material is not official
  and is not endorsed by Epic. (Epic Games Fan Content Policy §1.10 — covers the
  rank emblems in `ranks\`.)
