// panel/usage-state.js is a plain browser script (ES5, assigns
// window.GafferUsage). Loaded into node:vm like update-state.test.mjs does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (rel) => readFileSync(fileURLToPath(new URL('../../' + rel, import.meta.url)), 'utf8');
const sandbox = { window: {} };
vm.runInNewContext(read('usage-state.js'), sandbox, { filename: 'usage-state.js' });
const U = sandbox.window.GafferUsage;

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 24, 12, 0, 0).getTime(); // a Thursday, local time
const win = (used, left, warn = false) => ({ used, resetsAt: left == null ? null : NOW + left, warn });
const usage = (fiveHour, weekly, extra = {}) => ({ available: true, plan: 'team', extraUsage: false, fetchedAt: NOW - 2 * MIN, fiveHour, weekly, ...extra });
const view = (...a) => U.view(usage(...a), NOW);

test('on pace: both fine, elapsed time and wording', () => {
  const v = view(win(0.42, 2.5 * HOUR), win(0.69, 1.9 * DAY));
  assert.equal(v.label, 'On pace');
  assert.equal(v.message, 'On pace, both limits should last.');
  assert.equal(v.fiveHour.state, 'ok');
  assert.equal(v.fiveHour.elapsed, 0.5);
  assert.equal(v.fiveHour.percent, '42%');
  assert.equal(v.fiveHour.resets, 'in 2h 30m');
  assert.match(v.weekly.resets, /^Sat /);
  assert.equal(v.plan, 'Team');
  assert.equal(v.age, 'Updated 2 min ago');
});

test('too fast: the week runs out before its reset, with the estimated moment', () => {
  // 80% used after 5 of 7 days: 1.25 days left at this pace, so Friday 18:00.
  const v = view(win(0.42, 2.5 * HOUR), win(0.8, 2 * DAY));
  assert.equal(v.weekly.state, 'fast');
  assert.equal(v.fiveHour.state, 'ok');
  assert.equal(v.weekly.runsOutAt, NOW + 1.25 * DAY);
  assert.equal(v.label, 'Runs out Fri');
  assert.match(v.message, /^At this pace, the week runs out around .+ on Friday\.$/);
});

test('too fast: with both running out, the earlier one is named', () => {
  const v = view(win(0.8, 2.5 * HOUR), win(0.8, 2 * DAY));
  assert.match(v.message, /^At this pace, the 5-hour limit runs out around /);
});

test('no early alarm: below half used, a fast start stays grey', () => {
  const v = view(win(0.4, 4.8 * HOUR), win(0.1, 6.9 * DAY));
  assert.equal(v.fiveHour.state, 'ok');
  assert.equal(v.label, 'On pace');
});

test("Claude's own warning turns a half amber even on pace", () => {
  const v = view(win(0.2, 1 * HOUR), win(0.92, 0.1 * DAY, true));
  assert.equal(v.weekly.state, 'fast');
  assert.equal(v.label, 'Weekly 92%');
  assert.equal(v.message, 'Your weekly limit is nearly used up.');
});

test('limit reached: says when chat is back; the later reset wins when both are', () => {
  const one = view(win(1, 130 * MIN), win(0.7, 2 * DAY));
  assert.equal(one.fiveHour.state, 'full');
  assert.equal(one.label, 'Back in 2h 10m');
  assert.equal(one.message, '5-hour limit reached. Chat is back in 2h 10m.');
  const both = view(win(1, 130 * MIN), win(1, 2 * DAY));
  assert.match(both.message, /^Both limits reached\. Chat is back Sat /);
});

test('limit reached with paid extra usage: chat still works, so it is not "back" later', () => {
  const v = view(win(1, 130 * MIN), win(0.7, 2 * DAY), { extraUsage: true });
  assert.equal(v.message, '5-hour limit reached. Resets in 2h 10m.');
});

test('99.6% used never reads as 100%', () => {
  assert.equal(view(win(0.996, HOUR), win(0.1, DAY)).fiveHour.percent, '99%');
});

test('a reset that passed since the last read clears that half', () => {
  const v = view(win(1, -MIN, true), win(0.2, DAY));
  assert.equal(v.fiveHour.used, 0);
  assert.equal(v.fiveHour.state, 'ok');
  assert.equal(v.fiveHour.elapsed, null);
});

