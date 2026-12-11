/* RL Director — archive prefetch (22/9-2026, audit SP-01/SP-05).
 *
 * The first build of the week read ~1,900 small JSON files synchronously —
 * reports for weekly and form, digests for the pitch radar and for the
 * playlist/kind lookups — and on the owner's exFAT USB drive that took 47 s
 * on the main thread at every start (log 20/9: "weekly.current tog 47377 ms").
 * The CPU part is about one second; the rest is per-file cold I/O.
 *
 * This module reads those files ASYNCHRONOUSLY at startup (libuv's pool, a few
 * at a time, pausing while a match is live) and keeps the raw bytes. The
 * modules' synchronous readers ask readText() first, so the unchanged sync
 * code finds the bytes in memory and never waits on the drive. Output is
 * byte-identical by construction: the same bytes, parsed by the same code.
 *
 * The buffers are dropped when the startup chain is done (release()), or at
 * the latest after HOLD_MS. Files written after the prefetch are never in the
 * map, so a reader always falls through to the disk for anything newer.
 */
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const CONCURRENCY = 8;
const HOLD_MS = 10 * 60e3;

const bufs = new Map();          // resolved path -> Buffer
let state = 'idle';              // idle | running | done
let stats = { files: 0, bytes: 0, ms: 0, hits: 0 };
let releaseTimer = null;
let waiters = [];

const key = p => path.resolve(p);

/* dirs: [{ dir, filter(name) -> bool }]. busy(): a match is live -> pause.
 * log: one line when done. Never throws; resolves when finished. */
async function run(dirs, opts){
  if (state !== 'idle') return whenDone();
  state = 'running';
  const t0 = Date.now();
  const busy = (opts && opts.busy) || (() => false);
  const log = (opts && opts.log) || (() => {});
  const files = [];
  for (const d of dirs || []){
    let names = [];
    try{ names = await fsp.readdir(d.dir); }catch{ continue; }
    for (const n of names) if (!d.filter || d.filter(n)) files.push(path.join(d.dir, n));
  }
  for (let i = 0; i < files.length; i += CONCURRENCY){
    while (busy()) await new Promise(r => setTimeout(r, 1000));
    await Promise.all(files.slice(i, i + CONCURRENCY).map(async f => {
      try{ const b = await fsp.readFile(f); bufs.set(key(f), b); stats.files++; stats.bytes += b.length; }catch{}
    }));
  }
  stats.ms = Date.now() - t0;
  state = 'done';
  log('[prefetch] ' + stats.files + ' filer (' + Math.round(stats.bytes / 1024 / 1024 * 10) / 10 + ' MB) læst asynkront på '
      + (Math.round(stats.ms / 100) / 10) + ' s — de synkrone opbygninger finder dem i hukommelsen');
  releaseTimer = setTimeout(release, HOLD_MS);
  if (releaseTimer.unref) releaseTimer.unref();
  const w = waiters; waiters = [];
  for (const fn of w) try{ fn(); }catch{}
  return stats;
}

function whenDone(){
  if (state === 'done' || state === 'idle') return Promise.resolve(stats);
  return new Promise(r => waiters.push(() => r(stats)));
}
function done(){ return state === 'done'; }
function running(){ return state === 'running'; }

/* The synchronous readers' door: prefetched bytes when present, else the
 * disk. Several readers want the same file (weekly and form both read every
 * debrief; the radar and the playlist lookup both read every digest), so an
 * entry stays until release(). A file the director rewrites (the voice
 * re-writes a debrief, the narrative a weekly) goes through store.writeText,
 * which tells forget() — so a reader never gets the old bytes back. */
function readText(p){
  const b = bufs.get(key(p));
  if (b){ stats.hits++; return b.toString('utf8'); }
  return fs.readFileSync(p, 'utf8');
}
function forget(p){ bufs.delete(key(p)); }
try{ require('./store').onWrite(forget); }catch{}

function release(){
  bufs.clear();
  if (releaseTimer){ clearTimeout(releaseTimer); releaseTimer = null; }
}

function _reset(){ release(); state = 'idle'; stats = { files: 0, bytes: 0, ms: 0, hits: 0 }; waiters = []; }

module.exports = { run, whenDone, done, running, readText, forget, release, stats: () => Object.assign({}, stats, { held: bufs.size }), _reset };
