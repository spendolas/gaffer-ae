import { PanelBridge } from './panel-bridge.js';
import { Queue } from './queue.js';
import { startMcpServer } from './mcp-server.js';
import { ChatHandler, augmentedEnv, createGafferModelCatalog } from './chat-handler.js';
import { createChatRegistry } from './chat-registry.js';
import { createUsageReader } from './usage-limits.js';
import { authStatus, authIdentityFromDisk, signIn, signOut } from './auth.js';
import { findClaudeBinary } from './claude-binary.js';
import { maxSourceMtime, readVersionSignature, isDevInstall, shouldReload } from './dev-reload.js';
import * as telemetry from './telemetry.js';
import { getConfigPath } from './config-path.js';
import { newBridgeToken, writeBridgeToken, bridgeTokenPath } from './bridge-token.js';
import { IssuedSessions, trackSessionIds } from './issued-sessions.js';
import { CompactionStore } from './compaction.js';
import { isModelAllowed } from './bridge-messages.js';
import { dirname, join as pathJoin } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WS_PORT, MCP_PORT } from './ports.js';


// The panel proves it knows a per-start secret before the bridge accepts
// anything from it (panel-bridge.js). The secret is generated here, in memory,
// and only published to <config dir>/bridge-token once the bridge is actually
// listening: a second daemon that loses the port race exits without having
// replaced the running daemon's token.
var bridgeToken = newBridgeToken();
var issuedSessions = new IssuedSessions(pathJoin(dirname(getConfigPath()), 'issued-sessions.json'));
// What a compaction must not lose across a daemon restart, next to the ledger above.
var compactionStore = new CompactionStore(pathJoin(dirname(getConfigPath()), 'compaction-state.json'));
var bridge = new PanelBridge(WS_PORT, {
  token: bridgeToken,
  sessions: issuedSessions,
});

// Handle port conflicts — if daemon is already running, exit gracefully
bridge.start().then(() => {
  try {
    writeBridgeToken(bridgeToken);
  } catch (err) {
    console.error('Gaffer: could not write the panel connection token', err.message);
    process.exit(1);
  }
  console.log('Gaffer: panel connection token written to ' + bridgeTokenPath());
}, (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('Gaffer: port ' + WS_PORT + ' in use, daemon already running. Exiting.');
    process.exit(0);
  }
  console.error('Gaffer: failed to start panel bridge', err);
  process.exit(1);
});

