// @file tests/web/terminal-layout.test.mjs
// @brief Focused test for the Web terminal's row-preserving density levels.
// Evaluates only the "terminal-layout" block of app.js (no browser, no npm packages needed):
//   node tests/web/terminal-layout.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../src_assets/common/assets/steamshine/app.js', import.meta.url), 'utf8');
const begin = source.indexOf('// BEGIN terminal-layout');
const end = source.indexOf('// END terminal-layout');
assert.ok(begin >= 0 && end > begin, 'terminal-layout block is missing from app.js');
const context = vm.createContext({});
vm.runInContext(`${source.slice(begin, end)}
this.api = { TERMINAL_MIN_ROWS, TERMINAL_MAX_LEVEL, clampTerminalFont, normalizeTerminalPrefs, terminalLayoutForLevel, pickTerminalLevel };`, context);
const api = context.api;
const plain = (value) => JSON.parse(JSON.stringify(value));

// Purpose: the Claude Code workspace-trust screen needs about 24 rows; basis: the reported 13-row phone terminal.
assert.equal(api.TERMINAL_MIN_ROWS, 24);

// Preferences: defaults, clamping, corrupt storage.
assert.deepEqual(plain(api.normalizeTerminalPrefs(null, 12)), { fontSize: 12, keysHidden: false, autoRows: true, fullscreen: false });
assert.equal(api.normalizeTerminalPrefs({ fontSize: 99 }, 12).fontSize, 20);
assert.equal(api.normalizeTerminalPrefs({ fontSize: 1 }, 12).fontSize, 8);
assert.equal(api.normalizeTerminalPrefs('garbage', 13).fontSize, 13);
assert.equal(api.normalizeTerminalPrefs({ autoRows: false }, 12).autoRows, false);
assert.equal(api.normalizeTerminalPrefs({ fullscreen: true }, 12).fullscreen, false, 'full screen must not survive a reload');

// Levels give up chrome monotonically and never raise the font above the user's choice.
const prefs = { fontSize: 13, keysHidden: false, autoRows: true, fullscreen: false };
assert.deepEqual(plain(api.terminalLayoutForLevel(0, prefs)), { fontSize: 13, hideTabs: false, hideKeys: false, minimalHeader: false });
assert.equal(api.terminalLayoutForLevel(1, prefs).fontSize, 10);
assert.equal(api.terminalLayoutForLevel(1, { ...prefs, fontSize: 9 }).fontSize, 9);
assert.equal(api.terminalLayoutForLevel(2, prefs).hideTabs, true);
assert.equal(api.terminalLayoutForLevel(3, prefs).hideKeys, true);
assert.equal(api.terminalLayoutForLevel(4, prefs).minimalHeader, true);
assert.equal(api.terminalLayoutForLevel(5, prefs).fontSize, 8);
assert.equal(api.terminalLayoutForLevel(0, { ...prefs, keysHidden: true }).hideKeys, true, 'a manual Keys-off stays at level 0');

// pickTerminalLevel: first sufficient level; falls back to the maximum; applies the last level evaluated.
const model = (rowsByLevel) => { const calls = []; return { calls, rows: (level) => { calls.push(level); return rowsByLevel[level]; } }; };
let m = model([30, 30, 30, 30, 30, 30]);
assert.equal(api.pickTerminalLevel(m.rows, 24), 0);
assert.deepEqual(m.calls, [0]);
m = model([13, 15, 18, 22, 25, 30]);
assert.equal(api.pickTerminalLevel(m.rows, 24), 4);
assert.deepEqual(m.calls, [0, 1, 2, 3, 4]);
m = model([5, 6, 7, 8, 9, 10]);
assert.equal(api.pickTerminalLevel(m.rows, 24), 5);
assert.equal(m.calls.at(-1), 5, 'the maximum level must be the one left applied');

// Wiring guard: the markup, CSS and PTY resize path the helpers rely on still exist.
for (const needle of ['id="term-font-down"', 'id="term-keys"', 'id="term-full"', "type: 'resize'", 'pickTerminalLevel(rowsAtLevel, TERMINAL_MIN_ROWS)']) {
  assert.ok(source.includes(needle), `app.js lost: ${needle}`);
}
const css = readFileSync(new URL('../../src_assets/common/assets/steamshine/app.css', import.meta.url), 'utf8');
for (const needle of ['data-hide-tabs="true"', 'data-minimal-header="true"', '.terminal-keybar[hidden]', '.terminal-root.terminal-fullscreen']) {
  assert.ok(css.includes(needle), `app.css lost: ${needle}`);
}
console.log('terminal-layout: OK');
