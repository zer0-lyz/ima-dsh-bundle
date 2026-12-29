/** Build and check the actual distributable, never the linked checkout. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'ima-verify-pack-'));
const outIndex = process.argv.indexOf('--out-dir');
const output = outIndex < 0 ? null : path.resolve(process.argv[outIndex + 1]);
const env = { PATH: process.env.PATH, HOME: path.join(temp, 'home'), USERPROFILE: path.join(temp, 'home'), DSH_HOME: path.join(temp, 'dsh') };
if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
const run = (command, args, options = {}) => {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error(`${command} failed (${r.status}): ${r.stderr}`);
  return r.stdout;
};
try {
  const npmArgs = ['pack', '--ignore-scripts', '--json', '--pack-destination', temp, '--cache', path.join(temp, 'npm-cache')];
  const packed = JSON.parse(process.env.npm_execpath
    ? run(process.execPath, [process.env.npm_execpath, ...npmArgs], { cwd: root })
    : run(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd: root, shell: process.platform === 'win32' }));
  assert.equal(packed.length, 1);
  const archive = path.join(temp, packed[0].filename);
  const actual = new Set(run('tar', ['-tzf', archive]).split(/\r?\n/).filter(Boolean));
  for (const name of actual) assert.ok(name.startsWith('package/') && !name.split('/').includes('..'), `Unexpected archive path: ${name}`);
  const rootFiles = (await readdir(root, { withFileTypes: true })).filter(x => x.isFile() && x.name.endsWith('.js')).map(x => x.name);
  const required = [...rootFiles, 'package.json', 'README.md', 'CHANGELOG.md', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'skills/ima-knowledge-rag/SKILL.md', 'bridge/LICENSE', 'bridge/server.mjs', 'bridge/vendor/mcp-server.js', 'bridge/vendor/mcp-stdio.js', 'bridge/vendor/mcp-types.js', 'scripts/install-skill.mjs'];
  for (const name of required) assert.ok(actual.has(`package/${name}`), `Missing from packed archive: ${name}`);
  run('tar', ['-xzf', archive, '-C', temp]);
  const packageDir = path.join(temp, 'package');
  const manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'ima-dsh-bundle');
  assert.equal(manifest.version, packed[0].version);
  for (const name of actual) {
    if (!/\.[cm]?js$/.test(name)) continue;
    const source = await readFile(path.join(temp, name), 'utf8');
    run(process.execPath, ['--check', path.join(temp, name)], { env });
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), match[1]));
      assert.ok(actual.has(target), `Packed module ${name} references missing ${target}`);
    }
  }
  await mkdir(env.HOME);
  const pluginSmoke = `import assert from 'node:assert/strict'; import {apply} from './index.js'; const tools=[],skills=[],routes=[]; apply({effect:f=>f(),get:k=>k==='skills'?{register:s=>{skills.push(s.name);return()=>{}}}:k==='connection'?{fetch:{register:r=>{routes.push(r.path);return()=>{}}}}:undefined,tools:{register:t=>{tools.push(t.name);return()=>{}}}}); assert.deepEqual(tools,['ima_dsh_status','ima_selected_knowledge_base','ima_ask_with_sources']); assert.ok(skills.includes('ima-knowledge-rag')); assert.ok(routes.includes('/api/ima-guide/selection')); assert.ok(routes.includes('/api/ima-guide/workspace')&&routes.includes('/api/ima-guide/workspace/evidence')&&routes.includes('/api/ima-guide/skill/sync'));`;
  run(process.execPath, ['--input-type=module', '-e', pluginSmoke], { cwd: packageDir, env });
  const isolationSmoke = `import assert from 'node:assert/strict'; import {setSelection,getSelection} from './selection.js'; import {saveDraft,readDraft,clearDraft} from './draft.js'; const original = process.env.DSH_HOME; await setSelection('same-id',[{id:'synthetic-a'}]); await saveDraft({path:'synthetic-a'}); process.env.DSH_HOME=original+'-b'; assert.equal((await getSelection('same-id')).selection,null); assert.equal(await readDraft(),null); await setSelection('same-id',[{id:'synthetic-b'}]); await saveDraft({path:'synthetic-b'}); await setSelection('same-id',[]); await clearDraft(); process.env.DSH_HOME=original; assert.equal((await getSelection('same-id')).selection.id,'synthetic-a'); assert.equal((await readDraft()).path,'synthetic-a');`;
  run(process.execPath, ['--input-type=module', '-e', isolationSmoke], { cwd: packageDir, env });
  const bridgeInput = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pack-smoke', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ].map(x => JSON.stringify(x)).join('\n') + '\n';
  const responses = run(process.execPath, ['bridge/server.mjs'], { cwd: packageDir, env, input: bridgeInput }).trim().split(/\r?\n/).map(x => JSON.parse(x));
  assert.ok(responses.find(x => x.id === 1)?.result?.serverInfo);
  const tools = responses.find(x => x.id === 2)?.result?.tools?.map(t => t.name) || [];
  assert.ok(tools.includes('ask_knowledge_base') && tools.includes('list_knowledge_bases_full') && tools.includes('preview_knowledge_file') && tools.includes('search_knowledge') && tools.includes('list_knowledge_files'));
  const digest = createHash('sha256').update(await readFile(archive)).digest('hex');
  console.log(`${manifest.name}@${manifest.version}: packed modules, syntax, mock registration, state isolation and isolated MCP handshake passed (${tools.length} tools).`);
  console.log(`SHA-256 ${digest}`);
  if (output) {
    await mkdir(output, { recursive: true });
    for (const name of [packed[0].filename, `local-ima-dsh-bundle-${manifest.version}.tgz`, 'local-ima-dsh-bundle.tgz']) {
      await copyFile(archive, path.join(output, name));
      console.log(`Prepared ${name}`);
    }
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
