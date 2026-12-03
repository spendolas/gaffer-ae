import './isolate-env.mjs';
import { noopModelCatalog } from './test-catalog.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { ChatHandler } from '../chat-handler.js';
import { CompactionStore } from '../compaction.js';
import { assertLockdown, value, resumeId } from './lockdown-assert.mjs';
import { tmpDir } from './tmp.mjs';

// Compaction end to end through a real ChatHandler and a fake `claude` child:
// the in-place /compact call, ordering against the next turn, backoff, the
// window the CLI reports, and what survives a failed turn or a restart.

var chatDir = tmpDir('gaffer-test-compactchat-');
process.env.GAFFER_TEST = '1';
process.env.GAFFER_CHAT_DIR = chatDir;

var SID = '99999999-0000-4000-8000-999999999999';
var NEW = '88888888-0000-4000-8000-888888888888';

function fakeChild() {
  var child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { written: '', write(s) { this.written += s; }, end() {} };
  child.kill = function () {};
  return child;
}
function fakeSocket() {
  var sock = { readyState: 1, sent: [], _gafferKey: 'test' };
  sock.send = function (m) { sock.sent.push(JSON.parse(m)); };
  sock.events = function () { return sock.sent.filter(function (m) { return m.type === 'chat_event'; }).map(function (m) { return m.event; }); };
  return sock;
}
function harness(store) {
  var spawns = [];
  var handler = new ChatHandler({
    modelCatalog: noopModelCatalog(),
    findClaudeBinary: async function () { return '/fake/claude'; },
    lastClaudeLookup: function () { return { version: '2.1.304 (Claude Code)', step: 'x' }; },
    detectLockdownSupport: async function () { return { ok: true, missing: [] }; },
    readUserMcpServers: function () { return {}; },
    readUserSettings: function () { return {}; },
    compactionStore: store || null,
    stateKey: 'test',
    spawn: function (bin, args, opts) {
      var child = fakeChild();
      spawns.push({ bin: bin, args: args, opts: opts, child: child });
      return child;
    },
  });
  return { handler: handler, spawns: spawns };
}
function tick() { return new Promise(function (r) { setImmediate(r); }); }
function quiet(fn) {
  var l = console.log, e = console.error;
  console.log = function () {}; console.error = function () {};
  return Promise.resolve().then(fn).finally(function () { console.log = l; console.error = e; });
}
function line(o) { return Buffer.from(JSON.stringify(o) + '\n'); }

// A turn that ends fine at `ctx` tokens, optionally reporting the window.
function finishTurn(spawn, ctx, opts) {
  opts = opts || {};
  spawn.child.stdout.emit('data', line({ type: 'assistant', message: { usage: { input_tokens: 1, cache_read_input_tokens: ctx - 1, cache_creation_input_tokens: 0 }, content: [] } }));
  var result = { type: 'result', subtype: 'success', session_id: opts.sessionId || SID, result: 'ok', usage: {} };
  if (opts.window) result.modelUsage = { 'claude-sonnet-5-5': { contextWindow: opts.window } };
  spawn.child.stdout.emit('data', line(result));
  spawn.child.emit('close', 0);
}
function compactSuccess(spawn, pre, post) {
  spawn.child.stdout.emit('data', line({ type: 'system', subtype: 'status', status: 'compacting' }));
  spawn.child.stdout.emit('data', line({ type: 'system', subtype: 'status', status: null, compact_result: 'success' }));
  spawn.child.stdout.emit('data', line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: pre, post_tokens: post, duration_ms: 1 } }));
  spawn.child.stdout.emit('data', line({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: SID, result: '' }));
  spawn.child.emit('close', 0);
}
function compactFailure(spawn) {
  spawn.child.stdout.emit('data', line({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Not enough messages to compact.' }));
  spawn.child.stdout.emit('data', line({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: SID, result: 'Not enough messages to compact.' }));
  spawn.child.emit('close', 0);
}
function isCompactCall(s) { return /^\/compact /.test(s.child.stdin.written); }

// One turn on a 1M window ending at `ctx`; returns the harness after the gate ran.
async function turnAt(h, sock, ctx, extra) {
  var before = h.spawns.length;
  await h.handler.handleChat(Object.assign({ message: 'm', model: 'sonnet', sessionId: SID }, extra || {}), sock);
  // a 1M window unless the test says otherwise (the test catalog guesses 200K)
  finishTurn(h.spawns[before], ctx, Object.assign({ window: 1000000 }, extra && extra.finish));
  await tick();
}

test('in place: a session past the soft line is /compact-ed on the same session id, restrictions kept', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    assert.equal(h.spawns.length, 2, 'one compaction call');
    var c = h.spawns[1];
    assertLockdown(c.args, { mcp: false, slashCommands: true });
    assert.equal(resumeId(c.args), SID);
    assert.match(c.child.stdin.written, /^\/compact Keep: every decision/);
    assert.equal(c.opts.cwd, join(chatDir, 'chat-cwd'));
    assert.equal(c.opts.windowsHide, true);
    assert.deepEqual(sock.events(), ['compacting']);
    compactSuccess(c, 320000, 2500);
    await tick();
  });
  assert.deepEqual(sock.events(), ['compacting', 'compacted']);
  var done = sock.sent.filter(function (m) { return m.event === 'compacted'; })[0];
  assert.equal('sessionId' in done, false, 'the panel keeps its session id');
  assert.equal(h.handler.sessionId, SID, 'same session');
  assert.equal(h.handler._abandonedSessionId, null);
  assert.equal(h.handler.lastContextTokens, 2500, 'the new size is recorded at once');
});

