import './isolate-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  softCompactThreshold, compactionShrankEnough, contextWindowFromModelUsage, compactOutcome,
  backoffGrowth, compactionAllowed, buildCompactInstruction, collectToolNames, transcriptPath,
  namesFromTranscript, CompactionStore,
} from '../compaction.js';
import { buildInPlaceCompactArgs, buildCompactArgs } from '../chat-lockdown.js';
import { compactThreshold } from '../chat-handler.js';
import { assertLockdown, resumeId, value } from './lockdown-assert.mjs';
import { tmpDir } from './tmp.mjs';

var ID = '12345678-1234-4234-8234-123456789012';

test('soft line: half the window, never above 300K', () => {
  assert.equal(softCompactThreshold(1000000), 300000);
  assert.equal(softCompactThreshold(200000), 100000);
  assert.equal(softCompactThreshold(400000), 200000);
  assert.equal(softCompactThreshold(undefined), 100000, 'unknown window = the standard one');
  assert.equal(softCompactThreshold(0), 100000);
});

test('soft line sits below the hard line for both window sizes', () => {
  [200000, 1000000].forEach(function (w) {
    assert.ok(softCompactThreshold(w) < compactThreshold(w), 'window ' + w);
  });
  assert.equal(compactThreshold(200000), 150000);
  assert.equal(compactThreshold(1000000), 850000);
});

test('shrink check: post_tokens must be under 0.8 of the soft line', () => {
  assert.equal(compactionShrankEnough(2486, 1000000), true);
  assert.equal(compactionShrankEnough(239999, 1000000), true);
  assert.equal(compactionShrankEnough(240000, 1000000), false);
  assert.equal(compactionShrankEnough(79999, 200000), true);
  assert.equal(compactionShrankEnough(80000, 200000), false);
  assert.equal(compactionShrankEnough(undefined, 200000), false);
});

test('window from modelUsage: the exact model, else the largest reported', () => {
  assert.equal(contextWindowFromModelUsage({ 'claude-haiku-5-5': { contextWindow: 1000000 } }, 'haiku'), 1000000);
  assert.equal(contextWindowFromModelUsage({ a: { contextWindow: 200000 }, b: { contextWindow: 1000000 } }, 'a'), 200000);
  assert.equal(contextWindowFromModelUsage({ a: { contextWindow: 200000 }, b: { contextWindow: 1000000 } }, 'sonnet'), 1000000,
    'a side call on a smaller model never shrinks the window');
  assert.equal(contextWindowFromModelUsage({ a: { contextWindow: 200000 } }, 'sonnet'), 200000);
  assert.equal(contextWindowFromModelUsage({ a: { costUSD: 1 } }, 'a'), null);
  assert.equal(contextWindowFromModelUsage({ a: { contextWindow: 'x' } }, 'a'), null);
  assert.equal(contextWindowFromModelUsage(null, 'a'), null);
});

var STATUS_OK = { type: 'system', subtype: 'status', status: null, compact_result: 'success' };
var BOUNDARY = { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 278615, post_tokens: 1546, duration_ms: 17308 } };

test('compact_boundary parsing: success carries the sizes', () => {
  assert.deepEqual(compactOutcome([{ type: 'system', subtype: 'status', status: 'compacting' }, STATUS_OK, BOUNDARY, { type: 'result', is_error: false }]),
    { ok: true, preTokens: 278615, postTokens: 1546, durationMs: 17308 });
});

