/**
 * Ensures the local-network installer server is running and serving the latest build.
 * Invoked automatically at the end of `npm run build` / `npm run build:xpi`.
 * Safe to run repeatedly: if a healthy server is already listening on the port, it
 * just prints the current build info and phone URLs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { printInstallUrls } from './local-urls.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 8787);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_SCRIPT = path.join(ROOT, 'scripts', 'serve-xpi.js');

function latestArtifactExists() {
  if (!fs.existsSync(DIST_DIR)) return null;
  const files = fs
    .readdirSync(DIST_DIR)
    .filter((f) => /^speedqueue.*\.(xpi|zip)$/i.test(f))
    .map((f) => {
      const full = path.join(DIST_DIR, f);
      try {
        const st = fs.statSync(full);
        return st.isFile() ? { name: f, mtimeMs: st.mtimeMs, isXpi: /\.xpi$/i.test(f) } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || Number(b.isXpi) - Number(a.isXpi));
  return files[0]?.name || null;
}

async function fetchHealth(timeoutMs = 900) {
  try {
    const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const artifact = latestArtifactExists();
if (!artifact) {
  console.error('No SpeedQueue artifact found in dist/. Run the build first.');
  process.exit(1);
}

let health = await fetchHealth();
if (!health) {
  // Start a detached installer server that continues running after this script exits.
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PORT: String(PORT) },
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await sleep(250);
    health = await fetchHealth();
    if (health) break;
  }
}

if (!health) {
  console.error(
    `Could not start the local installer server on port ${PORT}. Run \`npm run serve\` manually to inspect the error.`,
  );
  process.exit(1);
}

console.log('');
console.log(`SpeedQueue local installer server is running (pid ${health.pid}, port ${PORT}).`);
console.log(
  `Serving latest build: ${health.artifact} (v${health.version || '?'}, ${health.sizeKb} KB, ${
    health.signed ? 'Mozilla signed' : 'unsigned local build'
  })`,
);
printInstallUrls(PORT);
console.log('The server always serves the newest build in dist/ — just refresh the install page after future builds.');
console.log('');
