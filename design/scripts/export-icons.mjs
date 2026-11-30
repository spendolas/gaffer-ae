#!/usr/bin/env node
// Export every variant of the Figma "Icon" COMPONENT_SET (246:4094, page Gaffer)
// to design/refs/svg/icon-<key>.svg, the input of build-icons.mjs.
// <key> is the variant value in camelCase: "Icon=Chevron Down" -> chevronDown.
//
// Usage:
//   GRIP_BRIDGE=/path/to/Grip/bridge/dist/index.js node design/scripts/export-icons.mjs
//   node design/scripts/build-icons.mjs
import { Client } from '../../panel/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../../panel/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SVG_DIR = join(__dirname, '..', 'refs', 'svg');
const ICON_SET = '246:4094';
const GRIP = process.env.GRIP_BRIDGE || '';
if (!GRIP) {
  console.error('GRIP_BRIDGE is not set. Point it at the grip bridge entrypoint.');
  process.exit(2);
}

function firstText(r) {
  const c = (r && r.content) || [];
  for (const p of c) if (p.type === 'text') return p.text;
  return '';
}
async function call(client, name, args) {
  const r = await client.callTool({ name, arguments: args || {} }, undefined, { timeout: 120000 });
  const text = firstText(r);
  if (r.isError) throw new Error(name + ' failed: ' + String(text).slice(0, 300));
  try { return JSON.parse(text); } catch { return text; }
}
function camel(value) {
  const words = value.trim().split(/\s+/);
  return words.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() : w.charAt(0).toUpperCase()) + w.slice(1)).join('');
}

mkdirSync(SVG_DIR, { recursive: true });
const client = new Client({ name: 'gaffer-export-icons', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: 'node', args: [GRIP], env: { ...process.env } }));
try {
  await call(client, 'set_active_file', { target: 'tc5ASMCGihXdPgtaMxub8t' });
  const set = await call(client, 'get_node', { nodeId: ICON_SET, depth: 1, properties: ['id', 'name', 'type', 'children'] });
  const variants = (set.children || []).filter((c) => /^Icon=/.test(c.name));
  if (!variants.length) throw new Error('no Icon= variants under ' + ICON_SET);
  const keys = [];
  for (const v of variants) {
    const key = camel(v.name.replace(/^Icon=/, ''));
    if (!/^[A-Za-z]+$/.test(key)) throw new Error('icon name does not map to a letters-only key: ' + v.name);
    const svg = await call(client, 'export_node', { nodeId: v.id, format: 'SVG' });
    const text = typeof svg === 'string' ? svg : (svg.data || svg.svg || '');
    const body = text.trim().startsWith('<') ? text : Buffer.from(text, 'base64').toString('utf8');
    writeFileSync(join(SVG_DIR, 'icon-' + key + '.svg'), body);
    keys.push(key);
  }
  console.log('exported ' + keys.length + ' icons: ' + keys.join(', '));
} finally {
  await client.close();
}
