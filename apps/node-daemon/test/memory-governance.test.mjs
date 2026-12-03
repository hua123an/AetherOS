import assert from 'node:assert/strict';
import { mkdir, mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';

test('memory access rules apply to recall and summaries, and restores reject concurrent edits',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aether-memory-governance-'));process.env.AETHER_DIR=dir;
 try{
  const {initializeNodeDatabase}=await import('../dist/database.js');const memory=await import('../dist/memory-ops.js');const {memoryOverview}=await import('../dist/memory-overview.js');await initializeNodeDatabase();
  memory.writeMemoryEntry({cwd:dir,type:'decision',key:'database',value:'Use postgres rollback plan'});
  let entry=memory.memoryGovernanceRecords(dir)[0];
  memory.writeMemoryEntry({cwd:dir,type:'decision',key:'database',value:'Use sqlite rollback plan'});
  const history=memory.memoryRevisionHistory(entry.id,dir);assert.equal(history.length,1);assert.match(history[0].value,/postgres/);
  assert.equal(history[0].attributionType,'requirement_change');assert.equal(history[0].attributionScope,'project');assert.ok(JSON.parse(history[0].evidenceJson).length);
  assert.throws(()=>memory.restoreMemoryRevision(entry.id,history[0].id,dir,entry.version),/changed/);
  entry=memory.memoryGovernanceRecords(dir)[0];memory.restoreMemoryRevision(entry.id,history[0].id,dir,entry.version);
  const restoredHistory=memory.memoryRevisionHistory(entry.id,dir);assert.equal(restoredHistory.length,2);assert.equal(restoredHistory[0].attributionType,'rollback');
  memory.configureMemoryAccess(entry.id,'owner','restricted',['reviewer']);
  assert.equal(memory.selectContextMemories(dir,'rollback',8,'stranger').length,0);
  assert.equal(memory.selectContextMemories(dir,'rollback',8,'reviewer').length,1);
  assert.equal(memoryOverview(dir,'stranger')[0].items.length,0);
  assert.equal(memoryOverview(dir,'reviewer')[0].items.length,1);
  memory.configureMemoryAccess(entry.id,'owner','private',[]);
  assert.equal(memory.selectContextMemories(dir,'rollback',8,'reviewer').length,0);
  assert.equal(memory.selectContextMemories(dir,'rollback',8,'owner').length,1);
  const storage=await import('../dist/storage.js');
  storage.upsertPersonalMemory({id:'pref-test',category:'preference',content:'first preference'});
  storage.upsertPersonalMemory({id:'pref-test',category:'preference',content:'updated preference'});
  const preferenceHistory=memory.memoryRevisionHistory('pref-test',dir);assert.equal(preferenceHistory.length,1);assert.equal(preferenceHistory[0].attributionType,'manual_edit');assert.equal(preferenceHistory[0].attributionScope,'global');
  const prefVersion=memory.memoryGovernanceRecords(dir).find((item)=>item.id==='pref-test').version;
  memory.restoreMemoryRevision('pref-test',preferenceHistory[0].id,dir,prefVersion,{type:'rollback',scope:'global',evidence:['user_requested_rollback']});
  const prefDb=new DatabaseSync(join(dir,'aether.db'));assert.equal(prefDb.prepare("SELECT content FROM personal_memories WHERE id='pref-test'").get().content,'first preference');prefDb.close();
  const database=new DatabaseSync(join(dir,'aether.db'));
  const now=new Date().toISOString();
  database.prepare("INSERT INTO memory_entries(id,cwd,scope,entry_type,key,value,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run('kept',dir,'project','fact','same','keep this',null,now,now);
  database.prepare("INSERT INTO memory_entries(id,cwd,scope,entry_type,key,value,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run('extra',dir,'project','fact','another','keep that',null,now,now);
  database.prepare("INSERT INTO personal_memories(id,category,content,source,confidence,importance,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)").run('expired','temporary','old','test',1,1,now,now,'2000-01-01T00:00:00.000Z');
  database.close();
  const result=memory.maintainMemory(dir);
  assert.equal(result.project.merged,0);assert.equal(result.project.pruned,1);
  assert.equal(memory.memoryGovernanceRecords(dir).length,4);
  const verify=new DatabaseSync(join(dir,'aether.db'));assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM personal_memories WHERE id='expired'").get().n,0);verify.close();
 }finally{delete process.env.AETHER_DIR;await rm(dir,{recursive:true,force:true});}
});
