'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const required = [
  manifest.runtime.entry,
  manifest.configPage || manifest.contributes.configPage,
  manifest.contributes.tools[0].inputSchema,
  manifest.contributes.tools[1].inputSchema,
  manifest.contributes.tools[2].inputSchema,
  manifest.icon,
  ...manifest.contributes.skills.map((item) => item.file),
];
for (const relative of required) {
  if (!fs.existsSync(path.join(root, relative))) throw new Error(`Missing plugin file: ${relative}`);
}
const runtime = spawnSync(process.execPath, ['--check', path.join(root, manifest.runtime.entry)], { encoding: 'utf8' });
if (runtime.status !== 0) throw new Error(runtime.stderr || 'Runtime syntax check failed');
for (const file of fs.readdirSync(path.join(root, 'schemas'))) {
  if (file.endsWith('.json')) JSON.parse(fs.readFileSync(path.join(root, 'schemas', file), 'utf8'));
}
const icon = fs.statSync(path.join(root, manifest.icon));
if (icon.size > 256 * 1024) throw new Error('Plugin icon exceeds 256 KiB');
console.log('Manifest references, schemas, runtime syntax, and icon checks passed.');