// Chat state is isolated per panel (per bridge key / aeVersion) so two connected
// AE instances no longer share one conversation, process slot, or compaction
// state. See chat-registry.js. Account-level effects (model-cache, cancel-all,
// idle) fan out with registry.each()/anyBusy(). Routing keys on socket._gafferKey,
// which the bridge sets in _registerSocket before any chat message dispatches.
// onAuthError: a chat turn that failed because Claude is signed out re-pushes
// the account card's status. The CLI just reported the failure, so ask the
// CLI itself (`claude auth status --json`, the same call the sign-in and
// sign-out result paths trust) rather than the disk/keychain read the
// on-connect path uses: a token the CLI considers dead can still sit on disk
// and would read as "signed in". Falls back to the disk-based push if the CLI
// call cannot run.
//
// One model catalog (vendored claude-model-catalog, Gaffer's cache file) for
// the whole daemon: the model list is account-level state, so every panel's
// handler shares it, and a sign-in or sign-out below invalidates it once.
var modelCatalog = createGafferModelCatalog();
// Plan usage (5-hour and weekly limits) is account-level state too: one reader
// for every panel, forgotten on sign-in and sign-out.
var usageReader = createUsageReader({ findClaudeBinary: findClaudeBinary, env: augmentedEnv });
function sendUsage(send, opts) {
  usageReader.read(opts).then((usage) => {
    // null = this read failed; the panel keeps what it has and shows its age.
    if (usage) send({ type: 'usage_limits', usage: usage });
  });
}
bridge.onUsageLimits = (socket) => sendUsage((m) => {
  if (socket && socket.readyState === 1) socket.send(JSON.stringify(m));
});
// The account may have changed: drop the old numbers everywhere, then read anew.
function resetUsage() {
  usageReader.invalidate();
  bridge.broadcast({ type: 'usage_limits', usage: null });
}
var chatRegistry = createChatRegistry((key) => trackSessionIds(new ChatHandler({
  modelCatalog: modelCatalog,
  compactionStore: compactionStore,
  stateKey: key,
  onTurnEnd: () => { usageReader.readAfterTurn((usage) => bridge.broadcast({ type: 'usage_limits', usage: usage })); },
  onAuthError: async (socket) => {
    try {
      const bin = await findClaudeBinary();
      sendAuthStatus(socket, await authStatus(bin, { env: augmentedEnv() }));
    } catch (e) {
      bridge.onAuthStatus(socket);
    }
  },
}), issuedSessions));
var handlerFor = (socket) => chatRegistry.for(socket && socket._gafferKey);
// Model membership for a chat: an alias, or an id in the live catalog (the same
// capability map Settings was given).
bridge.isModelAllowed = (model, socket) => isModelAllowed(model, handlerFor(socket).liveModelCapabilities);
// A newly registered panel starts from the session it names (a valid id this
// daemon issued), never from the one a previous connection left held on the
// handler for that AE version. Skipped while a turn is running there.
bridge.onPanelRegistered = (key, socket, info) => {
  var h = handlerFor(socket);
  if (h && !h.activeProcess) h.sessionId = null;
};
// Cancellation flag for the runJSXLoop chunk driver. The chat-cancel gesture
// kills the claude subprocess, but a runJSXLoop the agent already started keeps
// running in this daemon (it is a separate async task), so the driver must poll
// this flag and stop between slices. Reset at the start of each chat turn so a
// prior cancel never bleeds into the next run. NOTE: this flag stays daemon-wide
// (not per-key) — threading it through the MCP server is out of this stopgap's
// scope; the per-key isolation covers the chat subprocess itself.
var loopCancelled = false;
bridge.onChat = (msg, socket) => { loopCancelled = false; handlerFor(socket).handleChat(msg, socket); };
bridge.onChatCancel = (socket) => { loopCancelled = true; handlerFor(socket).cancel(); };
bridge.onListModels = async (socket) => {
  try {
    var opts = await handlerFor(socket).listModelOptions();
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify({
        type: 'models',
        models: opts.models,
        efforts: opts.efforts,
        effortsByModel: opts.effortsByModel,
        capabilitiesByModel: opts.capabilitiesByModel,
        versions: opts.versions,
        capabilitySource: opts.capabilitySource,
        entitlement: opts.entitlement,
        live: !!opts.live,
        modelAccess: opts.modelAccess || (opts.live ? 'ready' : 'unavailable'),
      }));
    }
  } catch (e) {
    console.error('Gaffer: model discovery failed:', e.message);
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify({
        type: 'models', models: [], efforts: [], effortsByModel: {},
        capabilitiesByModel: {}, versions: {}, capabilitySource: 'unavailable',
        entitlement: 'unknown', live: false, modelAccess: 'unavailable',
      }));
    }
  }
};
bridge.onListMcps = async (socket) => {
  var result = await handlerFor(socket).listMcps(function (icons) {
    // background favicon fetches finished — push them to the panel
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify({ type: 'mcp_icons', icons: icons }));
    }
  });
  if (socket && socket.readyState === 1) {
    socket.send(JSON.stringify({ type: 'mcps', servers: result.servers || [], error: result.error }));
  }
};
bridge.onAuthMcp = async (msg, socket) => {
  var result = await handlerFor(socket).authMcp(msg.id);
  if (socket && socket.readyState === 1) {
    socket.send(JSON.stringify({ type: 'mcp_auth_done', id: msg.id, ok: result.ok, error: result.error }));
  }
};

