'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const relativeFiles = new Set([
  manifest.runtime.entry,
  manifest.configPage || manifest.contributes.configPage,
  manifest.icon,
  ...manifest.contributes.tools.map((item) => item.inputSchema),
  ...manifest.contributes.skills.map((item) => item.file),
]);
for (const relative of relativeFiles) {
  if (!relative || !fs.existsSync(path.join(root, relative))) throw new Error(`Missing plugin file: ${relative}`);
}
for (const file of fs.readdirSync(path.join(root, 'schemas'))) {
  if (file.endsWith('.json')) JSON.parse(fs.readFileSync(path.join(root, 'schemas', file), 'utf8'));
}
const imageSchema = JSON.parse(fs.readFileSync(path.join(root, 'schemas/generate_image.input.json'), 'utf8'));
const videoSchema = JSON.parse(fs.readFileSync(path.join(root, 'schemas/generate_video.input.json'), 'utf8'));
const statusSchema = JSON.parse(fs.readFileSync(path.join(root, 'schemas/video_status.input.json'), 'utf8'));
if (!imageSchema.properties.prompt || !imageSchema.required.includes('prompt')) throw new Error('Image schema must require prompt');
if (!videoSchema.properties.prompt || !videoSchema.required.includes('prompt')) throw new Error('Video schema must require prompt');
if (videoSchema.properties.seconds.minimum !== 4 || videoSchema.properties.seconds.maximum !== 30) throw new Error('Video seconds schema limits are inconsistent');
if (statusSchema.properties.wait_seconds.minimum !== 0 || statusSchema.properties.wait_seconds.maximum !== 100) throw new Error('Video status wait range is inconsistent');
const runtime = spawnSync(process.execPath, ['--check', path.join(root, manifest.runtime.entry)], { encoding: 'utf8' });
if (runtime.status !== 0) throw new Error(runtime.stderr || 'Runtime syntax check failed');
const pageFiles = [...new Set([manifest.configPage || manifest.contributes.configPage, 'dist/pages/config.html'])];
for (const relativePage of pageFiles) {
  const htmlPath = path.join(root, relativePage);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const inlineScripts = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const match of inlineScripts) new Function(match[1]);
  for (const match of html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)) {
    const asset = match[1];
    if (/^(?:https?:|\/\/|\/__aicode\/|#|data:)/i.test(asset)) continue;
    const resolved = path.resolve(path.dirname(htmlPath), asset);
    if (!resolved.startsWith(root + path.sep) || !fs.existsSync(resolved)) throw new Error(`Missing or unsafe page asset in ${relativePage}: ${asset}`);
  }
}
const icon = fs.statSync(path.join(root, manifest.icon));
if (icon.size > 256 * 1024) throw new Error('Plugin icon exceeds 256 KiB');
const runtimeSource = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
if (!runtimeSource.includes('getPublicDownloadPolicy') || !runtimeSource.includes('isPrivateAddress')) throw new Error('Download security policy is missing');
console.log('Manifest references, schemas, runtime/page syntax, page assets, and icon checks passed.');
