import './isolate-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseUsage, createUsageReader } from '../usage-limits.js';
import { buildUsageArgs } from '../chat-lockdown.js';
import { validateClientMessage } from '../bridge-messages.js';

// The shape Claude Code 2.1.304 answers with, trimmed to what matters plus the
// kinds of fields that must not leave the daemon.
const answer = (over = {}) => ({
  session: { total_cost_usd: 0 },
  subscription_type: 'pro',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 5, resets_at: '2026-12-24T23:50:00+00:00', used_dollars: 12 },
    seven_day: { utilization: 91, resets_at: '2026-12-30T04:00:00+00:00' },
    extra_usage: { is_enabled: false, spend_limit_reached: false },
    limits: [{ kind: 'session', severity: 'normal' }, { kind: 'weekly_all', severity: 'critical' }],
    spend: { used: { amount_minor: 4200 } },
    ...over,
  },
  behaviors: null,
});

test('parseUsage: only the shown fields leave, as fractions and milliseconds', () => {
  assert.deepEqual(parseUsage(answer(), 1000), {
    available: true, plan: 'pro', extraUsage: false, fetchedAt: 1000,
    fiveHour: { used: 0.05, resetsAt: Date.parse('2026-12-24T23:50:00Z'), warn: false },
    weekly: { used: 0.91, resetsAt: Date.parse('2026-12-30T04:00:00Z'), warn: true },
  });
});

test('parseUsage: API key accounts, failed reads and odd shapes', () => {
  assert.equal(parseUsage({ rate_limits_available: false, rate_limits: null, subscription_type: null }, 1).available, false);
  assert.equal(parseUsage({ rate_limits_available: true, rate_limits: null }, 1), null, 'a plan without numbers is a failed read');
  for (const bad of [null, 'x', {}, answer({ five_hour: null, seven_day: { utilization: 'lots' } })]) assert.equal(parseUsage(bad, 1), null);
  const v = parseUsage(answer({ five_hour: { utilization: 140, resets_at: null }, limits: 'no' }), 1);
  assert.deepEqual(v.fiveHour, { used: 1, resetsAt: null, warn: false });
  assert.equal(parseUsage(answer({ extra_usage: { is_enabled: true, spend_limit_reached: true } }), 1).extraUsage, false);
});

test('buildUsageArgs: every chat restriction, no permission bypass', () => {
  const a = buildUsageArgs({ settingsPath: '/s.json' });
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.equal(a[a.indexOf('--setting-sources') + 1], '');
  for (const f of ['--strict-mcp-config', '--disable-slash-commands']) assert.ok(a.includes(f), f);
  assert.ok(!a.includes('--dangerously-skip-permissions'));
  assert.deepEqual(a.slice(-2), ['--settings', '/s.json']);
});

test('the panel may ask with a bare usage_limits message', () => {
  assert.deepEqual(validateClientMessage({ type: 'usage_limits', extra: 1 }).msg, { type: 'usage_limits' });
});

// A fake claude: answers the control request (in two chunks), then exits.
function harness(opts = {}) {
  const h = { spawned: 0, written: [], timers: [], clock: 0, reply: opts.reply || (() => answer()) };
  h.reader = createUsageReader({
    findClaudeBinary: async () => '/fake/claude',
    env: () => ({}),
    readUserSettings: () => ({}),
    detectLockdownSupport: async () => ({ ok: opts.supported !== false }),
    timeoutMs: opts.timeoutMs || 1000,
    now: () => h.clock,
    setTimer: (fn, ms) => { h.timers.push({ fn, ms }); },
    spawn: () => {
      h.spawned++;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        write: (s) => {
          h.written.push(JSON.parse(s));
          if (opts.silent) return;
          const body = h.reply();
          const line = 'not json\n' + JSON.stringify({ type: 'control_response', response: body
            ? { subtype: 'success', request_id: 'gaffer-usage', response: body }
            : { subtype: 'error', request_id: 'gaffer-usage', error: 'unknown subtype' } }) + '\n';
          setImmediate(() => { child.stdout.emit('data', line.slice(0, 30)); child.stdout.emit('data', line.slice(30)); });
        },
        end: () => setImmediate(() => child.emit('close', 0)),
      });
      child.kill = () => { h.killed = true; child.emit('close', null); };
      return child;
    },
  });
  return h;
}

test('reader: one control request and no user message; concurrent reads share it', async () => {
  const h = harness();
  const [a, b] = await Promise.all([h.reader.read(), h.reader.read({ force: true })]);
  assert.equal(a.weekly.used, 0.91);
  assert.equal(a, b);
  assert.equal(h.spawned, 1);
  assert.deepEqual(h.written.map((m) => [m.type, m.request]), [['control_request', { subtype: 'get_usage', skip_behaviors: true }]]);
});

test('reader: a young answer is reused, an old one or force reads again', async () => {
  const h = harness();
  await h.reader.read();
  h.clock = 59000; await h.reader.read();
  assert.equal(h.spawned, 1);
  await h.reader.read({ force: true });
  assert.equal(h.spawned, 2);
  h.clock += 61000; await h.reader.read();
  assert.equal(h.spawned, 3);
});

test('reader: an older CLI (error answer), no answer, or missing restrictions give null', async () => {
  assert.equal(await harness({ reply: () => null }).reader.read(), null);
  assert.equal(await harness({ silent: true, timeoutMs: 20 }).reader.read(), null);
  const h = harness({ supported: false });
  assert.equal(await h.reader.read(), null);
  assert.equal(h.spawned, 0, 'never started without the restrictions');
});

test('reader: an answer from before a sign-in or sign-out is dropped', async () => {
  const h = harness();
  const old = h.reader.read();
  h.reader.invalidate();
  assert.equal(await old, null);
  assert.ok(await h.reader.read());
  assert.equal(h.spawned, 2);
});

test("age: the server's own timestamp counts, never a future one", () => {
  const at = (iso) => parseUsage(answer({ seven_day_breakdown: { as_of: iso } }), 100000).fetchedAt;
  assert.equal(at('1970-01-01T00:00:40Z'), 40000);
  assert.equal(at('1970-01-01T01:00:00Z'), 100000);
  assert.equal(at('soon'), 100000);
});

test('after a turn: an answer from before the turn ended is read once more, when the CLI asks again', async () => {
  let asOf = '1970-01-01T00:01:10Z';
  const h = harness({ reply: () => answer({ seven_day_breakdown: { as_of: asOf } }) });
  h.clock = 100000;
  const got = [];
  await h.reader.readAfterTurn((u) => got.push(u.fetchedAt));
  assert.deepEqual(got, [70000]);
  assert.deepEqual(h.timers.map((t) => t.ms), [32000]);
  h.clock = 132000; asOf = '1970-01-01T00:02:12Z';
  h.timers[0].fn();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(got, [70000, 132000]);
  assert.equal(h.timers.length, 1, 'one follow-up only');
});

test('after a turn: a fresh answer needs no second read', async () => {
  const h = harness();
  await h.reader.readAfterTurn(() => {});
  assert.equal(h.timers.length, 0);
});
