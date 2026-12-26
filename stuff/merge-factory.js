#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * merge-factory.js
 * Replaces the old multi-step shell workflow for +merged+ / +checked+ folders.
 *
 * What it does:
 * 1. Recursively finds every .m3u file
 * 2. Normalizes names: lowercase + dashes → underscores
 * 3. Merges content that shares the same final name
 * 4. Smart de-duplication (keeps first good #EXTINF + URL pair)
 * 5. Strips #EXTM3U / blank lines / CR
 * 6. Writes a clean #EXTM3U header
 * 7. Organizes the resulting files into folders: a/ … z/, plus 0-9/ for
 *    names starting with a digit or any other character
 *
 * If a run is interrupted, run it again in the same folder: .merge-tmp/ holds
 * the finished files and a manifest, and the next run picks up from there.
 */

const STAGE_DIR = '.merge-tmp';
const SKIP_DIRS = new Set(['node_modules', '.git', STAGE_DIR]);
const MANIFEST = path.join(STAGE_DIR, 'manifest.json');
const MANIFEST_TMP = `${MANIFEST}.tmp`;

// files are read and written as latin1 so every byte survives untouched
// (titles that are not valid UTF-8 would otherwise be garbled)
// the same characters String.trim() removes, written as their UTF-8 byte
// sequences because lines are held as latin1 (one char per byte)
const SPACE = '(?:[\\t\\n\\v\\f\\r ]|\\xC2\\xA0|\\xE1\\x9A\\x80|\\xE2\\x80[\\x80-\\x8A\\xA8\\xA9\\xAF]' +
  '|\\xE2\\x81\\x9F|\\xE3\\x80\\x80|\\xEF\\xBB\\xBF)';
const TRIM = new RegExp(`^${SPACE}+|${SPACE}+$`, 'g');

function cleanLine(line) {
  return line.replace(TRIM, '');
}

function isUrl(line) {
  return /^https?:\/\//i.test(line);
}

function isExtinf(line) {
  return /^#EXTINF:/i.test(line);
}

function walk(dir, list = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, list);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.m3u')) {
      list.push(full);
    }
  }
  return list;
}

function normalizeName(filename) {
  // lowercase + replace every - with _
  return path.basename(filename)
    .toLowerCase()
    .replace(/-/g, '_');
}