test('a failed compaction still ends with a non-error result; the status event is the signal', () => {
  var o = compactOutcome([
    { type: 'system', subtype: 'status', status: 'compacting' },
    { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Not enough messages to compact.' },
    { type: 'result', is_error: false, num_turns: 0, result: 'Not enough messages to compact.' },
  ]);
  assert.equal(o.ok, false);
  assert.match(o.error, /Not enough messages/);
});

test('status success without a compact_boundary event is a failure', () => {
  assert.equal(compactOutcome([STATUS_OK, { type: 'result', is_error: false }]).ok, false);
  assert.equal(compactOutcome([STATUS_OK, { type: 'system', subtype: 'compact_boundary', compact_metadata: {} }]).ok, false);
});

test('no compaction events at all (for example "/compact isn\'t available") is a failure', () => {
  assert.equal(compactOutcome([{ type: 'result', is_error: false, result: "/compact isn't available in this environment." }]).ok, false);
  assert.equal(compactOutcome([]).ok, false);
  assert.equal(compactOutcome(undefined).ok, false);
});

test('backoff: nothing before the soft line, and nothing until the context grows past a failed attempt', () => {
  assert.equal(compactionAllowed(99999, 200000, null), false);
  assert.equal(compactionAllowed(100000, 200000, null), true);
  assert.equal(compactionAllowed(300000, 1000000, null), true);
  assert.equal(compactionAllowed(299999, 1000000, null), false);
  assert.equal(backoffGrowth(200000), 20000);
  assert.equal(backoffGrowth(1000000), 100000);
  assert.equal(compactionAllowed(110000, 200000, { ctx: 105000 }), false, 'a failed attempt just now');
  assert.equal(compactionAllowed(124999, 200000, { ctx: 105000 }), false);
  assert.equal(compactionAllowed(125000, 200000, { ctx: 105000 }), true, 'grown by the step');
});

test('instruction: one line, names what After Effects work needs and the names found', () => {
  var t = buildCompactInstruction(['Comp Hero', 'Ctrl_Void_Main', 'Comp Hero', 'line\nbreak']);
  assert.match(t, /^\/compact /);
  assert.equal(t.indexOf('\n'), -1, 'a newline would end the slash command');
  assert.match(t, /composition and layer names/);
  assert.match(t, /expressions applied, effects added/);
  assert.match(t, /Comp Hero, Ctrl_Void_Main, line break\./);
  assert.equal(t.split('Comp Hero').length - 1, 1, 'deduplicated');
  assert.equal(buildCompactInstruction([]).indexOf('exact names'), -1);
});

test('instruction: the name list is bounded', () => {
  var many = []; for (var i = 0; i < 500; i++) many.push('Layer number ' + i);
  var t = buildCompactInstruction(many);
  assert.ok(t.length < 3000, 'length ' + t.length);
  assert.equal(buildCompactInstruction(['x'.repeat(200)]).indexOf('xxxx'), -1, 'an overlong name is dropped');
});

test('names come from tool_use inputs, never from the model\'s own text', () => {
  var lines = [
    { type: 'user', message: { content: 'rename Secret Layer' } },
    { type: 'assistant', message: { content: [
      { type: 'text', text: 'working on Ghost Comp' },
      { type: 'tool_use', name: 'mcp__gaffer__runJSX', input: { code: 'var c = app.project.item(1); c.layer("Logo Null").property("Opacity"); app.project.item("Comp Hero");' } },
      { type: 'tool_use', name: 'mcp__gaffer__findLayers', input: { compName: 'Nav Precomp', limit: 5 } },
    ] } },
  ].map(function (r) { return JSON.stringify(r); }).join('\n');
  var names = collectToolNames(lines);
  assert.deepEqual(names.slice().sort(), ['Comp Hero', 'Logo Null', 'Nav Precomp', 'Opacity']);
  assert.equal(names.indexOf('Ghost Comp'), -1);
  assert.deepEqual(collectToolNames('not json\n{"type":"assistant"}\n'), []);
});

test('transcript path: the CLI turns every non-alphanumeric of the cwd into a dash', () => {
  assert.equal(transcriptPath('/Users/a b/Library/x', ID, { env: {}, home: '/h' }),
    join('/h', '.claude', 'projects', '-Users-a-b-Library-x', ID + '.jsonl'));
  assert.equal(transcriptPath('/c', ID, { env: { CLAUDE_CONFIG_DIR: '/cfg' }, home: '/h' }),
    join('/cfg', 'projects', '-c', ID + '.jsonl'));
  assert.deepEqual(namesFromTranscript('/c', ID, { env: {}, home: '/h', readFile: function () { throw new Error('gone'); } }), []);
});

test('in-place compaction args: /compact allowed, every other restriction kept, no MCP, prompt not on argv', () => {
  var args = buildInPlaceCompactArgs({ model: 'opus', sessionId: ID, settingsPath: '/x/s.json' });
  assertLockdown(args, { mcp: false, slashCommands: true });
  assert.equal(args.indexOf('--disable-slash-commands'), -1);
  assert.equal(resumeId(args), ID);
  assert.equal(value(args, '--output-format'), 'stream-json');
  assert.ok(args.indexOf('--verbose') !== -1);
  assert.equal(value(args, '--settings'), '/x/s.json');
  assert.equal(args.some(function (a) { return /compact/i.test(a); }), false, 'the instruction travels on stdin');
  assert.throws(function () { buildInPlaceCompactArgs({ model: 'opus', sessionId: 'nope' }); });
  assert.throws(function () { buildInPlaceCompactArgs({ model: '--x', sessionId: ID }); });
});

test('the summarising fallback keeps slash commands disabled', () => {
  assertLockdown(buildCompactArgs({ model: 'opus', sessionId: ID }), { mcp: false });
});

test('CompactionStore: round trip, 0600, garbage ignored, no file means memory only', () => {
  var dir = tmpDir('gaffer-test-compaction-');
  var file = join(dir, 'compaction-state.json');
  var s = new CompactionStore(file);
  s.set('26.0', { abandonedSessionId: ID, compactedSummary: 'we built a logo', failMarkCtx: 123456, bogus: 1 });
  var again = new CompactionStore(file);
  assert.deepEqual(again.get('26.0'), { abandonedSessionId: ID, compactedSummary: 'we built a logo', failMarkCtx: 123456 });
  assert.deepEqual(again.get('other'), {});
  if (process.platform !== 'win32') assert.equal(require_mode(file), 0o600);
  s.set('26.0', {});
  assert.deepEqual(new CompactionStore(file).get('26.0'), {}, 'an empty entry is removed');
  writeFileSync(file, '{"a":{"abandonedSessionId":"not-a-uuid","window":-1},"b":5}');
  assert.deepEqual(new CompactionStore(file).get('a'), {});
  var mem = new CompactionStore(null);
  mem.set('k', { compactedSummary: 'x' });
  assert.equal(mem.get('k').compactedSummary, 'x');
});

function require_mode(f) { return statSync(f).mode & 0o777; }
