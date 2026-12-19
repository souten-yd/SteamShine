/** @file Test terminal rows, resize traffic, and view controls in Chromium with a simulated PTY. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { chromium } from '@playwright/test';

const assets = resolve('src_assets/common/assets/steamshine');
const reports = process.env.STEAMSHINE_BROWSER_REPORT_DIR;
const server = createServer(async (request, response) => {
  try {
    const suffix = request.url.slice('/steamshine/'.length);
    const file = suffix.includes('.') ? resolve(assets, suffix) : resolve(assets, 'index.html');
    if (!file.startsWith(assets + '/')) throw new Error('Invalid asset');
    response.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png' }[extname(file)] || 'application/octet-stream');
    response.end(await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });

/** Expose the xterm instance and replace its WebSocket with one that records resize messages. */
function simulatePty() {
  window.resizes = [];
  let TerminalClass;
  Object.defineProperty(window, 'Terminal', {
    configurable: true,
    get: () => TerminalClass,
    set: (Original) => {
      TerminalClass = class extends Original {
        constructor(options) { super(options); window.term = this; }
      };
    },
  });
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { setTimeout(() => this.onopen?.(), 0); }
    send(raw) {
      const message = JSON.parse(raw);
      if (message.type === 'auth') setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) }), 0);
      if (message.type === 'resize') window.resizes.push({ cols: message.cols, rows: message.rows });
    }
    close() { this.readyState = 3; }
  };
}

/** Open the simulated terminal in one isolated viewport. */
async function openTerminal(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 800, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(simulatePty);
  await page.route('**/api/steamshine/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/steamshine/v1', '');
    const replies = {
      '/setup/status': { configured: true },
      '/session': { username: 'fixture', csrf_token: 'fixture-csrf' },
      '/terminal/status': { ws_port: 47991, sessions: [{ id: 's1', name: 'Session 1', running: true, persistent: true }] },
    };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(replies[path] || {}) });
  });
  await page.goto(`${base}/steamshine/terminal`);
  await page.locator('#term-connection', { hasText: 'Connected' }).waitFor();
  await settle(page);
  return { context, page, errors };
}

/** Wait for pending fit and resize-observer frames. */
const settle = (page) => page.waitForTimeout(250);

/** Read the final layout and recorded geometry. */
const measure = (page) => page.evaluate(() => {
  const root = document.querySelector('#terminal-root');
  const full = document.querySelector('#term-full').getBoundingClientRect();
  return {
    level: Number(root.dataset.densityLevel),
    size: document.querySelector('#term-connection').title,
    last: { cols: window.term.cols, rows: window.term.rows },
    resizes: window.resizes,
    fullVisible: full.left >= 0 && full.right <= innerWidth && full.top >= 0 && full.bottom <= innerHeight,
    overflow: document.documentElement.scrollWidth > innerWidth,
    box: root.getBoundingClientRect().toJSON(),
  };
});

try {
  const results = await Promise.all([[320, 568], [360, 640], [390, 844], [412, 915], [844, 390], [1280, 800]].map(async ([width, height]) => {
    const { context, page, errors } = await openTerminal(width, height);
    const name = `${width}x${height}`;
    const initial = await measure(page);
    if (reports) { await mkdir(reports, { recursive: true }); await page.screenshot({ path: `${reports}/terminal-${name}.png` }); }

    // A keyboard-sized height change must send each distinct final size once.
    await page.evaluate(() => { window.resizes = []; });
    await page.setViewportSize({ width, height: Math.round(height * 0.6) });
    await settle(page);
    const keyboard = await measure(page);
    await page.setViewportSize({ width, height });
    await settle(page);
    const restored = await measure(page);

    await page.locator('#term-full').click();
    await settle(page);
    const full = await measure(page);
    if (reports) await page.screenshot({ path: `${reports}/terminal-${name}-full.png` });
    const exitReachable = await page.evaluate(() => {
      const button = document.querySelector('#term-full');
      const box = button.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
    });
    await page.locator('#term-full').click();
    await settle(page);
    const exited = await measure(page);
    await context.close();
    return { name, initial, keyboard, restored, full, exitReachable, exited, errors };
  }));
  for (const r of results) {
    console.log(`${r.name}: level=${r.initial.level} ${r.initial.size}; keyboard=${r.keyboard.size} sends=${r.keyboard.resizes.length}; restore sends=${r.restored.resizes.length - r.keyboard.resizes.length}; full=${r.full.size}; button=${r.initial.fullVisible}/${r.full.fullVisible}/${r.exitReachable} overflow=${r.initial.overflow}`);
  }
  for (const r of results) {
    assert.deepEqual(r.errors, [], r.name);
    assert.ok(r.keyboard.resizes.length <= 1, `${r.name}: intermediate sizes reached the PTY`);
    assert.ok(r.restored.resizes.length - r.keyboard.resizes.length <= 1, `${r.name}: intermediate sizes reached the PTY`);
    for (const again of [r.restored, r.exited]) {
      assert.equal(again.last.rows, r.initial.last.rows, r.name);
      // xterm rounds its cell width from the previous column count, so the same box may fit one column more or less.
      assert.ok(Math.abs(again.last.cols - r.initial.last.cols) <= 1, `${r.name}: ${again.size} after ${r.initial.size}`);
    }
    assert.ok(r.exitReachable, `${r.name}: full screen cannot be left`);
    assert.equal(r.initial.overflow, false, r.name);
    if (!['320x568', '844x390'].includes(r.name)) assert.ok(r.initial.last.rows >= 24, `${r.name}: ${r.initial.last.rows} rows`);
  }
  console.log('terminal-rows-browser: OK');
} finally {
  await browser.close();
  server.close();
}
