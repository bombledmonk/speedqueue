/**
 * Real-Firefox harness (WebDriver BiDi, no extra dependencies).
 *
 * Launches an actual Firefox with the actual extension installed, so tests exercise the real
 * tabs API, real event page, real MAIN/isolated worlds, real media events and real autoplay
 * rules. That is the only way to test "playing in one tab while browsing in another".
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXT_DIR = path.resolve('extension');
export const EXT_ID = 'speedqueue@bombledmonk.github.io';
export const EXT_UUID = '5b1a7c1e-1111-4222-8333-444455556666';
export const EXT_BASE = `moz-extension://${EXT_UUID}/`;
export const ANDROID_UA =
  'Mozilla/5.0 (Android 14; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0';

/**
 * Prefers a private copy of Firefox (see `npm run test:firefox:install`): an installed Firefox
 * that is already open, or has an update pending, will not accept automation.
 */
function findPrivateFirefox() {
  const root = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'),
    'speedqueue-test',
    'firefox',
  );
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .sort()
    .reverse()
    .flatMap((v) => [
      path.join(root, v, 'core', 'firefox.exe'),
      path.join(root, v, 'firefox', 'firefox'),
      path.join(root, v, 'Firefox.app', 'Contents', 'MacOS', 'firefox'),
    ]);
}

export function findFirefox() {
  const candidates = [
    process.env.FIREFOX_BIN,
    ...findPrivateFirefox(),
    'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    '/usr/bin/firefox',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 10000, interval = 100, label = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) {
      const detail = last instanceof Error ? last.message : JSON.stringify(last);
      throw new Error(`Timed out waiting for ${label} (last: ${detail})`);
    }
    await sleep(interval);
  }
}

class Bidi {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined && msg.id !== null) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.type === 'error') p.reject(new Error(`${p.method}: ${msg.error}: ${msg.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer after 30s ${JSON.stringify(params).slice(0, 200)}`));
      }, 30000);
      const done = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject), method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
}

function deserialize(v) {
  if (!v || typeof v !== 'object') return v;
  switch (v.type) {
    case 'undefined':
      return undefined;
    case 'null':
      return null;
    case 'array':
      return v.value.map(deserialize);
    case 'object':
      return Object.fromEntries(v.value.map(([k, val]) => [k, deserialize(val)]));
    default:
      return v.value;
  }
}

export class Tab {
  constructor(fx, context) {
    this.fx = fx;
    this.context = context;
  }

  /** Evaluate a function body in the page. Args and result pass as JSON. */
  async eval(fn, ...args) {
    const src = typeof fn === 'string' ? `() => (${fn})` : fn.toString();
    const res = await this.fx.bidi.send('script.evaluate', {
      expression: `(async () => JSON.stringify(await (${src})(...${JSON.stringify(args)})))()`,
      target: { context: this.context },
      awaitPromise: true,
      userActivation: false,
    });
    if (res.type === 'exception') {
      throw new Error(`page threw: ${res.exceptionDetails.text}`);
    }
    const raw = deserialize(res.result);
    return raw === undefined ? undefined : JSON.parse(raw);
  }

  goto(url, wait = 'complete') {
    return this.fx.bidi.send('browsingContext.navigate', { context: this.context, url, wait });
  }

  url() {
    return this.eval(() => location.href);
  }

  activate() {
    return this.fx.bidi.send('browsingContext.activate', { context: this.context });
  }

  close() {
    return this.fx.bidi.send('browsingContext.close', { context: this.context });
  }

  setViewport(width, height) {
    return this.fx.bidi.send('browsingContext.setViewport', {
      context: this.context,
      viewport: { width, height },
    });
  }

  async screenshot(file) {
    const { data } = await this.fx.bidi.send('browsingContext.captureScreenshot', {
      context: this.context,
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }

  /** Real (trusted) pointer press. */
  async clickAt(x, y, { holdMs = 0 } = {}) {
    const actions = [
      { type: 'pointerMove', x: Math.round(x), y: Math.round(y) },
      { type: 'pointerDown', button: 0 },
      ...(holdMs ? [{ type: 'pause', duration: holdMs }] : []),
      { type: 'pointerUp', button: 0 },
    ];
    await this.fx.bidi.send('input.performActions', {
      context: this.context,
      actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }],
    });
  }

