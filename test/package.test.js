import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('package files list covers every root module and the bundled bridge', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const entries = await readdir(ROOT, { withFileTypes: true });
  const modules = entries.filter(entry => entry.isFile() && entry.name.endsWith('.js')).map(entry => entry.name);
  assert.ok(modules.includes('draft.js'));
  for (const name of modules) assert.ok(pkg.files.includes(name), `${name} is missing from package.json files`);
  assert.ok(pkg.files.includes('skills/ima-knowledge-rag/SKILL.md') || pkg.files.includes('skills'));
  assert.ok(pkg.files.includes('bridge'));
});
