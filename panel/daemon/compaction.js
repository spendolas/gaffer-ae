// In-place conversation compaction: the pure parts.
//
// A long chat is shrunk with the CLI's own `/compact`, run as a turn of its own
// on the same session (`claude -p --resume=<id>`, prompt `/compact <instruction>`
// on stdin). The session id stays the same and the shrunk history lives in the
// CLI's transcript, so a failed or stopped turn, a Stop press or a daemon
// restart cannot lose it. Verified on Claude Code 2.1.304: a 278K-token Sonnet
// session came back at 1.5K tokens (compact_boundary.post_tokens) with the same
// session id, and the next turn answered from the summary.
//
// Facts the code below relies on (all measured, none documented by the CLI):
//   - a failed compaction still exits 0 and ends with `result.is_error: false`;
//     the only signal is the `system/status` event with `compact_result: "failed"`
//     and a `compact_error` text ("Not enough messages to compact." for a
//     session with a single huge message)
//   - success is `system/status {compact_result: "success"}` followed by
//     `system/compact_boundary {compact_metadata: {pre_tokens, post_tokens,
//     duration_ms, trigger: "manual"}}`
//   - the CLI's per-model `result.modelUsage[<model id>].contextWindow` is the
//     model's real window (1,000,000 for every current model on the dev account)
//   - `--disable-slash-commands` makes `/compact` unavailable, so the compaction
//     call alone omits that one flag (see buildCompactArgs in chat-lockdown.js)

import { readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';

// ---- Lines --------------------------------------------------------------

// Soft line: where in-place compaction starts. Half the window, never above
// 300K: re-reading a context costs far more at 850K than at 300K (the same
// conversation cut at 300K instead of 850K costs roughly a third as much in
// the Hub's replay). TUNABLE: the ratio and cap are a model, not a Gaffer
// measurement; revisit with telemetry.
export var SOFT_LINE_RATIO = 0.5;
export var SOFT_LINE_CAP = 300000;
export var DEFAULT_WINDOW = 200000;

export function softCompactThreshold(windowSize) {
  var w = windowSize > 0 ? windowSize : DEFAULT_WINDOW;
  return Math.min(Math.floor(w * SOFT_LINE_RATIO), SOFT_LINE_CAP);
}

// A compaction counts only if the history really shrank: post_tokens must be
// below this share of the soft line.
export var SHRINK_RATIO = 0.8;
export function compactionShrankEnough(postTokens, windowSize) {
  return typeof postTokens === 'number' && postTokens < SHRINK_RATIO * softCompactThreshold(windowSize);
}

// ---- Window -------------------------------------------------------------

// The model's real context window from a result event's modelUsage. The entry
// for `model` when there is one (keys are canonical ids, the requested model is
// often an alias), otherwise the largest reported: a side call on a smaller
// model must never shrink the window. null when nothing usable is reported.
export function contextWindowFromModelUsage(modelUsage, model) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  var windows = [];
  var exact = null;
  Object.keys(modelUsage).forEach(function (k) {
    var e = modelUsage[k];
    var w = e && typeof e === 'object' ? e.contextWindow : null;
    if (typeof w !== 'number' || !(w > 0)) return;
    windows.push(w);
    if (k === model) exact = w;
  });
  if (exact) return exact;
  return windows.length ? Math.max.apply(null, windows) : null;
}

// ---- Outcome of one compaction call ------------------------------------