let activeSignIn = null;
let signInInFlight = false;
// signOut: true marks the status that ends a sign-out the panel is waiting for.
function sendAuthStatus(socket, s, claudeAvailable, signOut) {
  if (socket && socket.readyState === 1)
    socket.send(JSON.stringify({ type: 'auth_status', loggedIn: s.loggedIn,
      email: s.email, orgName: s.orgName, plan: s.subscriptionType, authMethod: s.authMethod,
      claudeAvailable: claudeAvailable, signOut: signOut }));
}
// The on-connect account card reads identity straight from disk/keychain
// (single-digit ms) instead of spawning `claude auth status --json` (~500ms on
// every connect). authIdentityFromDisk never throws; the catch is belt-and-
// suspenders. authStatus() (the subprocess) is kept for the sign-in/sign-out
// result paths below, where the CLI has just mutated auth and its own JSON is
// the authority.
bridge.onAuthStatus = async (socket) => {
  // Whether Claude Code itself is present, not just whether creds are on disk:
  // a machine with stale creds but no CLI would otherwise read as "signed in"
  // and paint a chat that can't actually run. findClaudeBinary caches, so this
  // is cheap after the first resolve. Reported alongside the disk-based auth so
  // the panel gate can require BOTH before revealing chat.
  let claudeAvailable;
  try { await findClaudeBinary(); claudeAvailable = true; }
  catch (e) { claudeAvailable = false; }
  try { sendAuthStatus(socket, await authIdentityFromDisk(augmentedEnv()), claudeAvailable); }
  catch (e) { sendAuthStatus(socket, { loggedIn: null }, claudeAvailable); }
};
bridge.onSignIn = async (msg, socket) => {
  if (signInInFlight || activeSignIn) return;
  signInInFlight = true;
  let bin; try { bin = await findClaudeBinary(); }
  catch (e) {
    signInInFlight = false;
    if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: 'sign_in_done', ok: false, error: e.message }));
    return;
  }
  const mode = msg.mode === 'console' ? 'console' : 'claudeai';
  const env = augmentedEnv();
  activeSignIn = signIn(bin, mode, { env: env, onStarted: () => {
    if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'sign_in_started' }));
  }});
  const r = await activeSignIn.done;
  activeSignIn = null;
  signInInFlight = false;
  // A sign-in may have switched accounts — drop the model cache so the next
  // Settings open discovers the new account's catalog, never the old one's.
  // The catalog itself first (no handler may exist yet), then each handler
  // resets its own Retry state.
  modelCatalog.invalidate();
  chatRegistry.each((h) => h.invalidateModelCache());
  resetUsage();
  if (r.ok) sendUsage((m) => bridge.broadcast(m), { force: true });
  if (socket.readyState === 1) {
    socket.send(JSON.stringify({ type: 'sign_in_done', ok: r.ok, error: r.error }));
    if (r.ok && r.status) sendAuthStatus(socket, r.status);
    else sendAuthStatus(socket, await authStatus(bin, { env: env }));
  }
};
bridge.onSignOut = async (socket) => {
  let bin;
  try { bin = await findClaudeBinary(); }
  catch (e) { sendAuthStatus(socket, { loggedIn: null }, false, true); return; }
  const env = augmentedEnv();
  const r = await signOut(bin, { env: env });
  // Signed out — clear the cached catalog so it can't leak to a later account.
  modelCatalog.invalidate();
  chatRegistry.each((h) => h.invalidateModelCache());
  resetUsage();
  if (r.ok) sendAuthStatus(socket, { loggedIn: false }, undefined, true);
  else sendAuthStatus(socket, await authStatus(bin, { env: env }), undefined, true); // logout failed → report real state
};
bridge.onCancelSignIn = () => { if (activeSignIn) { activeSignIn.cancel(); activeSignIn = null; } signInInFlight = false; };

bridge.onGetShareUsageStats = (socket) => {
  if (socket && socket.readyState === 1) {
    socket.send(JSON.stringify({ type: 'share_usage_stats', enabled: telemetry.isEnabled() }));
  }
};
bridge.onSetShareUsageStats = (msg, socket) => {
  telemetry.setEnabled(!!msg.enabled);
  if (socket && socket.readyState === 1) {
    socket.send(JSON.stringify({ type: 'share_usage_stats', enabled: telemetry.isEnabled() }));
  }
};
// "Last panel disconnected" is the real-world moment matching "AE closed" —
// the daemon process itself keeps running, so flush now rather than waiting
// on a day-rollover that might not come for a long time.
bridge.onLastPanelDisconnected = () => { telemetry.flush().catch(() => {}); };

var queue = new Queue(bridge);

startMcpServer(MCP_PORT, queue, {
  bridge: bridge,                          // runJSXLoop streams progress via chat_event
  isCancelled: () => loopCancelled,        // runJSXLoop honors the chat-cancel gesture
}).catch((err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('Gaffer: port ' + MCP_PORT + ' in use, daemon already running. Exiting.');
    process.exit(0);
  }
  console.error('Gaffer: failed to start MCP server', err);
  process.exit(1);
});

