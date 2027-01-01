// Each vendored shared module under panel/daemon/vendor/ must be the copy its
// canonical repo's scripts/vendor.mjs produced (never hand-edited) and must
// still match that repo's working copy, so drift fails here instead of
// shipping silently. The drift check is skipped, with a reason, when the
// canonical repo is not on disk (CI, other machines); the stamp and export
// checks always run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MODULES, vendorDir, findSource, accountLicense } from '../../../scripts/vendor-sources.mjs';
import { tmpDir } from './tmp.mjs';

const EXPECT = {
  'claude-model-catalog': {
    has: ['createModelCatalog', 'catalogFromModels', 'resolveModel', 'parseOauthBlob', 'versionLabel',
      'readCredentialFromEnv', 'accountIdFromEnv'],
    // Fetch-only: the claude -p turn classifier is claude-cli-contract.
    lacks: ['classify', 'observe', 'newTurnState', 'suggestableFamilies'],
  },
  'claude-cli-contract': {
    has: ['newTurnState', 'observe', 'classify', 'versionDetail', 'userMessage', 'defaultCopy'],
    lacks: ['createModelCatalog'],
  },
};

test('vendor-sources lists exactly the adopted modules', () => {
  assert.deepEqual(MODULES.map((m) => m.name), Object.keys(EXPECT));
  for (const m of MODULES) assert.match(m.env, /^[A-Z_]+_DIR$/);
});

for (const mod of MODULES) {
  const dir = vendorDir(mod.name);

  test(mod.name + ': vendor dir lives under panel/daemon/vendor', () => {
    assert.equal(path.basename(path.dirname(dir)), 'vendor');
    assert.equal(path.basename(path.dirname(path.dirname(dir))), 'daemon');
  });

  test(mod.name + ': VENDORED_FROM.json names a real commit of a clean tree', () => {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'VENDORED_FROM.json'), 'utf8'));
    assert.equal(meta.name, mod.name);
    assert.match(meta.version, /^\d+\.\d+\.\d+/);
    assert.match(meta.commit, /^[0-9a-f]{40}$/, 'sync from a committed module tree, never a dirty one');
    assert.equal(meta.dirty, undefined);
    assert.equal(new Date(Date.parse(meta.vendoredAt)).toISOString(), meta.vendoredAt);
  });

  test(mod.name + ': the ESM entry exposes the expected exports', async () => {
    // A file URL, not a path: on Windows `import('C:\\...')` fails (ESM only
    // takes URLs or relative specifiers).
    const m = await import(pathToFileURL(path.join(dir, 'index.mjs')).href);
    for (const n of EXPECT[mod.name].has) assert.equal(typeof m[n], 'function', n);
    for (const n of EXPECT[mod.name].lacks) assert.equal(m[n], undefined, n);
  });

  test(mod.name + ': matches its canonical repo (else: npm run sync-vendor)', (t) => {
    const src = findSource(mod);
    if (!src) {
      t.skip('canonical repo not on disk (set ' + mod.env + ' to check drift)');
      return;
    }
    // LICENSE differs on purpose, in the copyright line only: check it here,
    // then hand the module's own check a copy with the original LICENSE.
    const original = fs.readFileSync(path.join(src, 'LICENSE'), 'utf8');
    assert.equal(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), accountLicense(original));
    const copy = path.join(tmpDir('gaffer-vendored-'), mod.name);
    fs.cpSync(dir, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'LICENSE'), original);
    let out = '';
    let ok = true;
    try {
      out = execFileSync(process.execPath, [path.join(src, 'scripts', 'check-vendored.mjs'), copy],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      ok = false;
      out = String(e.stdout || '') + String(e.stderr || '');
    }
    assert.ok(ok, out.trim());
  });
}
