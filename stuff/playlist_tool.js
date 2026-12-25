#!/usr/bin/env node
/*
 * playlist_tool.js — zero-dependency Node.js helper for m3u radio playlists.
 *
 * Commands:
 *
 *   copy  Walk the subfolder tree of <folder>, find every playlist filename
 *         listed in list.txt (exact name match first, case-insensitive
 *         fallback), and copy each one up to <folder> itself (root level).
 *
 *   cut   Read the copied playlists at <folder> (in list.txt order), merge
 *         their stations and split them into chunk files of at most
 *         --stations stations each (default 1000 stations = 2001 lines
 *         including the #EXTM3U header).
 *
 *   all   copy, then cut in one run.
 *
 * m3u layout assumed (IPTV/radio style):
 *     #EXTM3U                 <- header, line 1
 *     #EXTINF:-1,Station ...  <- metadata line   \
 *     http://host/stream      <- stream url       /  = one station (2 lines)
 *
 * Usage:
 *   node playlist_tool.js copy <folder> [options]
 *   node playlist_tool.js cut  <folder> [options]
 *   node playlist_tool.js all  <folder> [options]
 *   node playlist_tool.js help
 *
 * <folder> may also be the path of tree.txt — its parent folder is used.
 * list.txt is looked up at <folder>/list.txt first, then next to this
 * script; override with --list=<file>.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PROGRAM = 'playlist_tool.js';
const DEFAULT_STATIONS = 1000;   // 1000 stations -> 2001 lines per output file
const DEFAULT_PREFIX = 'combined';

function log(msg) { console.log(msg); }
function warn(msg) { console.error('WARNING: ' + msg); }
function fail(msg) {
  console.error('ERROR: ' + msg);
  console.error('Run "node ' + PROGRAM + ' help" for usage.');
  process.exit(1);
}

/* ------------------------------------------------------------------ options */

const KNOWN_OPTIONS = {
  copy: ['list', 'dry'],
  cut:  ['list', 'stations', 'lines', 'limit', 'out', 'dedupe'],
  all:  ['list', 'dry', 'stations', 'lines', 'limit', 'out', 'dedupe'],
};

function parseOptions(argv, cmd) {
  const opts = {};
  for (const a of argv) {
    if (!a.startsWith('--')) {
      fail('unexpected argument "' + a + '" (options look like --stations=500)');
    }
    const eq = a.indexOf('=');
    const key = (eq === -1 ? a.slice(2) : a.slice(2, eq)).toLowerCase();
    const val = eq === -1 ? true : a.slice(eq + 1);
    if (!KNOWN_OPTIONS[cmd].includes(key)) {
      fail('unknown option "' + a + '" for command "' + cmd + '"');
    }
    opts[key] = val;
  }
  return opts;
}

function optInt(opts, key) {
  const v = opts[key];
  if (v === undefined) return undefined;
  if (v === true || !/^\d+$/.test(String(v))) {
    fail('--' + key + ' needs a positive whole number, got "' + v + '"');
  }
  const n = parseInt(v, 10);
  if (n < 1) fail('--' + key + ' must be at least 1');
  return n;
}

function optString(opts, key) {
  const v = opts[key];
  if (v === undefined) return undefined;
  if (v === true) fail('--' + key + ' needs a value, e.g. --' + key + '=name');
  return String(v);
}

/* ----------------------------------------------------------------- list.txt */

function readList(listPath) {
  if (!fs.existsSync(listPath)) fail('list file not found: ' + listPath);
  const raw = fs.readFileSync(listPath, 'utf8');
  const names = [];
  const seen = new Set();
  for (let line of raw.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    // tolerate exported lists that prefix names with "12<TAB>" numbering
    const numbered = line.match(/^\d+\t(.+)$/);
    if (numbered) line = numbered[1].trim();
    if (!/\.(m3u8?)$/i.test(line)) continue; // ignore non-playlist lines
    const key = line.toLowerCase();
    if (seen.has(key)) continue;             // same name listed twice
    seen.add(key);
    names.push(line);
  }
  if (!names.length) fail('no .m3u/.m3u8 filenames found in ' + listPath);
  return names;
}

/* ---------------------------------------------------------------- filesystem */

function walk(root) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      warn('cannot read folder ' + dir + ': ' + e.message);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) out.push(full);
    }
  };
  visit(root);
  return out;
}

function resolveTarget(arg) {
  if (!arg) fail('missing <folder> argument (or the path of tree.txt)');
  let st;
  try { st = fs.statSync(arg); } catch (e) { fail('target not found: ' + arg); }
  const root = st.isDirectory() ? arg : path.dirname(path.resolve(arg));
  return path.resolve(root);
}

function resolveList(root, opts) {
  const explicit = optString(opts, 'list');
  if (explicit !== undefined) return path.resolve(explicit);
  const besideFolder = path.join(root, 'list.txt');
  if (fs.existsSync(besideFolder)) return besideFolder;
  const besideScript = path.join(__dirname, 'list.txt');
  if (fs.existsSync(besideScript)) return besideScript;
  fail('list.txt not found at ' + besideFolder + ' or next to the script (' +
       besideScript + ') — pass it explicitly with --list=/path/to/list.txt');
}

