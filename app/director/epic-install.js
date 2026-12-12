/* epic-install.js — where the Epic launcher says Rocket League is installed
 * (Windows). Epic keeps three records of an installation. They are read in
 * this order, and every folder they name is returned once:
 *
 *   1. <ProgramData>\Epic\EpicGamesLauncher\Data\Manifests\*.item
 *      the launcher's own record up to version 20.x:
 *      { DisplayName, AppName, InstallLocation, AppVersionString }
 *   2. <ProgramData>\Epic\EpicOnlineServicesShared\InstallHelper\InstalledItems\*.egi
 *      the record Epic Online Services keeps of the same installation:
 *      { "v4": { artifactId, dir, state, manifestData: { version } } }
 *   3. <ProgramData>\Epic\UnrealEngineLauncher\LauncherInstalled.dat
 *      { InstallationList: [ { AppName, InstallLocation, AppVersion } ] }
 *
 * When the records name more than one folder, the folder that holds
 * RocketLeague.exe comes first, then the newer build (see findEpicInstalls).
 *
 * Why three (measured 11/12-2026 on the owner's machine): the upgrade to Epic's
 * new launcher (0.133.0, "EGLv2" in the old launcher's log) left Manifests\
 * without a single .item file. The game sat untouched in L:\Xbobx\rocketleague,
 * and both the .egi record and LauncherInstalled.dat still named that folder.
 * The Stats API guard read .item only, reported "ini not found" and could no
 * longer repair PacketSendRate after a game update.
 *
 * Rocket League's name at Epic is "Sugar": AppName in .item and .dat,
 * artifactId in .egi. A .item also carries DisplayName "Rocket League®".
 *
 * Nothing here writes. The disk is replaceable, so the tests run on a temp
 * folder (director/test/epic-install.test.js).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const APP_NAME = 'Sugar';
const ITEM_REL = path.join('Epic', 'EpicGamesLauncher', 'Data', 'Manifests');
const EGI_REL = path.join('Epic', 'EpicOnlineServicesShared', 'InstallHelper', 'InstalledItems');
const DAT_REL = path.join('Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat');
const EXE_REL = path.join('Binaries', 'Win64', 'RocketLeague.exe');

const isRocketLeague = (title, app) =>
  /rocket\s*league/i.test(String(title || '')) || String(app || '') === APP_NAME;
const asText = v => (typeof v === 'string' && v.trim()) ? v.trim() : null;

/* Epic writes both "L:/Xbobx/rocketleague" and "L:\\Xbobx\\rocketleague". One
 * spelling per folder, no trailing separator (a bare root such as "L:\" keeps
 * its own). A drive letter alone ("L:") means the drive's root here: Windows
 * would read it as "the current folder on L:". */
