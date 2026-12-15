/**
 * Lightweight LAN / Tailscale HTTP server to install SpeedQueue .xpi directly from an Android phone.
 * Serves:
 *   GET /                 -> Mobile-friendly install page
 *   GET /speedqueue.xpi   -> Signed (or unsigned) XPI with application/x-xpinstall (direct Firefox install prompt)
 *   GET /download.xpi     -> Forces file download (Content-Disposition: attachment)
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PORT || 8787);
const xpiArg = process.argv[2];
const xpiPath = path.resolve(xpiArg || 'dist/speedqueue-signed.xpi');

if (!fs.existsSync(xpiPath)) {
  console.error(`XPI file not found: ${xpiPath}`);
  process.exit(1);
}

const fileName = path.basename(xpiPath);
const fileSizeKb = Math.max(1, Math.round(fs.statSync(xpiPath).size / 1024));

function getLocalAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        addrs.push({ name, address: net.address });
      }
    }
  }
  return addrs;
}

const htmlPage = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Install SpeedQueue</title>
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
    .sub { color: #94a3b8; font-size: 14px; margin-bottom: 20px; }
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
    code { background: #1e1e34; padding: 2px 6px; border-radius: 6px; font-size: 12.5px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>SpeedQueue</h1>
    <div class="sub">${fileName} &bull; ${fileSizeKb} KB &bull; Mozilla Signed</div>
    <a class="btn" href="/speedqueue.xpi">Install Directly in Firefox</a>
    <a class="btn-sec" href="/download.xpi">Download .xpi File</a>
    <ol>
      <li>Open this link inside <strong>Firefox for Android</strong> and tap <strong>Install Directly in Firefox</strong>.</li>
      <li>If Firefox downloads the file instead of prompting to install: open Firefox <strong>Settings &rarr; About Firefox</strong>, tap the Firefox logo <strong>5 times</strong> (enables Debug menu), then go to <strong>Settings &rarr; Install extension from file</strong> and pick <code>${fileName}</code>.</li>
      <li>Open <strong>Menu (&#8942;) &rarr; Extensions &rarr; SpeedQueue</strong> and tap <strong>Allow</strong> if prompted for site access.</li>
    </ol>
  </div>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(htmlPage);
    return;
  }
  if (urlPath === '/speedqueue.xpi' || urlPath === '/download.xpi') {
    const data = fs.readFileSync(xpiPath);
    const headers = {
      'Content-Type': 'application/x-xpinstall',
      'Content-Length': String(data.length),
      'Cache-Control': 'no-store',
    };
    if (urlPath === '/download.xpi') {
      headers['Content-Disposition'] = `attachment; filename="${fileName}"`;
    }
    res.writeHead(200, headers);
    res.end(data);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Serving ${xpiPath} on port ${PORT}:`);
  for (const a of getLocalAddresses()) {
    console.log(`  [${a.name}] http://${a.address}:${PORT}/`);
  }
});
