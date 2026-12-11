RL LIVE TRACKER
===============

START:  Start menu > RL Tracker  (or the desktop icon)
        - the tracker starts in the background and opens in your browser.
STOP:   Start menu > Stop RL Tracker
        (closing the browser tab does not stop it - it keeps recording)

WINDOWS SMARTSCREEN (when you ran the installer):
 The installer is not code-signed, so Windows may show a blue box saying
 "Windows protected your PC". That is Windows' standard warning for ANY
 unsigned download - it is not a virus verdict. "More info" > "Run anyway".
 Windows remembers your choice - you will not be asked again.

FIRST RUN (3 things):
 1. The game's stats feed: the tracker sets it up by itself. If the
    board shows a yellow message about restarting Rocket League,
    restart the game.
 2. Click YOUR OWN name in the player list during your first match -
    that is how the coach knows who you are.
 3. The tracker asks once: "Join the test round?" - yes means your
    match reports (readable JSON/HTML in data\, never keys) are
    sent to the developer. No means none of your files are uploaded.

THE FOLDER:
 RLTracker.exe   start (this is what the Start menu shortcut runs)
 data\           YOUR data: matches, reports, profile, settings, log
 app\            the tracker itself (board, coach engine, rank emblems)
 tools\          board for a second screen, overlay on/off, feedback export
 docs\           documentation - for you and for your AI

 Your data stays in data\ on this PC, and an update never touches it.

WHAT LEAVES THIS PC:
 - Rank lookups (on by default): the player ids in your lobby, and your
   own id after each online match, go to collect.gitato.net, which
   sends back their ranks. Like any web server, it sees your IP
   address. To turn this off, add "rankRelay": false to
   data\director-ai.json and restart the tracker. Rank badges then
   need one of the other sources in docs\README.txt.
 - An update check once a day: one anonymous request to api.github.com.
   To turn it off, add "updateCheck": false to data\director-ai.json.
 - The feedback box: the text you type and the app version, when you
   press Send. In the test round also your tester name and upload id.
 - Only if you joined the test round: data\matches\, data\reports\,
   data\profile.json, daily open counts (data\reach-state.json) and
   the name you typed. It never sends API keys. To leave, stop the
   tracker and change "enabled": true to "enabled": false in
   data\feedback.json.
 The tracker sends nothing else unless you set up one of the optional
 services in docs\README.txt yourself (an AI key, a RapidAPI key or
 your own reader account).

UPDATING:
 Run the new RL-Tracker-Setup.exe on top of this one - it replaces app\
 and keeps data\. The board tells you when a new version is out.

RANK BADGES / LEGAL:
 Portions of the materials used are trademarks and/or copyrighted works
 of Epic Games, Inc. All rights reserved by Epic. This material is not
 official and is not endorsed by Epic.
 The rank emblems in app\ranks\ are Rocket League's own artwork, used
 under the Epic Games Fan Content Policy (free, non-commercial tool). The
 image files come from the open-source BakkesMod plugin RocketStats (MIT,
 github.com/Lyliya/RocketStats) - see app\ranks\CREDITS.txt.

DANSK: Start-menu > RL Tracker - trackeren starter i baggrunden og aabner
selv i din browser; Start-menu > Stop RL Tracker lukker den igen.
SmartScreen ved installationen: "Flere oplysninger" og saa "Koer alligevel"
- kun een gang. Foerste kamp: klik dit eget navn i spillerlisten. Du
spoerges EEN gang om testrunden: ja = dine kamprapporter (laesbar JSON/HTML
i data\) sendes til udvikleren; nej = ingen af dine filer uploades.
Rank-opslag (spiller-id'erne i lobbyen) gaar som standard til
collect.gitato.net; WHAT LEAVES THIS PC ovenfor viser hvordan det slaas fra.
Dine data ligger i data\ og roeres aldrig af en opdatering. Dokumentation: docs\.