/* -------------------------------------------------------------------- copy */

function findInTree(root, names) {
  const exact = new Map();
  const lower = new Map();
  for (const f of walk(root)) {
    const base = path.basename(f);
    if (!exact.has(base)) exact.set(base, []);
    exact.get(base).push(f);
    const lb = base.toLowerCase();
    if (!lower.has(lb)) lower.set(lb, []);
    lower.get(lb).push(f);
  }
  const found = [];
  const missing = [];
  for (const name of names) {
    const dest = path.join(root, name);
    const notDest = (h) => path.resolve(h) !== path.resolve(dest);
    let hits = (exact.get(name) || []).filter(notDest);
    let caseFixed = false;
    if (!hits.length) {
      hits = (lower.get(name.toLowerCase()) || []).filter(notDest);
      caseFixed = hits.length > 0;
    }
    if (!hits.length) {
      if (fs.existsSync(dest)) {
        found.push({ name, src: dest, alreadyAtRoot: true });
      } else {
        missing.push(name);
      }
      continue;
    }
    if (hits.length > 1) {
      warn('"' + name + '" matches ' + hits.length + ' files in the tree, using the first:');
      for (const h of hits) log('           ' + path.relative(root, h));
    }
    found.push({ name, src: hits[0], caseFixed });
  }
  return { found, missing };
}

function cmdCopy(root, names, opts) {
  const { found, missing } = findInTree(root, names);
  let copied = 0;
  let kept = 0;
  log('');
  for (const f of found) {
    const dest = path.join(root, f.name);
    if (f.alreadyAtRoot) {
      kept++;
      log('present    ' + f.name);
      continue;
    }
    if (opts.dry) {
      log('would copy ' + f.name + '   (from ' + path.relative(root, f.src) + ')');
      copied++;
      continue;
    }
    fs.copyFileSync(f.src, dest);
    copied++;
    log('copied     ' + f.name.padEnd(28) + '(from ' + path.relative(root, f.src) + ')' +
        (f.caseFixed ? ' [case-insensitive match: ' + path.basename(f.src) + ']' : ''));
  }
  log('');
  log('copy summary: ' + copied + ' copied, ' + kept + ' already at root, ' +
      missing.length + ' missing  (of ' + names.length + ' listed)');
  if (missing.length) {
    warn(missing.length + ' playlist(s) from the list were not found anywhere under ' + root + ':');
    for (const m of missing) log('           ' + m);
  }
  return copied;
}

/* -------------------------------------------------------------- m3u parsing */

// Returns the stations of one m3u file as [{meta: [lines], url: line}].
// A station is one or more '#' metadata lines followed by the stream URL.
// A trailing metadata block with no URL (dangling) is counted and dropped.
function parseM3U(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const entries = [];
  let pending = [];
  let dangling = 0;
  let headerSeen = false;
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t) continue;
    if (t.toUpperCase() === '#EXTM3U') { headerSeen = true; continue; }
    if (t.startsWith('#')) { pending.push(t); continue; }
    entries.push({ meta: pending, url: t });
    pending = [];
  }
  dangling = pending.length; // metadata lines at EOF with no stream URL
  return { entries, dangling, headerSeen };
}

/* --------------------------------------------------------------------- cut */

