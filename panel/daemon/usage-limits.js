// Plan usage for the panel's usage ring: how much of the 5-hour and weekly
// Claude limits is used and when each resets.
//
// The numbers come from Claude Code itself: a short-lived `claude -p` in
// stream-json mode answers a `get_usage` control request. No user message is
// sent, so no model turn runs and nothing is spent. The CLI uses its own
// sign-in; Gaffer never touches the token here. The reply also carries account
// and spending details; only the fields below leave parseUsage.

import { spawn as nodeSpawn } from 'node:child_process';
import {
  buildUsageArgs, ensureChatCwd, detectLockdownSupport, readUserSettings,
  userSettingsPassthrough, writeSettingsFile, removeMcpConfigFile,
} from './chat-lockdown.js';

const REQUEST_ID = 'gaffer-usage';
const TIMEOUT_MS = 20000;
// A panel may ask on every focus; answers this young are served from memory.
const FRESH_MS = 60000;
// Claude Code replays its own stored answer for a minute before it asks the
// server again (measured on 2.1.304 and 2.1.355), so a read right after a chat
// turn can predate the turn. readAfterTurn() reads once more after this long.
const CLI_CACHE_MS = 62000;
const PLANS = ['pro', 'max', 'team', 'enterprise'];

// { used: 0..1, resetsAt: ms or null, warn } or null when the window is absent.
function parseWindow(win, limit) {
  if (!win || typeof win !== 'object') return null;
  var pct = win.utilization;
  if (typeof pct !== 'number' || !isFinite(pct)) return null;
  var at = typeof win.resets_at === 'string' ? Date.parse(win.resets_at) : NaN;
  return {
    used: Math.max(0, Math.min(1, pct / 100)),
    resetsAt: isFinite(at) ? at : null,
    // Claude's own warning, whatever its thresholds are.
    warn: !!(limit && typeof limit.severity === 'string' && limit.severity !== 'normal'),
  };
}

// When the server produced the numbers (the CLI may be replaying a stored
// answer), or `now` when it does not say. Never in the future.
function producedAt(rl, now) {
  var b = rl.seven_day_breakdown;
  var t = b && typeof b.as_of === 'string' ? Date.parse(b.as_of) : NaN;
  return isFinite(t) ? Math.min(t, now) : now;
}

// The `get_usage` answer reduced to what the panel shows. null when the shape
// is not usable at all. available:false = this account has no plan limits (API
// key, Bedrock, Vertex). A plan whose numbers could not be read is a failed
// read (null), not "no limits".
export function parseUsage(res, now) {
  if (!res || typeof res !== 'object' || typeof res.rate_limits_available !== 'boolean') return null;
  var plan = PLANS.indexOf(res.subscription_type) !== -1 ? res.subscription_type : null;
  var out = { available: false, plan: plan, fiveHour: null, weekly: null, extraUsage: false, fetchedAt: now };
  if (!res.rate_limits_available) return out;
  var rl = res.rate_limits;
  if (!rl || typeof rl !== 'object') return null;
  out.fetchedAt = producedAt(rl, now);
  var limits = Array.isArray(rl.limits) ? rl.limits : [];
  var byKind = (kind) => limits.find((l) => l && l.kind === kind);
  out.fiveHour = parseWindow(rl.five_hour, byKind('session'));
  out.weekly = parseWindow(rl.seven_day, byKind('weekly_all'));
  if (!out.fiveHour && !out.weekly) return null;
  out.available = true;
  // Paid extra usage keeps chat working past a limit.
  out.extraUsage = !!(rl.extra_usage && rl.extra_usage.is_enabled === true && rl.extra_usage.spend_limit_reached !== true);
  return out;
}

