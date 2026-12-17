/**
 * Lightweight LAN / Tailscale installer server for SpeedQueue.
 *
 * Always serves the newest SpeedQueue build in dist/ (no restart needed after rebuilding):
 *   GET /                 -> Mobile-friendly install page with version/signing info
 *   GET /speedqueue.xpi   -> Latest XPI with application/x-xpinstall (Firefox direct install prompt)
 *   GET /download.xpi     -> Same XPI as a file download (Content-Disposition: attachment)
 *   GET /health           -> JSON status for scripts/ensure-server.js and build checks
 *
 * Usage: npm run serve  (or node scripts/serve-xpi.js [path-to-artifact])
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printInstallUrls } from './local-urls.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const MANIFEST_PATH = path.join(ROOT, 'extension', 'manifest.json');
const PORT = Number(process.env.PORT || 8787);
const explicitArtifactArg = process.argv[2] ? path.resolve(process.argv[2]) : null;

function readManifestVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : '';
  } catch {
    return '';
  }
}

function versionFromFileName(fileName) {
  const m = String(fileName || '').match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return m ? m[1] : '';
}

function isSignedBuffer(buf) {
  return (
    buf.includes(Buffer.from('META-INF/mozilla.rsa')) ||
    buf.includes(Buffer.from('META-INF/cose.sig'))
  );
}

/**
 * Resolve the latest SpeedQueue artifact. Prefers the newest mtime among
 * dist/speedqueue*.xpi|zip; ties prefer .xpi (the build copies zip -> xpi).
 */
