// Run from the repo root: node --test scripts/runtime-pins.test.mjs
// Pins panel/daemon/runtime-pins.json to the values in spec section 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pins = JSON.parse(readFileSync(fileURLToPath(new URL('../panel/daemon/runtime-pins.json', import.meta.url)), 'utf8'));
const V = 'v24.24.0';

test('top level shape: only "node"', () => {
  assert.deepEqual(Object.keys(pins), ['node']);
  assert.deepEqual(Object.keys(pins.node).sort(), ['codename', 'mirror', 'official', 'platforms', 'signing', 'version']);
});

test('version, codename and base URLs', () => {
  assert.equal(pins.node.version, V);
  assert.equal(pins.node.codename, 'Krypton');
  assert.equal(pins.node.official, 'https://nodejs.org/dist/' + V + '/');
  assert.equal(pins.node.mirror, 'https://github.com/spendolas/gaffer-ae/releases/download/node-' + V + '/');
});

test('signing identities', () => {
  assert.deepEqual(pins.node.signing, { darwinTeamId: 'HX7739G8FX', windowsSigner: 'OpenJS Foundation' });
});

const expected = {
  'darwin-x64': {
    archive: 'node-v24.24.0-darwin-x64.tar.gz',
    archiveSha256: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
    member: 'node-v24.24.0-darwin-x64/bin/node',
    binaryBytes: 126295280,
    binarySha256: '2e7ddcf69ddc3c213d7bf1e9d01cfa979e8b2d55473968f74c3f2f8d7de987b1',
  },
  'darwin-arm64': {
    archive: 'node-v24.24.0-darwin-arm64.tar.gz',
    archiveSha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
    member: 'node-v24.24.0-darwin-arm64/bin/node',
    binaryBytes: 122846176,
    binarySha256: '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37',
  },
  'win-x64': {
    archive: 'node-v24.24.0-win-x64.zip',
    archiveSha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
    member: 'node-v24.24.0-win-x64/node.exe',
    binaryBytes: 91081032,
    binarySha256: '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e',
  },
};

test('exactly the three supported platforms', () => {
  assert.deepEqual(Object.keys(pins.node.platforms).sort(), Object.keys(expected).sort());
});

for (const [plat, want] of Object.entries(expected)) {
  test('platform ' + plat + ' equals the spec', () => {
    assert.deepEqual(pins.node.platforms[plat], want);
  });
}

test('every real hash is 64 lowercase hex; the only placeholder is the arm64 binary hash', () => {
  for (const [plat, p] of Object.entries(pins.node.platforms)) {
    assert.match(p.archiveSha256, /^[0-9a-f]{64}$/, plat + ' archiveSha256');
    if (p.binarySha256 === '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37') assert.equal(plat, 'darwin-arm64');
    else assert.match(p.binarySha256, /^[0-9a-f]{64}$/, plat + ' binarySha256');
  }
});
