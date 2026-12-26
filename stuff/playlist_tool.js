#!/usr/bin/env node
/*
 * playlist_tool.js — zero-dependency M3U playlist copier, shuffler and limiter.
 *
 * Run from the folder that should receive the playlists:
 *   node playlist_tool.js
 *
 * The script recursively searches the current working directory for the
 * playlist filenames embedded below. Each found playlist is copied to the
 * current directory (unless it is already there), then its stations are
 * shuffled and limited independently. A station's metadata lines always
 * remain attached to its stream URL.
 *
 * No combined_N output playlists are generated. Old root-level combined_N.m3u
 * files from earlier versions are removed.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PROGRAM = 'playlist_tool.js';

// Defaults. Change these here if you ever want different behavior.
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
    if (line.toUpperCase() === '#EXTM3U') {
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

function processPlaylist(filePath, alternativeUrls) {
  let parsed;
  try {
    parsed = parseM3U(filePath);
  } catch (error) {
    warn('cannot read playlist ' + filePath + ': ' + error.message);
    return { ok: false, stations: 0, selected: 0 };
  }

  const originalCount = parsed.entries.length;
  if (!originalCount) {
    warn('no station entries found; left unchanged: ' + path.basename(filePath));
    return { ok: false, stations: 0, selected: 0 };
  }

  let entries = parsed.entries;
  if (alternativeUrls) {
    entries = entries.filter((entry) => alternativeUrls.has(entry.url));
    if (!entries.length) {
      warn('no stations matched the alternative list; left unchanged: ' + path.basename(filePath));
      return { ok: false, stations: originalCount, selected: 0 };
    }
  }

  if (SHUFFLE_STATIONS) shuffle(entries);
  const eligibleCount = entries.length;
  if (MAX_STATIONS_PER_PLAYLIST > 0 && entries.length > MAX_STATIONS_PER_PLAYLIST) {
    entries = entries.slice(0, MAX_STATIONS_PER_PLAYLIST);
  }

  const output = ['#EXTM3U'];
  for (const entry of entries) {
    for (const metadata of entry.meta) output.push(metadata);
    output.push(entry.url);
  }
  output.push(...parsed.trailing);

  try {
    fs.writeFileSync(filePath, output.join('\n') + '\n', 'utf8');
  } catch (error) {
    warn('cannot rewrite playlist ' + filePath + ': ' + error.message);
    return { ok: false, stations: originalCount, selected: entries.length };
  }

  const capNote = eligibleCount > entries.length
    ? ', capped from ' + eligibleCount + ' eligible stations'
    : '';
  const pickNote = alternativeUrls ? ', filtered from ' + originalCount : '';
  log('processed  ' + path.basename(filePath).padEnd(28) +
      entries.length + ' stations' + capNote + pickNote +
      (SHUFFLE_STATIONS ? ', shuffled' : ''));
  if (!parsed.headerSeen) warn('added missing #EXTM3U header to ' + path.basename(filePath));
  return { ok: true, stations: originalCount, selected: entries.length };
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

  const names = readEmbeddedList();
  const alternativeUrls = readAlternativeItems(root);
  const allFiles = walk(root);
  const exact = new Map();
  const insensitive = new Map();
  const rootFiles = new Map();

  for (const file of allFiles) {
    const base = path.basename(file);
    if (!exact.has(base)) exact.set(base, []);
    exact.get(base).push(file);
    const lower = base.toLowerCase();
    if (!insensitive.has(lower)) insensitive.set(lower, []);
    insensitive.get(lower).push(file);
    if (path.dirname(file) === root) rootFiles.set(lower, file);
  }

  let copied = 0;
  let present = 0;
  let processed = 0;
  let missing = 0;
  const duplicates = [];
  log(PROGRAM + ' | folder: ' + root);
  log('             embedded playlist names: ' + names.length);
  log('             shuffle: ' + (SHUFFLE_STATIONS ? 'ON' : 'OFF'));
  log('             maximum stations per playlist: ' + MAX_STATIONS_PER_PLAYLIST);
  log('             searching recursively...');
  log('');

  for (const name of names) {
    let source;
    let destination;
    const rootMatch = rootFiles.get(name.toLowerCase());

    if (rootMatch) {
      source = rootMatch;
      destination = rootMatch;
      present++;
    } else {
      let matches = exact.get(name) || [];
      if (!matches.length) matches = insensitive.get(name.toLowerCase()) || [];
      if (!matches.length) {
        missing++;
        warn('not found: ' + name);
        continue;
      }
      matches.sort((a, b) => path.relative(root, a).localeCompare(
        path.relative(root, b), 'en', { sensitivity: 'base' }
      ));
      if (matches.length > 1) duplicates.push({ name, matches });
      source = matches[0];
      destination = path.join(root, name);
      try {
        fs.copyFileSync(source, destination);
        copied++;
        log('copied     ' + name.padEnd(28) + '(from ' + path.relative(root, source) + ')');
      } catch (error) {
        warn('could not copy ' + source + ' to ' + destination + ': ' + error.message);
        continue;
      }
    }

    const result = processPlaylist(destination, alternativeUrls);
    if (result.ok) processed++;
  }

  if (duplicates.length) {
    log('');
    warn(duplicates.length + ' filename(s) had multiple nested matches; the first alphabetical match was used:');
    for (const item of duplicates) {
      log('           ' + item.name + ': ' + item.matches.map((file) =>
        path.relative(root, file)).join(' | '));
    }
  }

  const removed = removeOldCombinedFiles(root);
  log('');
  log('Done. ' + copied + ' copied, ' + present + ' already at root, ' +
      processed + ' shuffled/limited, ' + missing + ' missing.');
  if (removed) log('Removed ' + removed + ' obsolete combined_N playlist(s).');
}

main();