// Reads the parsed stream-json events of a /compact call. ok only when the CLI
// reported success AND a compact_boundary event came with it; status success
// without a boundary is a failure (nothing is known about the new size).
export function compactOutcome(events) {
  var sawSuccess = false, failed = null, boundary = null;
  (events || []).forEach(function (e) {
    if (!e || e.type !== 'system') return;
    if (e.subtype === 'status' && e.compact_result === 'success') sawSuccess = true;
    if (e.subtype === 'status' && e.compact_result === 'failed') failed = String(e.compact_error || 'compaction failed');
    if (e.subtype === 'compact_boundary' && e.compact_metadata && typeof e.compact_metadata === 'object') boundary = e.compact_metadata;
  });
  if (failed) return { ok: false, error: failed };
  if (!sawSuccess) return { ok: false, error: 'no compaction result from the CLI' };
  if (!boundary || typeof boundary.post_tokens !== 'number') return { ok: false, error: 'compaction reported success without a compact_boundary' };
  return {
    ok: true,
    preTokens: typeof boundary.pre_tokens === 'number' ? boundary.pre_tokens : null,
    postTokens: boundary.post_tokens,
    durationMs: typeof boundary.duration_ms === 'number' ? boundary.duration_ms : null,
  };
}

// ---- Backoff ------------------------------------------------------------

// After a failed, ineffective or short-lived compaction the next attempt waits
// until the context has grown past the failed one by this much, so a summariser
// that keeps failing costs one attempt, not one per turn (each re-reads the
// whole session). The step is 10% of the window, at least 20K.
export function backoffGrowth(windowSize) {
  var w = windowSize > 0 ? windowSize : DEFAULT_WINDOW;
  return Math.max(20000, Math.floor(w * 0.1));
}

// mark: { ctx } of the last attempt that did not help, or null.
export function compactionAllowed(contextTokens, windowSize, mark) {
  if (!(contextTokens >= softCompactThreshold(windowSize))) return false;
  if (mark && typeof mark.ctx === 'number' && contextTokens < mark.ctx + backoffGrowth(windowSize)) return false;
  return true;
}

// ---- The /compact instruction ------------------------------------------

var MAX_NAMES = 60;
var MAX_NAME_LEN = 60;
var MAX_NAMES_CHARS = 1500;

// One line (a newline would end the slash command's arguments) naming what
// After Effects work needs kept. `names` come from the transcript's tool calls,
// not from the model's memory.
export function buildCompactInstruction(names) {
  var text = 'Keep: every decision, open task and unresolved uncertainty; the state of the After Effects project '
    + '(composition and layer names, ids and indexes, expressions applied, effects added, keyframes set, what is still unfinished); '
    + 'what was verified versus assumed; the last action taken and its status.';
  var list = cleanNames(names);
  if (list.length) text += ' Keep these exact names: ' + list.join(', ') + '.';
  return '/compact ' + text;
}

function cleanNames(names) {
  var seen = Object.create(null), out = [], chars = 0;
  (Array.isArray(names) ? names : []).forEach(function (n) {
    if (typeof n !== 'string') return;
    n = n.replace(/[\r\n\t]+/g, ' ').trim();
    if (!n || n.length > MAX_NAME_LEN || seen[n]) return;
    if (out.length >= MAX_NAMES || chars + n.length + 2 > MAX_NAMES_CHARS) return;
    seen[n] = true; out.push(n); chars += n.length + 2;
  });
  return out;
}

