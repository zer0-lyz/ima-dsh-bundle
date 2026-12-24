import { openSync, readSync, closeSync } from 'node:fs';

const ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
const NEEDLE = process.argv[2] || 'row-key-reserved';
const CONTEXT = Number(process.argv[3] || 200);
const MAX_HITS = Number(process.argv[4] || 4);
const PATH_FILTER = process.argv[5] || '';

const fd = openSync(ASAR, 'r');
const head = Buffer.alloc(16);
readSync(fd, head, 0, 16, 0);
const headerSize = head.readUInt32LE(4);
const jsonLen = head.readUInt32LE(12);
const jsonBuf = Buffer.alloc(jsonLen);
readSync(fd, jsonBuf, 0, jsonLen, 16);
const header = JSON.parse(jsonBuf.toString('utf8'));
const base = 8 + headerSize;

const files = [];
(function walk(node, prefix) {
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) walk(child, prefix ? `${prefix}/${name}` : name);
  } else if (typeof node.offset === 'string') {
    files.push({ path: prefix, offset: Number(node.offset), size: node.size });
  }
})(header, '');

console.error(`files=${files.length} base=${base}`);

let hits = 0;
for (const file of files) {
  if (hits >= MAX_HITS) break;
  if (!/\.(js|mjs|cjs)$/.test(file.path)) continue;
  if (PATH_FILTER && !file.path.includes(PATH_FILTER)) continue;
  if (file.size > 40_000_000) continue;
  const buf = Buffer.alloc(file.size);
  readSync(fd, buf, 0, file.size, base + file.offset);
  const text = buf.toString('utf8');
  const idx = text.indexOf(NEEDLE);
  if (idx === -1) continue;
  hits += 1;
  console.log(`\n=== ${file.path} (size=${file.size}, at=${idx}) ===`);
  console.log(text.slice(Math.max(0, idx - CONTEXT), idx + CONTEXT));
}
closeSync(fd);
console.error(`hits=${hits}`);
