/**
 * Shared helper for printing local-network / Tailscale install URLs.
 */

import os from 'node:os';
import { execFileSync } from 'node:child_process';

function isTailscaleIp(ip) {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isVirtualInterfaceName(name) {
  return /vEthernet|VirtualBox|VMware|Hyper-V|WSL|Docker|Loopback|Npcap|Bluetooth/i.test(name || '');
}

export function collectLocalAddresses() {
  const nets = os.networkInterfaces();
  const lan = [];
  const tailscale = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const net of list || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (net.address.startsWith('169.254.')) continue;
      if (isTailscaleIp(net.address) || /tailscale/i.test(name)) {
        tailscale.push({ name, address: net.address });
      } else {
        lan.push({ name, address: net.address, virtual: isVirtualInterfaceName(name) });
      }
    }
  }
  const realLan = lan.filter((a) => !a.virtual);
  return { lan: realLan.length ? realLan : lan, tailscale };
}

export function getTailscaleDnsName() {
  try {
    const raw = execFileSync('tailscale', ['status', '--json'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const data = JSON.parse(raw);
    const name = data?.Self?.DNSName;
    return typeof name === 'string' && name ? name.replace(/\.$/, '') : '';
  } catch {
    return '';
  }
}

export function buildInstallUrls(port) {
  const { lan, tailscale } = collectLocalAddresses();
  const urls = [];
  const seen = new Set();
  const add = (label, url) => {
    if (seen.has(url)) return;
    seen.add(url);
    urls.push({ label, url });
  };
  for (const a of tailscale) {
    add(`Tailscale (${a.name})`, `http://${a.address}:${port}/`);
  }
  const dns = getTailscaleDnsName();
  if (dns) add('Tailscale MagicDNS', `http://${dns}:${port}/`);
  for (const a of lan) {
    add(`Same Wi-Fi (${a.name})`, `http://${a.address}:${port}/`);
  }
  add('This computer', `http://127.0.0.1:${port}/`);
  return urls;
}

export function printInstallUrls(port, { log = console.log } = {}) {
  const urls = buildInstallUrls(port);
  log('Open one of these on your phone (Firefox for Android):');
  for (const { label, url } of urls) {
    log(`  • ${label}: ${url}`);
  }
}