function extractEntries(content) {
  const lines = content.split(/\r?\n/);
  const entries = [];
  let pending = null;

  for (let line of lines) {
    line = cleanLine(line);
    if (!line) continue;
    if (/^#EXTM3U/i.test(line)) continue;

    if (isExtinf(line)) {
      pending = line;
      continue;
    }

    if (isUrl(line)) {
      entries.push({ extinf: pending, url: line });
      pending = null;
    }
    // everything else is ignored
  }
  return entries;
}

function die(message) {
  console.error(message);
  process.exit(1);
}

function lstat(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

function hash(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function matches(file, expected) {
  const stat = lstat(file);
  return !!stat && stat.isFile() && hash(fs.readFileSync(file)) === expected;
}

/** write and flush to disk before returning */
function writeDurable(file, data) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, data, 'latin1');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** replace the manifest in one step, so it is never half written */
function saveManifest(manifest) {
  writeDurable(MANIFEST_TMP, Buffer.from(JSON.stringify(manifest), 'utf8').toString('latin1'));
  fs.renameSync(MANIFEST_TMP, MANIFEST);
  // flushing a directory is not supported everywhere (e.g. Windows)
  let fd;
  try {
    fd = fs.openSync(STAGE_DIR, 'r');
    fs.fsyncSync(fd);
  } catch (_) {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Remove now-empty directories (bottom-up)
function removeEmptyDirs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeEmptyDirs(full);
      try {
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } catch (_) {}
    }
  }
}

/** everything that must hold before (more) source files may be deleted */
function checkBeforeDelete({ sources, outputs }) {
  for (const { staged, hash: expected } of outputs) {
    if (!matches(staged, expected)) die(`Stopped: staged file ${staged} is missing or damaged.`);
  }

  const sourceIds = new Set();
  for (const { file, hash: expected } of sources) {
    const stat = lstat(file);
    if (!stat) continue; // already deleted
    if (!matches(file, expected)) die(`Stopped: ${file} changed after it was merged. Nothing more was deleted.`);
    sourceIds.add(`${stat.dev}:${stat.ino}`);
  }

  for (const { dest } of outputs) {
    const dir = path.dirname(dest);
    if (lstat(dir) && !fs.statSync(dir).isDirectory()) die(`Stopped: ${dir} is in the way (not a folder).`);
    const stat = lstat(dest);
    if (stat && !sourceIds.has(`${stat.dev}:${stat.ino}`)) {
      die(`Stopped: ${dest} exists and is not one of the merged files.`);
    }
  }
}

/** delete the originals, then move the staged files into place; safe to repeat */
function finish(manifest) {
  if (manifest.phase !== 'moving') {
    checkBeforeDelete(manifest);
    manifest.phase = 'deleting';
    saveManifest(manifest);

    for (const { file } of manifest.sources) {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    removeEmptyDirs('.');

    // from here on nothing is deleted: a destination may reuse a source's path
    manifest.phase = 'moving';
    saveManifest(manifest);
  }

  // check every file before moving any
  for (const { staged, dest, hash: expected } of manifest.outputs) {
    if (lstat(staged)) {
      if (!matches(staged, expected)) die(`Stopped: staged file ${staged} is damaged.`);
      if (lstat(dest)) die(`Stopped: ${dest} already exists, not overwriting it. Move it away and run again.`);
    } else if (!matches(dest, expected)) {
      die(`Stopped: ${staged} was moved, but ${dest} is missing or has changed.`);
    }
  }

  for (const { staged, dest } of manifest.outputs) {
    if (!lstat(staged)) continue; // already moved
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(staged, dest);
  }

  fs.rmSync(MANIFEST_TMP, { force: true });
  fs.unlinkSync(MANIFEST);
  fs.rmdirSync(STAGE_DIR);
}

/**
 * Deal with a .merge-tmp/ left by an earlier run.
 * Returns true if that run was completed here.
 */
function recover() {
  if (!lstat(STAGE_DIR)) return false;

  const names = fs.readdirSync(STAGE_DIR);
  let manifest = null;

  if (names.includes('manifest.json')) {
    try {
      manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    } catch (_) {}
    if (!manifest || !['staging', 'deleting', 'moving'].includes(manifest.phase)) {
      die(`${MANIFEST} is unreadable. Check ${STAGE_DIR}/ by hand.`);
    }
  } else if (names.some(n => n !== 'manifest.json.tmp')) {
    // possibly from the older script, where these may be the only copies
    die(`${STAGE_DIR}/ has files but no manifest. Check its contents before removing it.`);
  }

  if (manifest && manifest.phase !== 'staging') {
    console.log('Finishing an interrupted merge…');
    finish(manifest);
    console.log('Recovered. Run again if you have new files to merge.');
    return true;
  }

  // interrupted before anything was deleted: discard and start over
  if (names.some(n => !/^(\d+|manifest\.json(\.tmp)?)$/.test(n))) {
    die(`${STAGE_DIR}/ contains unexpected files. Check it before removing it.`);
  }
  // the manifest goes last, so this step can be interrupted too
  for (const n of names.filter(n => n !== 'manifest.json')) fs.unlinkSync(path.join(STAGE_DIR, n));
  if (manifest) fs.unlinkSync(MANIFEST);
  fs.rmdirSync(STAGE_DIR);
  return false;
}

function main() {
  if (recover()) return;

  const allFiles = walk('.');
  if (allFiles.length === 0) {
    console.error('No .m3u files found.');
    process.exit(1);
  }

  console.log(`Found ${allFiles.length} source file(s)`);

  // Group by the final normalized name
  const groups = new Map(); // name → array of file paths

  for (const file of allFiles) {
    const name = normalizeName(file);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(file);
  }

  // Process each group
  const results = []; // { name, content }
  const sources = []; // { file, hash } of the bytes that were merged

  for (const [name, paths] of groups) {
    const seen = new Set();
    const outLines = ['#EXTM3U'];

    for (const file of paths) {
      const data = fs.readFileSync(file);
      sources.push({ file, hash: hash(data) });
      const raw = data.toString('latin1');
      const entries = extractEntries(raw);

      for (const { extinf, url } of entries) {
        if (seen.has(url)) continue;
        seen.add(url);

        if (extinf) outLines.push(extinf);
        outLines.push(url);
      }
    }

    // only keep playlists that actually have streams
    if (outLines.length > 1) {
      results.push({ name, content: outLines.join('\n') + '\n' });
    } else {
      console.log(`No http(s) streams, will be removed: ${paths.join(', ')}`);
    }
  }

  // Write all output to a staging folder first. Nothing is deleted until every
  // file and the manifest are safely on disk.
  fs.mkdirSync(STAGE_DIR);
  const manifest = { phase: 'staging', sources, outputs: [] };
  saveManifest(manifest);

  results.forEach(({ name, content }, i) => {
    // a-z get their own folder; digits and everything else go into 0-9
    const first = name.charAt(0);
    const dir = /^[a-z]$/.test(first) ? first : '0-9';
    const staged = path.join(STAGE_DIR, String(i));

    writeDurable(staged, content);
    manifest.outputs.push({
      staged,
      dest: path.join(dir, name),
      hash: hash(Buffer.from(content, 'latin1'))
    });
  });

  finish(manifest);
  const written = results.length;

  console.log(`Wrote ${written} clean playlist(s) into a-z and 0-9 folders.`);
  console.log('Done.');
}

main();