#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

// usage:
//   node everything-factory.js                      everything files for this folder
//   node everything-factory.js --checked +checked+  the two big checked aggregates

const OUT_FULL   = '---everything-full.m3u';
const OUT_LITE   = '---everything-lite.m3u';
const OUT_RAND   = '---randomized.m3u';
const OUT_SORTED = '---sorted.m3u';

const SKIP = new Set([OUT_FULL, OUT_LITE, OUT_RAND, OUT_SORTED]);

// every source playlist whose name starts with a digit (0.m3u … 9.m3u, 10.m3u, …)
// goes into this single folder instead of one folder per number
const NUMBER_GROUP = '0-9';

// files are read and written as latin1 so every byte survives untouched
// (titles that are not valid UTF-8 would otherwise be garbled)
function cleanLine(line) {
  return line.replace(/^\xEF\xBB\xBF/, '').replace(/^[ \t\r]+|[ \t\r]+$/g, '');
}

function isUrl(line) {
  return /^https?:\/\//i.test(line);
}

function isExtinf(line) {
  return /^#EXTINF:/i.test(line);
}

function isPlaylist(line) {
  return /^#PLAYLIST:/i.test(line);
}

function isCommentOrTag(line) {
  return line.startsWith('#');
}

/** Natural-ish sort (close enough to `ls -v`) */
function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** Folder name for a source file: digit-prefixed files share one "0-9" group */
function groupNameFor(filename) {
  return /^\d/.test(filename) ? NUMBER_GROUP : filename;
}

function listM3uFiles() {
  return fs.readdirSync('.')
    .filter(f => f.toLowerCase().endsWith('.m3u') && !SKIP.has(f) && !f.startsWith('---'))
    .sort(naturalCompare);
}

function processFile(filename) {
  const raw = fs.readFileSync(filename, 'latin1');
  const lines = raw.split(/\r?\n/);

  const entries = [];          // { extinf: string|null, url: string }
  let pendingExtinf = null;

  for (let line of lines) {
    line = cleanLine(line);
    if (!line) continue;
    if (/^#EXTM3U/i.test(line)) continue;          // strip source headers

    if (isExtinf(line)) {
      pendingExtinf = line;
      continue;
    }

    if (isUrl(line)) {
      entries.push({
        extinf: pendingExtinf,
        url: line
      });
      pendingExtinf = null;
      continue;
    }

    // ignore everything else (orphan tags, comments, garbage)
  }

  return entries;
}

/**
 * --checked [folder]: the big aggregates, built from every .m3u in a folder
 * (and its subfolders). No #PLAYLIST lines, files in plain name order,
 * duplicate URLs dropped across all files (first one wins).
 */
const CHECKED_REPO = '---everything-checked-repo.m3u';
const CHECKED_LITE = '---everything-checked-lite.m3u';

// plain byte order, the same as `LC_ALL=C sort`: identical on every machine,
// so lines stay put between rebuilds and uploads stay small
const byteOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function findM3u(dir, list = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findM3u(full, list);
    } else if (entry.name.toLowerCase().endsWith('.m3u') && !entry.name.startsWith('---')) {
      list.push({ name: entry.name, full });
    }
  }
  return list;
}

function buildChecked(folder) {
  const files = findM3u(folder).sort((a, b) => byteOrder(a.name, b.name));
  if (files.length === 0) {
    console.error(`No .m3u files found in ${folder}`);
    process.exit(1);
  }

  console.log(`Processing ${files.length} playlist(s)…`);

  const seen = new Set();
  const repo = ['#EXTM3U'];
  const urls = [];

  for (const { full } of files) {
    for (const { extinf, url } of processFile(full)) {
      if (seen.has(url)) continue;
      seen.add(url);
      if (extinf) repo.push(extinf);
      repo.push(url);
      urls.push(url);
    }
  }

  // latin1 strings compare byte by byte
  const lite = [...urls].sort(byteOrder);

  fs.writeFileSync(CHECKED_REPO, repo.join('\n') + '\n', 'latin1');
  console.log(`Wrote ${CHECKED_REPO}  (${urls.length} unique streams)`);
  fs.writeFileSync(CHECKED_LITE, ['#EXTM3U', ...lite].join('\n') + '\n', 'latin1');
  console.log(`Wrote ${CHECKED_LITE}`);
}

function build() {
  const files = listM3uFiles();
  if (files.length === 0) {
    console.error('No .m3u files found in current directory.');
    process.exit(1);
  }

  console.log(`Processing ${files.length} playlist(s)…`);

  const seenUrls = new Set();
  const writtenGroups = new Set();   // folders already announced (#PLAYLIST: lines)
  const fullLines = ['#EXTM3U'];
  const uniqueUrls = [];

  for (const file of files) {
    const entries = processFile(file);
    if (entries.length === 0) continue;

    const group = groupNameFor(file);

    for (const { extinf, url } of entries) {
      if (seenUrls.has(url)) continue;          // smart dedupe by URL
      seenUrls.add(url);

      // playlist folder header (each folder written once, before its first kept entry)
      if (!writtenGroups.has(group)) {
        fullLines.push(`#PLAYLIST: ${Buffer.from(group).toString('latin1')}`);
        writtenGroups.add(group);
      }

      if (extinf) fullLines.push(extinf);
      fullLines.push(url);

      uniqueUrls.push(url);
    }
  }

  // --- write full
  fs.writeFileSync(OUT_FULL, fullLines.join('\n') + '\n', 'latin1');
  console.log(`Wrote ${OUT_FULL}  (${uniqueUrls.length} unique streams)`);

  // --- lite (urls only)
  fs.writeFileSync(OUT_LITE, uniqueUrls.join('\n') + '\n', 'latin1');
  console.log(`Wrote ${OUT_LITE}`);

  // --- sorted
  const sorted = [...uniqueUrls].sort(naturalCompare);
  fs.writeFileSync(OUT_SORTED, sorted.join('\n') + '\n', 'latin1');
  console.log(`Wrote ${OUT_SORTED}`);

  // --- randomized (Fisher–Yates)
  const shuffled = [...uniqueUrls];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  fs.writeFileSync(OUT_RAND, shuffled.join('\n') + '\n', 'latin1');
  console.log(`Wrote ${OUT_RAND}`);
}

if (process.argv[2] === '--checked') {
  buildChecked(process.argv[3] || '.');
} else {
  build();
}
