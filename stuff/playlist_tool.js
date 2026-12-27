#!/usr/bin/env node
/*
 * playlist_tool.js — zero-dependency M3U playlist copier, shuffler and limiter.
 *
 * Run from the repo root (the folder holding the published playlists):
 *   node playlist_tool.js
 *
 * For every filename embedded below, the newest copy is read from SOURCE_DIR
 * (searched recursively), shuffled, limited, and written over the root file.
 * Root filenames never change, so hardcoded links keep working. If a source
 * is missing or has no stations, the root file is left untouched. A station's
 * metadata lines always remain attached to its stream URL.
 *
 * No combined_N output playlists are generated. Old root-level combined_N.m3u
 * files from earlier versions are removed.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PROGRAM = 'playlist_tool.js';

// Defaults. Change these here if you ever want different behavior.
const SOURCE_DIR = '+checked+';   // the only folder sources are read from
const DEDUPE_URLS = true;         // drop repeated stream URLs within a playlist
const SHUFFLE_STATIONS = true;
const MAX_STATIONS_PER_PLAYLIST = 1000;

// Optional alternative station list. Leave empty to use every station in
// each source playlist. When set, only source stations whose exact stream URL
// appears in this M3U/M3U8 or plain-text URL list are eligible for selection.
// Relative paths are resolved from the folder where you run this script.
const ALTERNATIVE_ITEMS_FILE = '';

// Playlist filenames to find recursively. No external list.txt is needed.
const EMBEDDED_PLAYLIST_LIST = String.raw`
60s.m3u
70s.m3u
80s.m3u
90s.m3u
acid_jazz.m3u
african.m3u
alternative.m3u
ambient.m3u
americana.m3u
anime.m3u
arabic.m3u
asian.m3u
big_band.m3u
bluegrass.m3u
blues.m3u
breakbeat.m3u
chillout.m3u
christian.m3u
classical.m3u
club.m3u
college.m3u
comedy.m3u
country.m3u
dance.m3u
deutsch.m3u
disco.m3u
discofox.m3u
downtempo.m3u
drum_and_bass.m3u
easy_listening.m3u
ebm.m3u
electronic.m3u
eurodance.m3u
film.m3u
folk.m3u
france.m3u
funk.m3u
goa.m3u
gospel.m3u
gothic.m3u
greek.m3u
hardcore.m3u
hardrock.m3u
hip_hop.m3u
house.m3u
india.m3u
indie.m3u
industrial.m3u
instrumental.m3u
italian.m3u
jazz.m3u
jpop.m3u
jungle.m3u
latin.m3u
lounge.m3u
metal.m3u
mixed.m3u
musical.m3u
oldies.m3u
opera.m3u
polish.m3u
polka.m3u
pop.m3u
portugal.m3u
progressive.m3u
punk.m3u
quran.m3u
rap.m3u
reggae.m3u
retro.m3u
rnb.m3u
rock.m3u
romanian.m3u
russian.m3u
salsa.m3u
schlager.m3u
ska.m3u
smooth_jazz.m3u
soul.m3u
soundtrack.m3u
spain.m3u
spiritual.m3u
sport.m3u
swing.m3u
symphonic.m3u
talk.m3u
techno.m3u
top_40.m3u
trance.m3u
turk.m3u
urban.m3u
usa.m3u
various.m3u
wave.m3u
world.m3u
`;

function log(message) { console.log(message); }
function warn(message) { console.error('WARNING: ' + message); }
function fail(message) {
  console.error('ERROR: ' + message);
  console.error('Run "node ' + PROGRAM + '" from the folder that should receive the playlists.');
  process.exit(1);
}

function readEmbeddedList() {
  const names = [];
  const seen = new Set();
  for (let line of EMBEDDED_PLAYLIST_LIST.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    const numbered = line.match(/^\d+\t(.+)$/);
    if (numbered) line = numbered[1].trim();
    if (!/\.m3u8?$/i.test(line)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(line);
  }
  if (!names.length) fail('the embedded playlist list is empty');
  return names;
}

// Walk every directory below root, in stable alphabetical order.
function walk(root) {
  const files = [];
  function visit(directory) {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      warn('cannot read folder ' + directory + ': ' + error.message);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  }
  visit(root);
  return files;
}

// A station consists of all pending # metadata lines plus its following URL.
function parseM3U(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const entries = [];
  let pending = [];
  let headerSeen = false;

  for (const raw of source.split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, '').trim();
    if (!line) continue;
    if (/^#EXTM3U(\s|$)/i.test(line)) {
      headerSeen = true;
      continue;
    }
    if (line.startsWith('#')) {
      pending.push(line);
      continue;
    }
    entries.push({ meta: pending, url: line });
    pending = [];
  }

  // Keep any non-station metadata at EOF rather than silently discarding it.
  return { entries, trailing: pending, headerSeen };
}

function shuffle(entries) {
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
  return entries;
}

function readAlternativeItems(root) {
  if (!ALTERNATIVE_ITEMS_FILE) return null;
  const filePath = path.resolve(root, ALTERNATIVE_ITEMS_FILE);
  if (!fs.existsSync(filePath)) fail('alternative items file not found: ' + filePath);

  const content = fs.readFileSync(filePath, 'utf8');
  const urls = new Set();
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, '').trim();
    if (!line || line.toUpperCase() === '#EXTM3U' || line.startsWith('#')) continue;
    urls.add(line);
  }
  if (!urls.size) fail('alternative items file contains no stream URLs: ' + filePath);
  log('alternative station list: ' + filePath + ' (' + urls.size + ' URLs)');
  return urls;
}

// Reads sourcePath and writes the result to destination. The destination is
// only replaced once a complete, non-empty playlist is ready.
function processPlaylist(sourcePath, destination, alternativeUrls) {
  const name = path.basename(destination);
  let parsed;
  try {
    parsed = parseM3U(sourcePath);
  } catch (error) {
    warn('cannot read playlist ' + sourcePath + ': ' + error.message);
    return false;
  }

  let entries = parsed.entries;
  const originalCount = entries.length;
  if (!originalCount) {
    warn('source has no station entries; kept old ' + name);
    return false;
  }

  if (alternativeUrls) {
    entries = entries.filter((entry) => alternativeUrls.has(entry.url));
    if (!entries.length) {
      warn('no stations matched the alternative list; kept old ' + name);
      return false;
    }
  }

  if (DEDUPE_URLS) {
    const seen = new Set();
    entries = entries.filter((entry) => !seen.has(entry.url) && seen.add(entry.url));
  }

  if (SHUFFLE_STATIONS) shuffle(entries);
  const eligibleCount = entries.length;
  entries = entries.slice(0, MAX_STATIONS_PER_PLAYLIST);

  const output = ['#EXTM3U'];
  for (const entry of entries) output.push(...entry.meta, entry.url);
  output.push(...parsed.trailing);

  // Write beside the target, then rename, so a crash never leaves half a file.
  const temporary = destination + '.tmp';
  try {
    fs.writeFileSync(temporary, output.join('\n') + '\n', 'utf8');
    fs.renameSync(temporary, destination);
  } catch (error) {
    warn('cannot write playlist ' + destination + ': ' + error.message);
    try { fs.unlinkSync(temporary); } catch (ignored) { /* nothing to clean */ }
    return false;
  }

  log('updated    ' + name.padEnd(28) + entries.length + ' of ' + originalCount +
      ' stations' + (eligibleCount > entries.length ? ', capped' : ''));
  return true;
}