test('below the soft line nothing is compacted', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () { await turnAt(h, sock, 299000); });
  assert.equal(h.spawns.length, 1);
});

test('F2: a message sent while compaction runs waits for it, then resumes the same session', async () => {
  var h = harness(), sock = fakeSocket();
  var second;
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    assert.equal(h.spawns.length, 2);
    second = h.handler.handleChat({ message: 'second', model: 'sonnet', sessionId: SID }, sock);
    await tick(); await tick();
    assert.equal(h.spawns.length, 2, 'no turn spawns while the compaction runs');
    compactSuccess(h.spawns[1], 320000, 2500);
    await second;
  });
  assert.equal(h.spawns.length, 3);
  assert.equal(resumeId(h.spawns[2].args), SID);
  assert.equal(h.spawns[2].child.stdin.written, 'second');
});

test('F2: a newer message supersedes the waiting one; only one turn spawns', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    var a = h.handler.handleChat({ message: 'first-waiting', model: 'sonnet', sessionId: SID }, sock);
    await tick();
    var b = h.handler.handleChat({ message: 'newer', model: 'sonnet', sessionId: SID }, sock);
    await tick();
    compactSuccess(h.spawns[1], 320000, 2500);
    await Promise.all([a, b]);
  });
  var turns = h.spawns.slice(2);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].child.stdin.written, 'newer');
});

test('F4: a failed compaction is not retried every turn, only after the context has grown', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    compactFailure(h.spawns[1]);
    await tick();
    assert.deepEqual(sock.events(), ['compacting', 'compact_failed']);
    await turnAt(h, sock, 330000);
    assert.equal(h.spawns.length, 3, 'only the turn, no second compaction call');
    await turnAt(h, sock, 390000);
    assert.equal(h.spawns.length, 4, 'still inside the backoff');
    await turnAt(h, sock, 420000);
    assert.equal(h.spawns.length, 6, 'grown past the step: one more attempt');
    assert.ok(isCompactCall(h.spawns[5]));
  });
});

test('F4: a compaction that exits non-zero backs off too', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    h.spawns[1].child.emit('close', 1);
    await tick();
    await turnAt(h, sock, 330000);
  });
  assert.equal(h.spawns.length, 3);
});

test('a compaction that reports success but leaves the next request big backs off (measured on Haiku)', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    compactSuccess(h.spawns[1], 320000, 2500);
    await tick();
    await turnAt(h, sock, 322000); // the next turn is as big as before
    assert.equal(h.spawns.length, 3, 'no immediate second compaction');
    await turnAt(h, sock, 340000);
    assert.equal(h.spawns.length, 4);
  });
});

test('a compaction that barely shrinks counts as ineffective', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 320000);
    compactSuccess(h.spawns[1], 320000, 290000);
    await tick();
    assert.deepEqual(sock.events(), ['compacting', 'compact_failed']);
    await turnAt(h, sock, 330000);
  });
  assert.equal(h.spawns.length, 3);
});

test('F5: the window the CLI reports overrides the catalog guess (200K under a 1M catalog entry)', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    // 120K: far below the 1M guess's 300K line, but past a real 200K window's 100K line
    await turnAt(h, sock, 120000, { finish: { window: 200000 } });
    assert.equal(h.handler._lastWindow, 200000);
    assert.equal(h.spawns.length, 2, 'compacts at the real window\'s soft line');
    assert.ok(isCompactCall(h.spawns[1]));
  });
});

test('F5: a 1M window reported by the CLI keeps the 300K soft line', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () { await turnAt(h, sock, 150000, { finish: { window: 1000000 } }); });
  assert.equal(h.spawns.length, 1);
  assert.equal(h.handler._lastWindow, 1000000);
});

test('F5: the observed window is dropped when the model changes', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 10000, { finish: { window: 200000 } });
    assert.equal(h.handler._lastWindow, 200000);
    await h.handler.handleChat({ message: 'm', model: 'opus', sessionId: SID }, sock);
    assert.notEqual(h.handler._lastWindow, 200000, 'the guess applies until the new model reports');
  });
});

// ---- The summarise-and-restart fallback -----------------------------------