test('nothing read, an account without limits, and a single limit', () => {
  assert.equal(U.view(null, NOW).hasData, false);
  assert.equal(U.view(null, NOW).label, 'No usage data');
  assert.equal(U.view({ available: false }, NOW).label, 'No usage limits');
  assert.equal(view(null, win(0.2, DAY)).message, 'On pace, your limit should last.');
});

test('no em-dash in any wording', () => {
  assert.ok(!/['"][^'"\n]*\u2014[^'"\n]*['"]/.test(read('usage-state.js')));
});

const nums = (d) => d.match(/-?\d+(\.\d+)?/g).map(Number);
test('ring: halves fill upward from the bottom, left is the 5-hour limit', () => {
  const p = U.ringPaths(U.MINI, view(win(0.5, 2.5 * HOUR), win(1, DAY)));
  // Left fill starts at the bottom gap and ends level with the centre.
  const l = nums(p.fiveHour.fill);
  assert.ok(l[0] < 14 && l[1] > 20, 'starts bottom left');
  assert.ok(Math.abs(l[7] - 6.5) < 0.01 && Math.abs(l[8] - 14) < 0.01, 'half used ends at 9 o\'clock');
  assert.equal(p.weekly.fill, p.weekly.track, 'a full half covers its track');
  assert.ok(nums(p.weekly.track)[0] > 14, 'right half');
  // The marker sits at 9 o'clock when half the window has passed.
  const m = nums(p.fiveHour.marker);
  assert.ok(Math.abs(m[1] - 14) < 0.01 && m[0] > m[2]);
});

test('ring: no fill at 0%, no marker before the window starts, tracks always', () => {
  const p = U.ringPaths(U.LARGE, view(win(0, null), win(0.1, DAY)));
  assert.equal(p.fiveHour.fill, null);
  assert.equal(p.fiveHour.marker, null);
  assert.ok(p.fiveHour.track);
  const none = U.ringPaths(U.MINI, U.view(null, NOW));
  assert.ok(none.fiveHour.track && none.weekly.track && !none.weekly.fill);
});

test('wiring: loaded before main.js, and main.js asks on connect and handles the answer', () => {
  const html = read('index.html'), main = read('main.js');
  const at = html.indexOf('<script src="usage-state.js"></script>');
  assert.ok(at !== -1 && at < html.indexOf('<script src="main.js"></script>'));
  assert.ok(main.includes("msg.type === 'usage_limits'"));
  assert.ok(/function onBridgeTrusted[\s\S]*?requestUsage\(\)/.test(main));
});

test('limitMessage: names the limit and its reset, never a past one', () => {
  assert.equal(U.limitMessage({ type: 'five_hour', resetsAt: NOW + 130 * 60000 }, NOW),
    '5-hour limit reached. Chat is back in 2h 10m, and you can carry on from here.');
  assert.match(U.limitMessage({ type: 'seven_day', resetsAt: NOW + 3 * DAY }, NOW), /^Weekly limit reached\. Chat is back [A-Z][a-z]{2} /);
  assert.match(U.limitMessage({ type: 'seven_day_opus', resetsAt: null }, NOW), /pick another model/);
  assert.equal(U.limitMessage({ type: null, resetsAt: NOW - 1 }, NOW), 'Usage limit reached. You can carry on from here once it resets.');
});

test('nearLimit: from 90%, once per window, again in the next one', () => {
  const u = (used, resetsAt) => ({ available: true, fetchedAt: NOW, fiveHour: win(0.2, HOUR), weekly: { used, resetsAt, warn: false } });
  assert.equal(U.nearLimit(u(0.89, NOW + HOUR), NOW, null).toasts.length, 0);
  assert.equal(U.nearLimit(u(1, NOW + HOUR), NOW, null).toasts.length, 0, 'a reached limit is not nearly used up');
  const first = U.nearLimit(u(0.9, NOW + HOUR), NOW, null);
  assert.equal(first.toasts.join('|'), 'Weekly limit 90% used. Resets in 1h.');
  assert.equal(U.nearLimit(u(0.95, NOW + HOUR + 2000), NOW, first.seen).toasts.length, 0, 'a reset that moved by seconds');
  assert.equal(U.nearLimit(u(0.92, NOW + 7 * DAY), NOW, first.seen).toasts.length, 1);
  assert.equal(U.nearLimit(null, NOW, first.seen).toasts.length, 0);
});