function resolveArtifactPath() {
  if (explicitArtifactArg) {
    return fs.existsSync(explicitArtifactArg) ? explicitArtifactArg : null;
  }
  if (!fs.existsSync(DIST_DIR)) return null;

  const candidates = fs
    .readdirSync(DIST_DIR)
    .filter((f) => /^speedqueue.*\.(xpi|zip)$/i.test(f))
    .map((f) => {
      const full = path.join(DIST_DIR, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) return null;
        return { full, name: f, mtimeMs: st.mtimeMs, isXpi: /\.xpi$/i.test(f) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || Number(b.isXpi) - Number(a.isXpi));

  return candidates[0]?.full || null;
}

function getArtifactInfo() {
  const fullPath = resolveArtifactPath();
  if (!fullPath) return null;
  try {
    const stat = fs.statSync(fullPath);
    const data = fs.readFileSync(fullPath);
    const fileName = path.basename(fullPath);
    const version = readManifestVersion() || versionFromFileName(fileName);
    return {
      fullPath,
      fileName,
      version,
      size: stat.size,
      sizeKb: Math.max(1, Math.round(stat.size / 1024)),
      mtimeMs: stat.mtimeMs,
      updatedAt: stat.mtime.toISOString(),
      signed: isSignedBuffer(data),
    };
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderInstallPage(info) {
  if (!info) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SpeedQueue</title></head><body style="background:#0b0b13;color:#f8fafc;font-family:system-ui,sans-serif;padding:24px"><h1>SpeedQueue</h1><p>No build found in <code>dist/</code>. Run <code>npm run build</code> on your computer, then refresh this page.</p></body></html>`;
  }
  const versionLabel = info.version ? `v${escapeHtml(info.version)}` : 'dev build';
  const signedLabel = info.signed
    ? '<span style="color:#86efac">Signed by Mozilla</span>'
    : '<span style="color:#fbbf24">Unsigned local build</span>';
  const updated = new Date(info.mtimeMs).toLocaleString();

  const signedSteps = `
      <li>Open this link inside <strong>Firefox for Android</strong> and tap <strong>Install Directly in Firefox</strong>.</li>
      <li>If Firefox downloads the file instead of prompting to install: open Firefox <strong>Settings &rarr; About Firefox</strong>, tap the Firefox logo <strong>5 times</strong> (enables Debug menu), then go to <strong>Settings &rarr; Install extension from file</strong> and pick <code>${escapeHtml(info.fileName)}</code>.</li>
      <li>Open <strong>Menu (&#8942;) &rarr; Extensions &rarr; SpeedQueue</strong> and tap <strong>Allow</strong> if prompted for site access.</li>`;

  const unsignedSteps = `
      <li><strong>This build is not signed by Mozilla.</strong> Stable Firefox for Android requires AMO signing before it will install an XPI.</li>
      <li>For local testing, open this link in <strong>Firefox Nightly / Beta / Developer Edition / Iceraven</strong> and tap <strong>Install Directly in Firefox</strong> — or enable the Debug menu (Settings &rarr; About Firefox &rarr; tap logo 5&times;) and use <strong>Settings &rarr; Install extension from file</strong>.</li>
      <li>On stable Firefox for Android, upload <code>dist/speedqueue_play_next_queue_speed_control-${escapeHtml(info.version || 'VERSION')}.zip</code> to AMO to get a signed XPI (a signed build placed in <code>dist/</code> will be served here automatically).</li>
      <li>After installing: open <strong>Menu (&#8942;) &rarr; Extensions &rarr; SpeedQueue</strong> and tap <strong>Allow</strong> if prompted for site access.</li>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Cache-Control" content="no-store" />
  <title>Install SpeedQueue ${versionLabel}</title>
  <style>
    body {
      margin: 0; padding: 24px 16px;
      background: #0b0b13; color: #f8fafc;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
      display: flex; justify-content: center;
    }
    .card {
      width: 100%; max-width: 440px;
      background: #141423; border: 1px solid rgba(167,139,250,0.35);
      border-radius: 20px; padding: 24px 20px;
      box-shadow: 0 20px 50px rgba(0,0,0,0.5);
    }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .sub { color: #94a3b8; font-size: 14px; margin-bottom: 6px; line-height: 1.45; }
    .meta { color: #94a3b8; font-size: 12px; margin-bottom: 18px; line-height: 1.45; }
    .badge {
      display: inline-block; font-size: 11px; font-weight: 800; padding: 3px 8px;
      border-radius: 999px; margin-bottom: 14px; border: 1px solid rgba(255,255,255,0.14);
      background: rgba(255,255,255,0.06);
    }
    .btn {
      display: block; text-align: center; text-decoration: none;
      background: linear-gradient(135deg, #7c3aed, #ec4899);
      color: #fff; font-weight: 800; font-size: 16px;
      padding: 15px 18px; border-radius: 14px; margin-bottom: 12px;
    }
    .btn-sec {
      display: block; text-align: center; text-decoration: none;
      background: #1e1e34; border: 1px solid rgba(255,255,255,0.12);
      color: #e2e8f0; font-weight: 700; font-size: 14px;
      padding: 12px 16px; border-radius: 12px; margin-bottom: 18px;
    }
    ol { padding-left: 20px; color: #cbd5e1; font-size: 14px; line-height: 1.55; margin: 0; }
    li { margin-bottom: 8px; }
    code { background: #1e1e34; padding: 2px 6px; border-radius: 6px; font-size: 12.5px; word-break: break-all; }
    .refresh { color: #a78bfa; font-size: 12.5px; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>SpeedQueue ${versionLabel}</h1>
    <div class="sub">${escapeHtml(info.fileName)} &bull; ${info.sizeKb} KB &bull; ${signedLabel}</div>
    <div class="meta">Built: ${escapeHtml(updated)}<br />This page always serves the newest build in <code>dist/</code> — rebuild on your computer, then refresh this page.</div>
    <span class="badge">${info.signed ? 'Mozilla Signed' : 'Local Build'}</span>
    <a class="btn" href="/speedqueue.xpi">Install Directly in Firefox</a>
    <a class="btn-sec" href="/download.xpi">Download .xpi File</a>
    <ol>
      ${info.signed ? signedSteps : unsignedSteps}
    </ol>
    <div class="refresh">Latest artifact changes automatically after each build; no server restart needed.</div>
  </div>
</body>
</html>`;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/health' || urlPath === '/api/status') {
    const info = getArtifactInfo();
    if (!info) {
      sendJson(res, 503, { ok: false, error: 'No SpeedQueue build found in dist/' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      port: PORT,
      artifact: info.fileName,
      version: info.version,
      size: info.size,
      sizeKb: info.sizeKb,
      mtimeMs: info.mtimeMs,
      updatedAt: info.updatedAt,
      signed: info.signed,
    });
    return;
  }

  if (urlPath === '/' || urlPath === '/index.html') {
    const html = renderInstallPage(getArtifactInfo());
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
    });
    res.end(html);
    return;
  }

  if (urlPath === '/speedqueue.xpi' || urlPath === '/download.xpi') {
    const info = getArtifactInfo();
    if (!info) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('No SpeedQueue build found in dist/. Run `npm run build` on your computer.');
      return;
    }
    let data;
    try {
      data = fs.readFileSync(info.fullPath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Build artifact is no longer available.');
      return;
    }
    const headers = {
      'Content-Type': 'application/x-xpinstall',
      'Content-Length': String(data.length),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
    };
    if (urlPath === '/download.xpi') {
      headers['Content-Disposition'] = `attachment; filename="${info.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`;
    }
    res.writeHead(200, headers);
    res.end(data);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('Not found');
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Is the installer server already running?`);
    console.error(`Check: http://127.0.0.1:${PORT}/health  (or stop the existing process / set PORT=...)`);
  } else {
    console.error('Installer server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const info = getArtifactInfo();
  console.log(`SpeedQueue local installer server running on port ${PORT} (pid ${process.pid})`);
  if (info) {
    console.log(
      `Serving latest build: ${info.fileName} (v${info.version || '?'}, ${info.sizeKb} KB, ${info.signed ? 'Mozilla signed' : 'unsigned local build'})`,
    );
  } else {
    console.log('No SpeedQueue build found yet in dist/ — run `npm run build` on your computer.');
  }
  printInstallUrls(PORT, { log: (line) => console.log(line) });
});