var NAME_CALLS = /\b(?:layer|comp|item|effect|property|layerByName|itemByName)\(\s*(["'])([^"'\\\r\n]{1,60})\1\s*\)/g;
var NAME_KEYS = /^(?:name|compName|layerName|comp|layer|effectName|itemName|footageName)$/;

// Names worth keeping, from the JSONL of a session transcript: string values of
// name-like keys in tool_use inputs, and names quoted inside ExtendScript
// (layer("Logo"), comp("Hero")). Most-recent first, deduplicated. Pure.
export function collectToolNames(jsonlText) {
  var found = [];
  var lines = String(jsonlText || '').split('\n');
  for (var i = lines.length - 1; i >= 0; i--) {
    var line = lines[i];
    if (!line || line.indexOf('tool_use') === -1) continue;
    var row;
    try { row = JSON.parse(line); } catch (e) { continue; }
    var content = row && row.message && row.message.content;
    if (!Array.isArray(content)) continue;
    content.forEach(function (b) {
      if (!b || b.type !== 'tool_use' || !b.input || typeof b.input !== 'object') return;
      walk(b.input, found, 0);
    });
    if (found.length > MAX_NAMES * 4) break;
  }
  return cleanNames(found);
}

function walk(v, found, depth) {
  if (depth > 4 || v === null) return;
  if (Array.isArray(v)) { v.forEach(function (x) { walk(x, found, depth + 1); }); return; }
  if (typeof v !== 'object') return;
  Object.keys(v).forEach(function (k) {
    var x = v[k];
    if (typeof x === 'string') {
      if (NAME_KEYS.test(k) && x.length <= MAX_NAME_LEN) found.push(x);
      else if (x.length < 20000) {
        NAME_CALLS.lastIndex = 0;
        var m;
        while ((m = NAME_CALLS.exec(x))) found.push(m[2]);
      }
    } else walk(x, found, depth + 1);
  });
}

// Where the CLI keeps a session transcript: <config dir>/projects/<cwd with
// every non-alphanumeric turned into "-">/<id>.jsonl (verified on 2.1.304, Mac).
export function transcriptPath(cwd, sessionId, deps) {
  var env = (deps && deps.env) || process.env;
  var home = (deps && deps.home) || homedir();
  var base = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  return join(base, 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl');
}

// Best effort: [] whenever the transcript cannot be read.
export function namesFromTranscript(cwd, sessionId, deps) {
  try {
    var read = (deps && deps.readFile) || function (p) { return readFileSync(p, 'utf8'); };
    return collectToolNames(read(transcriptPath(cwd, sessionId, deps)));
  } catch (e) {
    return [];
  }
}

// ---- Persisted compaction state ----------------------------------------

// What a restart must not forget, per AE version (the chat registry key): the
// abandoned session id (refused when a panel echoes it), the carried summary of
// the fallback path, and the context count with its window. A small JSON file
// (mode 0600, it holds a summary of project content) next to the config,
// written through a temp file and a rename. Best effort: a failed write never
// throws, the state then lives in memory only.

var MAX_KEYS = 20;
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanEntry(e) {
  var out = {};
  if (!e || typeof e !== 'object') return out;
  if (typeof e.abandonedSessionId === 'string' && UUID.test(e.abandonedSessionId)) out.abandonedSessionId = e.abandonedSessionId;
  if (typeof e.compactedSummary === 'string' && e.compactedSummary) out.compactedSummary = e.compactedSummary.slice(0, 20000);
  if (typeof e.window === 'number' && e.window > 0) out.window = e.window;
  if (typeof e.failMarkCtx === 'number' && e.failMarkCtx >= 0) out.failMarkCtx = e.failMarkCtx;
  return out;
}

export class CompactionStore {
  constructor(filePath) {
    this.filePath = filePath || null;
    this.data = Object.create(null);
    this._load();
  }

  _load() {
    if (!this.filePath) return;
    try {
      var j = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (j && typeof j === 'object' && !Array.isArray(j)) {
        Object.keys(j).slice(-MAX_KEYS).forEach(function (k) { this.data[k] = cleanEntry(j[k]); }, this);
      }
    } catch (e) { /* missing or unreadable: start empty */ }
  }

  get(key) { return Object.assign({}, this.data[key] || {}); }

  set(key, entry) {
    var clean = cleanEntry(entry);
    if (Object.keys(clean).length) this.data[key] = clean; else delete this.data[key];
    this._save();
  }

  _save() {
    if (!this.filePath) return;
    var tmp = null;
    try {
      var dir = dirname(this.filePath);
      mkdirSync(dir, { recursive: true });
      tmp = join(dir, '.compaction-state.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp');
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600, flag: 'wx' });
      try { chmodSync(tmp, 0o600); } catch (e) { /* not supported here */ }
      renameSync(tmp, this.filePath);
    } catch (e) {
      if (tmp) { try { unlinkSync(tmp); } catch (e2) { /* ignore */ } }
    }
  }
}
