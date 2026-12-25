#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const OUT_FULL   = '---everything-full.m3u';
const OUT_LITE   = '---everything-lite.m3u';
const OUT_RAND   = '---randomized.m3u';
const OUT_SORTED = '---sorted.m3u';

const SKIP = new Set([OUT_FULL, OUT_LITE, OUT_RAND, OUT_SORTED]);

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

function listM3uFiles() {
  return fs.readdirSync('.')
    .filter(f => f.toLowerCase().endsWith('.m3u') && !SKIP.has(f) && !f.startsWith('---'))
    .sort(naturalCompare);
}

function processFile(filename) {
  const raw = fs.readFileSync(filename, 'utf8');
  const lines = raw.split(/\r?\n/);

  const entries = [];          // { extinf: string|null, url: string }
  let pendingExtinf = null;

  for (let line of lines) {
    line = line.trim();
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

function build() {
  const files = listM3uFiles();
  if (files.length === 0) {
    console.error('No .m3u files found in current directory.');
    process.exit(1);
  }

  console.log(`Processing ${files.length} playlist(s)…`);

  const seenUrls = new Set();
  const fullLines = ['#EXTM3U'];
  const uniqueUrls = [];

  for (const file of files) {
    const entries = processFile(file);
    if (entries.length === 0) continue;

    // playlist header (only once per source file, before its first kept entry)
    let playlistHeaderWritten = false;

    for (const { extinf, url } of entries) {
      if (seenUrls.has(url)) continue;          // smart dedupe by URL
      seenUrls.add(url);

      if (!playlistHeaderWritten) {
        fullLines.push(`#PLAYLIST: ${file}`);
        playlistHeaderWritten = true;
      }

      if (extinf) fullLines.push(extinf);
      fullLines.push(url);

      uniqueUrls.push(url);
    }
  }

  // --- write full
  fs.writeFileSync(OUT_FULL, fullLines.join('\n') + '\n', 'utf8');
  console.log(`Wrote ${OUT_FULL}  (${uniqueUrls.length} unique streams)`);

  // --- lite (urls only)
  fs.writeFileSync(OUT_LITE, uniqueUrls.join('\n') + '\n', 'utf8');
  console.log(`Wrote ${OUT_LITE}`);

  // --- sorted
  const sorted = [...uniqueUrls].sort(naturalCompare);
  fs.writeFileSync(OUT_SORTED, sorted.join('\n') + '\n', 'utf8');
  console.log(`Wrote ${OUT_SORTED}`);

  // --- randomized (Fisher–Yates)
  const shuffled = [...uniqueUrls];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  fs.writeFileSync(OUT_RAND, shuffled.join('\n') + '\n', 'utf8');
  console.log(`Wrote ${OUT_RAND}`);
}

build();