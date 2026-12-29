// A disk-installed DSH skill shadows bundled runtime registration. Only a
// byte-for-byte known package skill may be updated by this explicitly invoked
// operation. Preserve custom content and never follow a symlink for replacement.
import {createHash,randomUUID} from 'node:crypto';
import {readFile,lstat,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {stateDir} from './state-dir.js';
const KNOWN=new Set([
 '73694b957c088869416272c40bd39256810991e0f21bb79bb50128af9c2917c9', // published 0.4.4 and earlier
 '2983a9c6a9db6fe0154ae3c7c34365d4d5125395b750ab72b989aea989eb9601',
 '830ae3b1688d0eb3a9b69dff94eda3d35765999d4250c56417ef81acd6f7b6dd',
 '9a19162407a6579fb808d6787269baac5aa39ead588a104a595eef53bc403611',
 'fa7b8eeb8a9284bc07ebeffe924757823e4ede76326d5881a4f613768c5be96e'
]);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
// Git/Windows can materialize CRLF without any semantic user edit. Compare
// only this exact line-ending normalization; backup the actual raw bytes.
const contentHash=bytes=>hash(Buffer.from(bytes.toString('utf8').replace(/\r\n/g,'\n'),'utf8'));
const skillHome=(env,home)=>stateDir({...env,IMA_GUIDE_STATE_DIR:undefined},home);
const bundled=()=>readFile(new URL('./skills/ima-knowledge-rag/SKILL.md',import.meta.url));
async function inspect(env=process.env,home){
 const root=skillHome(env,home),dir=join(root,'skills','ima-knowledge-rag'),dest=join(dir,'SKILL.md');
 const next=await bundled();
 try{
  const parent=await lstat(dir),file=await lstat(dest);
  if(!parent.isDirectory()||parent.isSymbolicLink()||!file.isFile()||file.isSymbolicLink()||file.size>128*1024)return {status:'custom',root,dest};
  const prev=await readFile(dest),digest=hash(prev),contentDigest=contentHash(prev);
  return {status:contentDigest===contentHash(next)?'current':KNOWN.has(contentDigest)?'managed_outdated':'custom',root,dest,prev,next,digest};
 }catch(e){return {status:e.code==='ENOENT'?'bundled_only':'unavailable',root,dest};}
}
export async function managedSkillStatus(env=process.env,home){try{return (await inspect(env,home)).status;}catch{return 'unavailable';}}
export async function syncManagedSkill(env=process.env,home){
 const s=await inspect(env,home);
 if(s.status!=='managed_outdated')return {status:s.status,updated:false};
 const backupDir=join(s.root,'ima-dsh-skill-backups');
 await mkdir(backupDir,{recursive:true,mode:0o700});
 const dirStat=await lstat(backupDir);if(!dirStat.isDirectory()||dirStat.isSymbolicLink())throw Error('Unsafe skill backup directory');
 const backup=join(backupDir,'ima-knowledge-rag-'+s.digest+'.md');
 try{await writeFile(backup,s.prev,{mode:0o600,flag:'wx'});}catch(e){
  if(e.code!=='EEXIST')throw Error('Could not retain original skill backup');
  const existing=await lstat(backup);if(!existing.isFile()||existing.isSymbolicLink()||hash(await readFile(backup))!==s.digest)throw Error('Could not retain original skill backup');
 }
 const tmp=join(dirname(s.dest),'.ima-knowledge-rag-'+randomUUID()+'.tmp');
 try{
  await writeFile(tmp,s.next,{mode:0o644,flag:'wx'});
  const check=await inspect(env,home);
  if(check.status!=='managed_outdated'||check.digest!==s.digest)throw Error('Skill changed during sync; left unchanged');
  await rename(tmp,s.dest);
 }finally{await rm(tmp,{force:true});}
 return {status:await managedSkillStatus(env,home),updated:true};
}
