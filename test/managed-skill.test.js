import {test} from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {managedSkillStatus,syncManagedSkill} from '../managed-skill.js';
test('explicit managed sync never replaces custom or symlink skill, no fallback to another home',async t=>{
 const home=await mkdtemp(join(tmpdir(),'ima-skill-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const root=join(home,'dsh'),dir=join(root,'skills','ima-knowledge-rag'),file=join(dir,'SKILL.md'),env={DSH_HOME:root,IMA_GUIDE_STATE_DIR:join(home,'other')};
 assert.equal(await managedSkillStatus(env,home),'bundled_only');
 await mkdir(dir,{recursive:true});await writeFile(file,'custom edits');
 assert.equal(await managedSkillStatus(env,home),'custom');assert.equal((await syncManagedSkill(env,home)).updated,false);assert.equal(await readFile(file,'utf8'),'custom edits');
 await rm(file);await symlink(join(home,'other-custom'),file);
 assert.equal(await managedSkillStatus(env,home),'custom');assert.equal((await syncManagedSkill(env,home)).updated,false);
});
test('known published skill is backed up and atomically synced; custom edits are retained',async t=>{
 const home=await mkdtemp(join(tmpdir(),'ima-managed-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const root=join(home,'dsh'),dir=join(root,'skills','ima-knowledge-rag'),file=join(dir,'SKILL.md'),env={DSH_HOME:root};
 const old=await readFile(new URL('./fixtures/ima-0.4.4-SKILL.md',import.meta.url));await mkdir(dir,{recursive:true});await writeFile(file,old);const rawDigest=createHash('sha256').update(old).digest('hex');
 assert.equal(await managedSkillStatus(env,home),'managed_outdated');
 const res=await syncManagedSkill(env,home);assert.deepEqual(res,{status:'current',updated:true});
 assert.deepEqual(await readFile(join(root,'ima-dsh-skill-backups','ima-knowledge-rag-'+rawDigest+'.md')),old);
 assert.match(await readFile(file,'utf8'),/search_id/);assert.equal((await syncManagedSkill(env,home)).updated,false);
 await writeFile(file,'custom after update');assert.equal((await syncManagedSkill(env,home)).status,'custom');
});

test('CRLF-only Windows checkout is recognized as a known skill with exact raw backup',async t=>{
 const home=await mkdtemp(join(tmpdir(),'ima-crlf-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const root=join(home,'dsh'),dir=join(root,'skills','ima-knowledge-rag'),file=join(dir,'SKILL.md'),env={DSH_HOME:root};
 const old=Buffer.from((await readFile(new URL('./fixtures/ima-0.4.4-SKILL.md',import.meta.url),'utf8')).replace(/\r?\n/g,'\r\n'));
 await mkdir(dir,{recursive:true});await writeFile(file,old);
 assert.equal(await managedSkillStatus(env,home),'managed_outdated');assert.equal((await syncManagedSkill(env,home)).status,'current');
 const digest=createHash('sha256').update(old).digest('hex');
 assert.deepEqual(await readFile(join(root,'ima-dsh-skill-backups','ima-knowledge-rag-'+digest+'.md')),old);
 const userEdited=Buffer.concat([old,Buffer.from('custom\r\n')]);await writeFile(file,userEdited);assert.equal((await syncManagedSkill(env,home)).status,'custom');
});
