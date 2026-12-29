#!/usr/bin/env node
// 把仓库里附带的 DSH skill 安装到本机 DSH 技能目录。
// 用法：node scripts/install-skill.mjs [--force]
//   默认跳过已存在的同名 skill；--force 覆盖。
//   目标目录默认 ~/.dsh/skills，可用 DSH_HOME 覆盖。
import { syncManagedSkill } from '../managed-skill.js';
import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, '..', 'skills');
const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
const target = join(dshHome, 'skills');
const force = process.argv.includes('--force');
if(process.argv.includes('--update-managed')){
  const result=await syncManagedSkill();console.log(JSON.stringify(result));
  if(result.status==='custom'||result.status==='unavailable')process.exitCode=2;
  process.exit();
}

const exists = async (path) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

if (!(await exists(source))) {
  console.error(`没有找到随包附带的 skill 目录：${source}`);
  process.exit(1);
}

await mkdir(target, { recursive: true });
const names = (await readdir(source, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

let installed = 0;
let skipped = 0;
for (const name of names) {
  const dest = join(target, name);
  if ((await exists(dest)) && !force) {
    console.log(`跳过 ${name}（已存在；需要覆盖请加 --force）`);
    skipped += 1;
    continue;
  }
  await cp(join(source, name), dest, { recursive: true, force: true });
  console.log(`已安装 ${name} → ${dest}`);
  installed += 1;
}

console.log(`完成：安装 ${installed} 个，跳过 ${skipped} 个。技能目录：${target}`);
