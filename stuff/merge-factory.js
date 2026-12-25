#!/usr/bin/env node
'use strict';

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
 * 7. Organizes the resulting files into single-letter folders (a/, b/, …)
 */

const SKIP_DIRS = new Set(['node_modules', '.git']);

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
    line = line.trim();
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

function main() {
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

  for (const [name, paths] of groups) {
    const seen = new Set();
    const outLines = ['#EXTM3U'];

    for (const file of paths) {
      const raw = fs.readFileSync(file, 'utf8');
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
    }
  }

  // Clean up: remove everything we just processed (files + empty dirs)
  // We do this carefully so we don't delete the script itself or the new output
  for (const file of allFiles) {
    try { fs.unlinkSync(file); } catch (_) {}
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
  removeEmptyDirs('.');

  // Write the final files into single-letter folders
  let written = 0;
  for (const { name, content } of results) {
    const first = name.charAt(0).toLowerCase();
    // only a-z / 0-9, otherwise put in "_"
    const dir = /^[a-z0-9]$/.test(first) ? first : '_';

    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    fs.writeFileSync(dest, content, 'utf8');
    written++;
  }

  console.log(`Wrote ${written} clean playlist(s) into letter folders.`);
  console.log('Done.');
}

main();