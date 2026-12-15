/**
 * Copies the latest web-ext built .zip package to an .xpi file
 * so it can be sideloaded directly onto Firefox for Android (Nightly/Beta/Fennec/Iceraven)
 * or signed via AMO for Stable Firefox for Android.
 */

import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('dist');
if (!fs.existsSync(distDir)) {
  console.error('dist/ directory not found. Run `npm run build` first.');
  process.exit(1);
}

const zips = fs
  .readdirSync(distDir)
  .filter((f) => f.endsWith('.zip'))
  .map((f) => ({
    name: f,
    full: path.join(distDir, f),
    mtime: fs.statSync(path.join(distDir, f)).mtimeMs,
  }))
  .sort((a, b) => b.mtime - a.mtime);

if (zips.length === 0) {
  console.error('No .zip artifact found in dist/. Run `npm run build` first.');
  process.exit(1);
}

const latest = zips[0];
const xpiPath = path.join(distDir, 'speedqueue-firefox.xpi');
fs.copyFileSync(latest.full, xpiPath);
console.log(`Packaged XPI: ${xpiPath} (from ${latest.name})`);
