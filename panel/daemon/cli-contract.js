// Gaffer's side of the Claude CLI contract.
//
// How a `claude -p --output-format stream-json` turn ended is decided by the
// shared, vendored claude-cli-contract module (vendor/claude-cli-contract):
// chat-handler feeds every parsed stdout event to observe(), then at process
// close asks classify() what the turn was. This file holds only what is
// Gaffer's own: the tested Claude Code range, the panel copy and the options
// chat needs to stay restricted. Change the classifier in the module's repo,
// then run `npm run sync-vendor`; never edit the vendored copy.
import {
  newTurnState, observe, classify,
  versionDetail as sharedVersionDetail,
  userMessage as sharedUserMessage,
  defaultCopy,
} from './vendor/claude-cli-contract/index.mjs';

export { newTurnState, observe, classify };

// CLI versions whose stream shapes the fixtures in test/fixtures/cli were
// captured from (the $0 failure probes: bad --resume, signed out, bad model,
// prompt too long). Bump max only after replaying those probes against the
// new binary and adding its captures. chat-handler shows a one-time notice
// when the running CLI falls outside this range; it never blocks anything.
export var LAST_VERIFIED = { min: '2.1.236', max: '2.1.304' };

// Claude Code ships several patch releases a week, so a CLI a few patches
// above max is the normal state of almost every install within days of a
// Gaffer release. Patches up to this many above max.patch (same major and
// minor) count as 'ok' for the panel: chat-handler only writes a log line.
// A new minor or major, or a patch further out, is 'newer' and gets the
// notice.
export var NEWER_PATCH_TOLERANCE = 100;

var RANGE = { lastVerified: LAST_VERIFIED, patchTolerance: NEWER_PATCH_TOLERANCE };

// { status: 'ok' | 'newer' | 'older' | 'unknown', aboveMax, shown } against
// Gaffer's own range. Pure.
export function versionDetail(version) {
  return sharedVersionDetail(version, RANGE);
}

export function versionStatus(version) {
  return versionDetail(version).status;
}

// Panel copy for an out-of-range CLI, or null when there is nothing to say.
// Direction-aware: an older CLI is the user's to update, a newer one is
// Gaffer's to catch up with. User-facing: no em or en dashes.
export function versionNotice(version) {
  var d = versionDetail(version);
  if (d.status === 'older') {
    return 'Gaffer was tested with Claude Code ' + LAST_VERIFIED.min + ' to ' + LAST_VERIFIED.max
      + '. You are on ' + d.shown + ', which is older. Update Claude Code if chat misbehaves.';
  }
  if (d.status === 'newer') {
    return 'Gaffer has not been tested with Claude Code ' + d.shown + ' yet. If chat misbehaves, check for a Gaffer update.';
  }
  return null;
}

// Command-line options Gaffer chat needs to keep the chat agent restricted:
// no built-in tools, only the MCP servers Gaffer names, and no user or
// project settings, skills or instruction files. A CLI whose --help does not
// list all of them is refused (fail closed) instead of running unrestricted.
// Verified against the --help text of 2.1.304 and 2.1.321 (test/fixtures/cli).
export var LOCKDOWN_FLAGS = ['--tools', '--strict-mcp-config', '--mcp-config', '--setting-sources', '--disable-slash-commands'];

// The flags in LOCKDOWN_FLAGS that `claude --help` text does not define as an
// option. A definition is an option line (exactly two leading spaces, an
// optional short alias, then the flag), so a flag only mentioned in another
// option's prose does not count. Pure: a non-string is "everything missing".
export function lockdownMissingFlags(helpText) {
  var text = typeof helpText === 'string' ? helpText : '';
  return LOCKDOWN_FLAGS.filter(function (flag) {
    // Option lines start in the first column (two spaces); the continuation
    // lines of a wrapped description are indented far deeper, so a description
    // that happens to begin with a flag never counts.
    var re = new RegExp('^  (?:-[A-Za-z], )?' + flag.replace(/[-]/g, '\\-') + '(?=[ ,<\\[]|$)', 'm');
    return !re.test(text);
  });
}

// Panel copy when the CLI cannot be locked down. User-facing: no em or en dashes.
export function lockdownUnsupportedMessage() {
  return 'Update Claude Code to use Gaffer chat. This version is missing options Gaffer needs to keep chat restricted.';
}

// Panel copy when the capability check itself could not run.
export function lockdownProbeFailedMessage() {
  return 'Gaffer could not check this version of Claude Code. Update Claude Code to use Gaffer chat, then try again.';
}

// Friendly panel copy per kind. A reached limit is worded by the panel itself,
// with the reset time; the shared copy is its fallback.
var COPY = defaultCopy({ product: 'Claude', settingsPlace: 'Gaffer settings' });

export function userMessage(verdict) {
  return sharedUserMessage(verdict, COPY);
}