function cmdCut(root, names, opts) {
  let stationsPer = optInt(opts, 'stations');
  const linesOpt = optInt(opts, 'lines');
  if (linesOpt !== undefined) stationsPer = Math.floor((linesOpt - 1) / 2); // 1 header + 2 per station
  if (stationsPer === undefined) stationsPer = DEFAULT_STATIONS;
  if (stationsPer < 1) fail('--stations/--lines too small (need at least 1 station = 3 lines)');
  const limit = optInt(opts, 'limit');
  const prefix = optString(opts, 'out') || DEFAULT_PREFIX;

  let entries = [];
  let usedFiles = 0;
  let dangling = 0;
  const missingAtRoot = [];
  log('');
  for (const name of names) {
    const fp = path.join(root, name);
    if (!fs.existsSync(fp)) { missingAtRoot.push(name); continue; }
    const r = parseM3U(fp);
    dangling += r.dangling;
    for (const e of r.entries) entries.push(e);
    usedFiles++;
    log('read       ' + name.padEnd(28) + String(r.entries.length).padStart(6) + ' stations' +
        (r.headerSeen ? '' : '  [no #EXTM3U header]'));
  }
  if (!usedFiles) {
    fail('none of the ' + names.length + ' listed playlists were found at the root of ' + root +
         ' — run the copy command first:  node ' + PROGRAM + ' copy ' + root);
  }
  if (missingAtRoot.length) {
    warn(missingAtRoot.length + ' listed playlist(s) missing at root: ' + missingAtRoot.join(', '));
  }
  if (dangling) {
    warn('dropped ' + dangling + ' metadata line(s) at end of file with no stream URL');
  }

  if (opts.dedupe) {
    const before = entries.length;
    const seen = new Set();
    entries = entries.filter((e) => {
      if (seen.has(e.url)) return false;
      seen.add(e.url);
      return true;
    });
    log('dedupe     removed ' + (before - entries.length) + ' duplicate stream URL(s)');
  }
  if (limit !== undefined && entries.length > limit) {
    log('limit      keeping only the first ' + limit + ' of ' + entries.length + ' stations');
    entries = entries.slice(0, limit);
  }
  if (!entries.length) fail('no stations found in the copied playlists — nothing to write');

  const parts = [];
  for (let i = 0; i < entries.length; i += stationsPer) {
    parts.push(entries.slice(i, i + stationsPer));
  }

  // remove stale chunk files from a previous run with the same prefix
  const staleRe = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_\\d+\\.m3u$', 'i');
  for (const f of fs.readdirSync(root)) {
    if (staleRe.test(f) && fs.statSync(path.join(root, f)).isFile()) {
      fs.unlinkSync(path.join(root, f));
      log('removed    stale ' + f);
    }
  }

  log('');
  const width = String(parts.length).length;
  parts.forEach((part, idx) => {
    const name = prefix + '_' + String(idx + 1).padStart(width, '0') + '.m3u';
    let out = '#EXTM3U\n';
    let lines = 1;
    for (const e of part) {
      for (const m of e.meta) { out += m + '\n'; lines++; }
      out += e.url + '\n';
      lines++;
    }
    fs.writeFileSync(path.join(root, name), out, 'utf8');
    log('wrote      ' + name.padEnd(28) + String(part.length).padStart(6) + ' stations, ' +
        lines + ' lines');
  });

  log('');
  log('cut summary: ' + entries.length + ' stations from ' + usedFiles + ' files -> ' +
      parts.length + ' file(s), max ' + stationsPer + ' stations (' + (stationsPer * 2 + 1) +
      ' lines) per file');
}

/* -------------------------------------------------------------------- help */

function printHelp() {
  log(PROGRAM + ' — zero-dependency Node.js helper for m3u radio playlists');
  log('');
  log('Usage:');
  log('  node ' + PROGRAM + ' copy <folder> [options]   copy the playlists named in list.txt');
  log('                                                 from <folder>\'s subfolders up to');
  log('                                                 <folder> itself (root level)');
  log('  node ' + PROGRAM + ' cut  <folder> [options]   merge the copied playlists (list.txt');
  log('                                                 order) and split them into chunk');
  log('                                                 files of at most --stations each');
  log('  node ' + PROGRAM + ' all  <folder> [options]   copy + cut in one run');
  log('  node ' + PROGRAM + ' help');
  log('');
  log('<folder> may also be the path of tree.txt — its parent folder is used.');
  log('list.txt is looked up at <folder>/list.txt, then next to this script,');
  log('or set it explicitly with --list=<file>.');
  log('');
  log('Options:');
  log('  --list=<file>    playlist-name list (default: auto-detect, see above)');
  log('  --stations=N     cut: max stations per output file   (default 1000)');
  log('  --lines=N        cut: same, given as total lines per file (2 lines per');
  log('                   station): --lines=2001 is the same as --stations=1000,');
  log('                   --lines=1001 gives 500 stations');
  log('  --limit=N        cut: keep only the first N stations in total');
  log('  --out=<prefix>   cut: output name prefix (default "combined")');
  log('                   -> combined_1.m3u, combined_2.m3u, ...');
  log('  --dedupe         cut: drop duplicate stream URLs (first occurrence wins)');
  log('  --dry            copy: show what would be copied, write nothing');
  log('');
  log('m3u layout assumed:');
  log('  line 1        #EXTM3U                        (header)');
  log('  line 2        #EXTINF:... station metadata   \\');
  log('  line 3        http://... stream url          /  one station = 2 lines');
  log('');
  log('Examples:');
  log('  node ' + PROGRAM + ' all /music/radio');
  log('  node ' + PROGRAM + ' cut /music/radio --stations=500');
  log('  node ' + PROGRAM + ' copy /music/radio --list=/tmp/my_list.txt --dry');
}

/* -------------------------------------------------------------------- main */

function main() {
  const argv = process.argv.slice(2);
  const cmd = (argv[0] || '').toLowerCase();
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }
  if (!KNOWN_OPTIONS[cmd]) fail('unknown command "' + cmd + '" (use: copy, cut, all, help)');
  const opts = parseOptions(argv.slice(2), cmd);
  const root = resolveTarget(argv[1]);
  const listPath = resolveList(root, opts);
  const names = readList(listPath);
  log(PROGRAM + ' | folder: ' + root);
  log('             list: ' + listPath + ' (' + names.length + ' playlists)');
  if (cmd === 'copy') cmdCopy(root, names, opts);
  else if (cmd === 'cut') cmdCut(root, names, opts);
  else if (cmd === 'all') {
    cmdCopy(root, names, opts);
    log('');
    cmdCut(root, names, opts);
  }
}

main();