console.log(
  `Gaffer daemon: MCP on http://127.0.0.1:${MCP_PORT}/mcp, panel bridge on ws://127.0.0.1:${WS_PORT}`
);
// Resolve the per-install config up front so its directory exists and the
// one-time migration from the old in-install-dir file runs (and logs) at
// startup, not on whichever chat/settings message happens to touch it first.
console.log('Gaffer: config at ' + getConfigPath());

// Self-restart when the on-disk code changes, so a fresh daemon boots from the
// new code without waiting for AE to quit (a panel reload only reloads the UI).
// Idle-gated (never mid-turn/sign-in/JSX) and settle-debounced (an update or
// branch switch touches many files at once = one reload, not a storm). The
// panel's reconnect path relaunches us on exit.
//   - Dev install (git checkout): watches *.js source mtimes.
//   - End-user install: watches version.json, which update.sh rewrites — so an
//     updated daemon relaunches into the new code even if update.sh's own stop
//     is skipped or fails (the historical stale-daemon bug).
var DAEMON_DIR = dirname(fileURLToPath(import.meta.url));
var PANEL_DIR = pathJoin(DAEMON_DIR, '..');
var devInstall = isDevInstall(PANEL_DIR);
var currentSig = () => (devInstall ? maxSourceMtime(DAEMON_DIR) : readVersionSignature(PANEL_DIR));
// A real change: dev mtime advances; prod version.json content differs (a ''
// transient read miss never counts, so a brief unreadable file can't trigger).
var sigChanged = (from, to) => (devInstall ? to > from : (to !== from && to !== ''));
var reloadBaseline = currentSig();
var reloadLastSig = reloadBaseline;
var reloadLastChangeAt = Date.now();
var reloadArmed = false;
console.log('Gaffer: watching for code changes (' + (devInstall ? 'dev sources' : 'version.json') + ')');
var reloadTimer = setInterval(() => {
  var cur = currentSig();
  if (sigChanged(reloadLastSig, cur)) { reloadLastSig = cur; reloadLastChangeAt = Date.now(); reloadArmed = true; }
  if (!reloadArmed) return;
  var idle = !chatRegistry.anyBusy() && !signInInFlight && !activeSignIn && queue.isIdle();
  if (shouldReload({ changed: sigChanged(reloadBaseline, reloadLastSig), lastChangeAt: reloadLastChangeAt, settleMs: 1500, idle: idle }, Date.now())) {
    clearInterval(reloadTimer);
    console.log('Gaffer: code changed, reloading daemon');
    bridge.broadcast({ type: 'daemon_reloading', message: 'Reloading Gaffer for updated code…' });
    setTimeout(() => process.exit(0), 250); // let the notice flush, then let the panel relaunch us
  }
}, 3000);
if (reloadTimer.unref) reloadTimer.unref();

// Graceful shutdown. SIGINT (Ctrl-C, dev) exits immediately, cancelling any
// active chat. SIGTERM (update.sh's stop) DRAINS first: it waits for the chat,
// sign-in, and any in-flight JSX to finish so an update never cuts off real
// work, then exits (hard cap past the 60s JSX timeout so it can't hang).
// Bounded wait for telemetry's async flush POST — never block shutdown
// indefinitely, but give it a fair shot rather than skipping it outright.
function flushTelemetryThen(cb) {
  var done = false;
  var finish = () => { if (done) return; done = true; cb(); };
  telemetry.flush().then(finish).catch(finish);
  setTimeout(finish, 300);
}

process.on('SIGINT', () => {
  console.log('\nGaffer: shutting down');
  chatRegistry.each((h) => h.cancel());
  bridge.stop();
  flushTelemetryThen(() => process.exit(0));
});
var draining = false;
process.on('SIGTERM', () => {
  if (draining) return;
  draining = true;
  console.log('Gaffer: SIGTERM, draining in-flight work before exit');
  var deadline = Date.now() + 65000;
  (function waitIdle() {
    var idle = !chatRegistry.anyBusy() && !signInInFlight && !activeSignIn && queue.isIdle();
    if (idle || Date.now() > deadline) {
      if (!idle) console.log('Gaffer: drain timed out, exiting anyway');
      try { bridge.stop(); } catch (e) { /* ignore */ }
      flushTelemetryThen(() => process.exit(0));
      return;
    }
    setTimeout(waitIdle, 250);
  })();
});
