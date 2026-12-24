'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const targets = [
  ['src/main.js', 'dist/main.js'],
  ['src/pages/config.html', 'pages/config.html'],
  ['src/pages/config.html', 'dist/pages/config.html'],
  ['icons/free-media.png', 'dist/icons/free-media.png'],
  ['icons/free-media.png', 'dist/icons/free-media.png'],
];

for (const [source, target] of targets) {
  const from = path.join(root, source);
  const to = path.join(root, target);
  if (!fs.existsSync(from)) throw new Error(`Missing source file: ${source}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

console.log('Built plugin runtime and config page.');