// One get_usage round trip. Resolves the raw answer, or null on any failure.
function askClaude(bin, env, deps) {
  return new Promise((resolve) => {
    var settingsPath = null, child, timer, done = false, buffer = '';
    var finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      removeMcpConfigFile(settingsPath);
      // Closing stdin lets the CLI exit by itself; the kill is for one that does not.
      try { child.stdin.end(); } catch (e) { /* gone */ }
      var kill = setTimeout(() => { try { child.kill(); } catch (e) { /* gone */ } }, 2000);
      if (kill.unref) kill.unref();
      if (child) child.once('close', () => clearTimeout(kill));
      resolve(value);
    };
    try {
      var passthrough = userSettingsPassthrough(deps.readUserSettings());
      if (passthrough) settingsPath = writeSettingsFile(passthrough);
      child = deps.spawn(bin, buildUsageArgs({ settingsPath: settingsPath }), {
        cwd: ensureChatCwd(), stdio: ['pipe', 'pipe', 'ignore'], env: env, windowsHide: true,
      });
    } catch (e) {
      removeMcpConfigFile(settingsPath);
      resolve(null);
      return;
    }
    timer = setTimeout(() => finish(null), deps.timeoutMs);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => { /* exited early: 'close' reports it */ });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      var lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach((line) => {
        var ev;
        try { ev = JSON.parse(line); } catch (e) { return; }
        var r = ev && ev.type === 'control_response' && ev.response;
        if (r && r.request_id === REQUEST_ID) finish(r.subtype === 'success' ? r.response : null);
      });
    });
    child.stdin.write(JSON.stringify({
      type: 'control_request', request_id: REQUEST_ID,
      // skip_behaviors: leave out the scan of every recent local transcript.
      request: { subtype: 'get_usage', skip_behaviors: true },
    }) + '\n');
  });
}

/**
 * Account-wide usage reader. read({force}) resolves the parsed usage, or null
 * when it could not be read. Concurrent reads share one process; a result from
 * before invalidate() (sign-in, sign-out) is never returned or kept.
 */
export function createUsageReader(opts) {
  var deps = {
    spawn: opts.spawn || nodeSpawn,
    readUserSettings: opts.readUserSettings || readUserSettings,
    timeoutMs: opts.timeoutMs || TIMEOUT_MS,
  };
  var detect = opts.detectLockdownSupport || detectLockdownSupport;
  var now = opts.now || Date.now;
  var setTimer = opts.setTimer || setTimeout;
  var last = null, inFlight = null, epoch = 0, followUp = null;

  async function fetchUsage() {
    try {
      var bin = await opts.findClaudeBinary();
      var env = opts.env();
      // Fail closed like chat: never start a CLI that would ignore a restriction.
      var support = await detect(bin, { env: env });
      if (!support.ok) return null;
      return parseUsage(await askClaude(bin, env, deps), now());
    } catch (e) {
      return null;
    }
  }

  var reader = {
    read: function (o) {
      if (!(o && o.force) && last && now() - last.fetchedAt < FRESH_MS) return Promise.resolve(last);
      if (inFlight) return inFlight;
      var mine = epoch;
      var p = fetchUsage().then((usage) => {
        if (inFlight === p) inFlight = null;
        if (mine !== epoch) return null;
        if (usage) last = usage;
        else console.log('Gaffer: could not read the Claude usage limits');
        return usage;
      });
      inFlight = p;
      return p;
    },
    // Read now, and once more later if that answer is from before the turn
    // ended. onUsage gets each successful read.
    readAfterTurn: function (onUsage) {
      var endedAt = now();
      clearTimeout(followUp);
      return reader.read({ force: true }).then((usage) => {
        if (!usage) return;
        onUsage(usage);
        if (!usage.available || usage.fetchedAt >= endedAt) return;
        clearTimeout(followUp);
        followUp = setTimer(() => {
          reader.read({ force: true }).then((u) => { if (u) onUsage(u); });
        }, Math.max(1000, Math.min(CLI_CACHE_MS, usage.fetchedAt + CLI_CACHE_MS - now())));
        if (followUp && followUp.unref) followUp.unref();
      });
    },
    invalidate: function () { epoch++; last = null; inFlight = null; clearTimeout(followUp); },
  };
  return reader;
}