  async click(selector) {
    const p = await this.eval((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
    if (!p) throw new Error(`click: no element for ${selector}`);
    await this.clickAt(p.x, p.y);
  }

  /** Run a function against a host's closed shadow root (BiDi can see those; pages cannot). */
  async inShadow(hostSelector, fn, ...args) {
    const res = await this.fx.bidi.send('script.evaluate', {
      expression: `document.querySelector(${JSON.stringify(hostSelector)})`,
      target: { context: this.context },
      awaitPromise: false,
      serializationOptions: { includeShadowTree: 'all', maxDomDepth: 0 },
    });
    const root = res.result?.value?.shadowRoot;
    if (!root?.sharedId) return null;
    const out = await this.fx.bidi.send('script.callFunction', {
      functionDeclaration: `(root) => JSON.stringify((${fn.toString()})(root, ...${JSON.stringify(args)}) ?? null)`,
      arguments: [{ sharedId: root.sharedId }],
      target: { context: this.context },
      awaitPromise: false,
    });
    if (out.type === 'exception') throw new Error(`shadow threw: ${out.exceptionDetails.text}`);
    return JSON.parse(out.result.value);
  }

  async clickShadow(hostSelector, innerSelector, opts) {
    const p = await this.inShadow(
      hostSelector,
      (root, sel) => {
        const el = root.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      },
      innerSelector,
    );
    if (!p) throw new Error(`clickShadow: ${innerSelector} not visible in ${hostSelector}`);
    await this.clickAt(p.x, p.y, opts);
  }
}

export class Firefox {
  static async launch({
    headless = !process.env.HEADED,
    mobile = true,
    autoplayAllowed = true,
    extDir = EXT_DIR,
    prefs = {},
  } = {}) {
    const bin = findFirefox();
    if (!bin) throw new Error('Firefox not found');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'speedqueue-fx-'));
    const allPrefs = {
      'extensions.webextensions.uuids': JSON.stringify({ [EXT_ID]: EXT_UUID }),
      'browser.shell.checkDefaultBrowser': false,
      'browser.startup.homepage_override.mstone': 'ignore',
      'browser.aboutwelcome.enabled': false,
      'datareporting.policy.dataSubmissionEnabled': false,
      'toolkit.telemetry.enabled': false,
      'app.update.disabledForTesting': true,
      'media.autoplay.default': autoplayAllowed ? 0 : 1,
      // Stock behaviour: a tab opened in the background may not play until it is first looked at.
      'media.block-autoplay-until-in-foreground': true,
      'media.volume_scale': '0.0',
      ...(mobile ? { 'general.useragent.override': ANDROID_UA } : {}),
      ...prefs,
    };
    fs.writeFileSync(
      path.join(profile, 'user.js'),
      Object.entries(allPrefs)
        .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
        .join('\n'),
    );

    const args = [
      '--remote-debugging-port=0',
      '--remote-allow-system-access',
      '--no-remote',
      '--profile',
      profile,
    ];
    if (headless) args.push('--headless');
    const proc = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    });
    const fx = new Firefox();
    fx.proc = proc;
    fx.profile = profile;
    fx.log = [];
    proc.stderr.on('data', (b) => fx.log.push(String(b)));
    proc.stdout.on('data', (b) => fx.log.push(String(b)));
    // The endpoint is also written to the profile, which works even when the Windows launcher
    // process detaches from our stdio.
    const endpoint = await waitFor(
      () => {
        const info = JSON.parse(
          fs.readFileSync(path.join(profile, 'WebDriverBiDiServer.json'), 'utf8'),
        );
        return `ws://${info.ws_host}:${info.ws_port}`;
      },
      { timeout: 45000, label: 'Firefox to start' },
    );
    const ws = new WebSocket(`${endpoint}/session`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('BiDi socket failed')), { once: true });
    });
    fx.bidi = new Bidi(ws);
    await fx.bidi.send('session.new', { capabilities: {} });
    await waitFor(async () => (await fx.tabs()).length > 0, { label: 'first window' });
    await sleep(1500);
    fx.consoleLog = [];
    await fx.bidi.send('session.subscribe', { events: ['log.entryAdded'] });
    fx.bidi.on('log.entryAdded', (p) => fx.consoleLog.push(p));
    if (extDir) {
      await fx.bidi.send('webExtension.install', {
        extensionData: { type: 'path', path: extDir },
      });
    }
    return fx;
  }

  async tabs() {
    const { contexts } = await this.bidi.send('browsingContext.getTree', { maxDepth: 0 });
    return contexts.map((c) => Object.assign(new Tab(this, c.context), { currentUrl: c.url }));
  }

  async newTab(url, { background = false } = {}) {
    const { context } = await this.bidi.send('browsingContext.create', { type: 'tab', background });
    const tab = new Tab(this, context);
    if (url) await tab.goto(url);
    return tab;
  }

  /**
   * Open a tab the way a user does, through the extension page `ext`. (Creating a tab over BiDi
   * waits for the old tab to report itself hidden, which background playback prevents.)
   */
  async openTab(ext, url, { active = true } = {}) {
    const known = new Set((await this.tabs()).map((t) => t.context));
    await ext.eval((u, a) => browser.tabs.create({ url: u, active: a }).then(() => true), url, active);
    const tab = await waitFor(
      async () => (await this.tabs()).find((t) => !known.has(t.context) && t.currentUrl !== 'about:blank'),
      { label: `a tab with ${url}` },
    );
    await waitFor(() => tab.eval(() => document.readyState === 'complete'), { label: `${url} to load` });
    return tab;
  }

  /** Answer matching requests from the test instead of the network. */
  async route(hosts, handler) {
    await this.bidi.send('session.subscribe', { events: ['network.beforeRequestSent'] });
    const patterns = hosts.map((hostname) => ({ type: 'pattern', protocol: 'https', hostname }));
    await this.bidi.send('network.addIntercept', {
      phases: ['beforeRequestSent'],
      urlPatterns: patterns,
    });
    this.bidi.on('network.beforeRequestSent', async (p) => {
      if (!p.isBlocked) return;
      const out = handler(new URL(p.request.url)) || { status: 404, body: '' };
      await this.bidi
        .send('network.provideResponse', {
          request: p.request.request,
          statusCode: out.status || 200,
          reasonPhrase: 'OK',
          headers: [
            {
              name: 'content-type',
              value: { type: 'string', value: out.type || 'text/html; charset=utf-8' },
            },
            ...Object.entries(out.headers || {}).map(([name, value]) => ({
              name,
              value: { type: 'string', value },
            })),
          ],
          body: out.base64
            ? { type: 'base64', value: out.base64 }
            : { type: 'string', value: out.body || '' },
        })
        .catch(() => {});
    });
  }

  async close() {
    await this.bidi?.send('browser.close').catch(() => {});
    const exited = new Promise((r) => this.proc.once('exit', r));
    await Promise.race([exited, sleep(4000)]);
    if (this.proc.exitCode === null) this.proc.kill();
    await sleep(200);
    try {
      fs.rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Profile may still be locked briefly on Windows; it lives in the temp directory anyway.
    }
  }
}