async function intoFallback(h, sock, ctx) {
  // a turn past the hard line, then the in-place call fails: the fallback summariser runs
  await turnAt(h, sock, ctx);
  compactFailure(h.spawns[1]);
  await tick();
  assert.equal(h.spawns.length, 3, 'the summariser started');
  var summ = h.spawns[2];
  assert.equal(summ.args.indexOf('--disable-slash-commands') !== -1, true, 'the summariser keeps slash commands disabled');
  assert.equal(isCompactCall(summ), false);
  summ.child.stdout.emit('data', Buffer.from('SUMMARY: logo comp'));
  summ.child.emit('close', 0);
  await tick();
}

test('fallback: past the hard line a failed /compact falls back to summarise-and-restart', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () { await intoFallback(h, sock, 870000); });
  assert.equal(h.handler.sessionId, null);
  assert.equal(h.handler._abandonedSessionId, SID);
  assert.equal(h.handler.compactedSummary, 'SUMMARY: logo comp');
  var ev = sock.sent.filter(function (m) { return m.event === 'compacted'; })[0];
  assert.equal(ev.sessionId, null, 'only this path tells the panel to drop its id');
});

test('F1: a first post-compaction turn that fails keeps the summary for the next one', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await intoFallback(h, sock, 870000);
    await h.handler.handleChat({ message: 't2', model: 'sonnet', sessionId: SID }, sock);
    var t2 = h.spawns[3];
    assert.equal(resumeId(t2.args), null);
    assert.match(value(t2.args, '--append-system-prompt'), /SUMMARY: logo comp/);
    t2.child.stderr.emit('data', Buffer.from('API Error: 529 overloaded'));
    t2.child.emit('close', 1);
    await tick();
    await h.handler.handleChat({ message: 't3', model: 'sonnet', sessionId: null }, sock);
    var t3 = h.spawns[4];
    assert.equal(resumeId(t3.args), null, 'the abandoned session is still refused');
    assert.match(value(t3.args, '--append-system-prompt'), /SUMMARY: logo comp/, 'the summary is carried again');
  });
});

test('F1: Stop on the first post-compaction turn keeps the summary', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await intoFallback(h, sock, 870000);
    await h.handler.handleChat({ message: 't2', model: 'sonnet', sessionId: SID }, sock);
    h.handler.cancel();
    await h.handler.handleChat({ message: 't3', model: 'sonnet' }, sock);
    var t3 = h.spawns[h.spawns.length - 1];
    assert.match(value(t3.args, '--append-system-prompt'), /SUMMARY: logo comp/);
    assert.equal(resumeId(t3.args), null);
  });
});

test('F1: the summary is dropped once a turn has produced the new session', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await intoFallback(h, sock, 870000);
    await h.handler.handleChat({ message: 't2', model: 'sonnet', sessionId: SID }, sock);
    finishTurn(h.spawns[3], 5000, { sessionId: NEW });
    await tick();
    assert.equal(h.handler.compactedSummary, null);
    assert.equal(h.handler._abandonedSessionId, null);
    assert.equal(h.handler.sessionId, NEW);
    await h.handler.handleChat({ message: 't3', model: 'sonnet', sessionId: NEW }, sock);
    assert.equal(resumeId(h.spawns[4].args), NEW);
    assert.equal(h.spawns[4].args.indexOf('--append-system-prompt'), -1, 'a resumed session carries no summary');
  });
});

test('F3: after a daemon restart the abandoned session is refused and the summary still carried', async () => {
  var dir = tmpDir('gaffer-test-compactstore-');
  var file = join(dir, 'compaction-state.json');
  var h = harness(new CompactionStore(file)), sock = fakeSocket();
  await quiet(async function () { await intoFallback(h, sock, 870000); });
  // a new daemon: new handler, same state file; the panel echoes the old id
  var h2 = harness(new CompactionStore(file));
  await quiet(async function () {
    await h2.handler.handleChat({ message: 'after restart', model: 'sonnet', sessionId: SID }, fakeSocket());
  });
  var t = h2.spawns[0];
  assert.equal(resumeId(t.args), null, 'the huge session is not resumed');
  assert.match(value(t.args, '--append-system-prompt'), /SUMMARY: logo comp/);
});

test('F3: Clear chat drops a pending summary and its persisted copy', async () => {
  var dir = tmpDir('gaffer-test-compactstore-');
  var file = join(dir, 'compaction-state.json');
  var h = harness(new CompactionStore(file)), sock = fakeSocket();
  await quiet(async function () {
    await intoFallback(h, sock, 870000);
    await h.handler.handleChat({ message: 'fresh', model: 'sonnet', newConversation: true }, sock);
  });
  assert.equal(value(h.spawns[3].args, '--append-system-prompt').indexOf('SUMMARY'), -1);
  assert.deepEqual(new CompactionStore(file).get('test'), {});
});

test('no fallback below the hard line: the failure is reported and the session keeps going', async () => {
  var h = harness(), sock = fakeSocket();
  await quiet(async function () {
    await turnAt(h, sock, 400000);
    compactFailure(h.spawns[1]);
    await tick();
  });
  assert.equal(h.spawns.length, 2, 'no summariser');
  assert.equal(h.handler.sessionId, SID);
});