function removeOldCombinedFiles(root) {
  let removed = 0;
  for (const name of fs.readdirSync(root)) {
    if (!/^combined_\d+\.m3u$/i.test(name)) continue;
    const fullPath = path.join(root, name);
    let stat;
    try { stat = fs.statSync(fullPath); }
    catch (error) {
      warn('cannot inspect ' + name + ': ' + error.message);
      continue;
    }
    if (!stat.isFile()) continue;
    try {
      fs.unlinkSync(fullPath);
      log('removed    obsolete ' + name);
      removed++;
    } catch (error) {
      warn('cannot remove ' + fullPath + ': ' + error.message);
    }
  }
  return removed;
}

function main() {
  if (process.argv.length > 2) {
    fail('this is a no-argument script; run: node ' + PROGRAM);
  }
  if (!Number.isInteger(MAX_STATIONS_PER_PLAYLIST) || MAX_STATIONS_PER_PLAYLIST < 1) {
    fail('MAX_STATIONS_PER_PLAYLIST must be a positive whole number');
  }

  const root = process.cwd();
  let rootStat;
  try { rootStat = fs.statSync(root); }
  catch (error) { fail('cannot access current directory ' + root + ': ' + error.message); }
  if (!rootStat.isDirectory()) fail('current working directory is not a folder: ' + root);

  const sourceRoot = path.join(root, SOURCE_DIR);
  if (!fs.existsSync(sourceRoot) || !fs.statSync(sourceRoot).isDirectory()) {
    fail('source folder not found: ' + sourceRoot);
  }

  const names = readEmbeddedList();
  const alternativeUrls = readAlternativeItems(root);

  const sources = new Map(); // lowercase filename -> matching paths
  for (const file of walk(sourceRoot)) {
    const key = path.basename(file).toLowerCase();
    if (!sources.has(key)) sources.set(key, []);
    sources.get(key).push(file);
  }

  // Existing root files keep their exact spelling, since URLs are case-sensitive.
  const rootFiles = new Map();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && /\.m3u8?$/i.test(entry.name)) {
      rootFiles.set(entry.name.toLowerCase(), entry.name);
    }
  }

  log(PROGRAM + ' | folder: ' + root);
  log('source folder: ' + SOURCE_DIR + ' | playlist names: ' + names.length);
  log('shuffle: ' + (SHUFFLE_STATIONS ? 'ON' : 'OFF') +
      ' | maximum stations: ' + MAX_STATIONS_PER_PLAYLIST);
  log('');

  let updated = 0;
  const notUpdated = [];
  for (const name of names) {
    const key = name.toLowerCase();
    const matches = sources.get(key);
    if (!matches) {
      warn('no source in ' + SOURCE_DIR + ': ' + name);
      notUpdated.push(name);
      continue;
    }
    if (matches.length > 1) {
      warn(name + ' has several sources, using the first: ' +
          matches.map((file) => path.relative(root, file)).join(' | '));
    }
    const destination = path.join(root, rootFiles.get(key) || name);
    if (processPlaylist(matches[0], destination, alternativeUrls)) updated++;
    else notUpdated.push(name);
  }

  const listed = new Set(names.map((name) => name.toLowerCase()));
  const unlisted = [...rootFiles.keys()]
    .filter((key) => !listed.has(key) && !/^combined_\d+\.m3u$/.test(key))
    .map((key) => rootFiles.get(key));

  const removed = removeOldCombinedFiles(root);
  log('');
  log('Done. ' + updated + ' of ' + names.length + ' updated.');
  if (removed) log('Removed ' + removed + ' obsolete combined_N playlist(s).');
  if (unlisted.length) {
    warn('root playlists missing from the embedded list (never updated): ' + unlisted.join(', '));
  }
  if (notUpdated.length) {
    warn('not updated: ' + notUpdated.join(', '));
    process.exitCode = 1;
  }
}

main();