function cleanDir(d){
  let s = typeof d === 'string' ? d.trim() : '';
  if (!s) return null;
  if (/^[A-Za-z]:$/.test(s)) s += '\\';
  const n = path.normalize(s);
  return n.length > 3 && /[\\/]$/.test(n) ? n.slice(0, -1) : n;
}
function parseJson(text){
  try{
    const j = JSON.parse(String(text == null ? '' : text).replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : null;
  }catch{ return null; }
}

/* 1. Manifests\<installation id>.item */
function parseItem(text){
  const m = parseJson(text);
  if (!m || !isRocketLeague(m.DisplayName, m.AppName)) return null;
  const dir = cleanDir(m.InstallLocation);
  return dir ? { dir, version: asText(m.AppVersionString), source: 'item' } : null;
}

/* 2. InstalledItems\<installation id>.egi — one object under a version key
 * ("v4" on 11/12-2026). A later "v5" is read the same way as long as it keeps
 * artifactId and dir. state ("Installed", "Incomplete") is left out on purpose:
 * the guard repairs the ini during an update too, and the caller checks the
 * files it needs itself. */
function parseEgi(text){
  const j = parseJson(text);
  if (!j) return null;
  const key = Object.keys(j).find(k => /^v\d+$/i.test(k) && j[k] && typeof j[k] === 'object');
  const r = key ? j[key] : j;
  if (String(r.artifactId || '') !== APP_NAME) return null;
  const dir = cleanDir(r.dir);
  if (!dir) return null;
  const md = r.manifestData && typeof r.manifestData === 'object' ? r.manifestData : {};
  return { dir, version: asText(md.version), source: 'egi' };
}

/* 3. LauncherInstalled.dat */
function parseLauncherInstalled(text){
  const j = parseJson(text);
  const list = j && Array.isArray(j.InstallationList) ? j.InstallationList : [];
  const out = [];
  for (const a of list){
    if (!a || typeof a !== 'object') continue;
    if (String(a.AppName || '') !== APP_NAME && String(a.ArtifactId || '') !== APP_NAME) continue;
    const dir = cleanDir(a.InstallLocation);
    if (dir) out.push({ dir, version: asText(a.AppVersion), source: 'launcher-installed' });
  }
  return out;
}

const realDisk = {
  list: d => { try{ return fs.readdirSync(d); }catch{ return []; } },
  read: f => { try{ return fs.readFileSync(f, 'utf8'); }catch{ return null; } },
  isFile: f => { try{ return fs.statSync(f).isFile(); }catch{ return false; } }
};
function programDataRoots(){
  const out = [];
  for (const v of [process.env.PROGRAMDATA, process.env.ALLUSERSPROFILE, 'C:\\ProgramData']){
    const d = cleanDir(v);
    if (d && !out.some(x => x.toLowerCase() === d.toLowerCase())) out.push(d);
  }
  return out;
}

const clOf = v => { const m = String(v || '').match(/CL-(\d+)/); return m ? Number(m[1]) : -1; };

/* Every folder Epic names for Rocket League, the one the launcher starts first.
 * opts.programData (a folder or a list) and opts.disk replace the machine's own
 * in tests. A folder named by two records comes back once, with the newer of
 * their two build strings.
 *
 * Order, when the records name more than one folder: a folder that holds
 * RocketLeague.exe before one that does not (a record can outlive its folder,
 * and an uninstall can leave a config file behind), then the newer build before
 * the older (a copy that is no longer updated keeps its old changelist), then
 * the order the records were read in: .item, .egi, .dat. */
function findEpicInstalls(opts){
  const disk = Object.assign({}, realDisk, opts && opts.disk);
  const roots = opts && opts.programData ? [].concat(opts.programData) : programDataRoots();
  const found = [];
  const add = rec => {
    if (!rec) return;
    const same = found.find(x => x.dir.toLowerCase() === rec.dir.toLowerCase());
    if (!same) found.push(rec);
    // two records for one folder: the newer build string is the current one
    else if (clOf(rec.version) > clOf(same.version) || (!same.version && rec.version)) same.version = rec.version;
  };
  const each = (rel, ext, parse) => {
    for (const root of roots){
      const dir = path.join(root, rel);
      for (const f of disk.list(dir).slice().sort()){
        if (String(f).toLowerCase().endsWith(ext)) add(parse(disk.read(path.join(dir, f))));
      }
    }
  };
  each(ITEM_REL, '.item', parseItem);
  each(EGI_REL, '.egi', parseEgi);
  for (const root of roots){
    for (const rec of parseLauncherInstalled(disk.read(path.join(root, DAT_REL)))) add(rec);
  }
  const ranked = found.map((rec, i) => ({ rec, i, cl: clOf(rec.version),
    exe: disk.isFile(path.join(rec.dir, EXE_REL)) ? 1 : 0 }));
  ranked.sort((a, b) => (b.exe - a.exe) || (b.cl - a.cl) || (a.i - b.i));
  return ranked.map(r => r.rec);
}

/* True when the first folder of that list is beyond doubt the one the launcher
 * starts: it holds RocketLeague.exe, and no other record names a newer build.
 * A caller that keeps its answer between calls keeps only a settled one. The
 * other cases can change by themselves (the exe is away while an update is
 * applied, the drive is not connected, only a leftover folder is recorded), so
 * the records are read again. */
function settled(list, opts){
  const disk = Object.assign({}, realDisk, opts && opts.disk);
  const first = Array.isArray(list) ? list[0] : null;
  if (!first || !disk.isFile(path.join(first.dir, EXE_REL))) return false;
  return list.every(r => clOf(r.version) <= clOf(first.version));
}

/* RocketLeague.exe of the first installation in that order. When no record
 * names a folder that holds the exe, the path is returned all the same: the
 * caller reads the exe and gets nothing, as it did with a stale .item before. */
function findGameExe(opts){
  const pick = findEpicInstalls(opts)[0];
  return pick ? { exe: path.join(pick.dir, EXE_REL), version: pick.version, source: pick.source } : null;
}

module.exports = { findEpicInstalls, findGameExe, settled, parseItem, parseEgi, parseLauncherInstalled,
  APP_NAME, ITEM_REL, EGI_REL, DAT_REL, EXE_REL };
