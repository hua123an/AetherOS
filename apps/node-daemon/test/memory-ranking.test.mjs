import assert from 'node:assert/strict';
import { test } from 'vitest';
import { rankMemoryCandidates } from '../dist/memory-ranking.js';

test('memory retrieval favors distinctive evidence and deduplicates within scope', () => {
 const candidate=(id,text,identity=text,prior=0)=>({record:id,text,identity,prior,updatedAt:'2026-11-01T00:00:00Z'});
 const rows=[candidate('generic','project project project project','project',1000),candidate('specific','project rollback migration','rollback'),candidate('duplicate','project rollback migration','rollback'),candidate('unrelated','unrelated content')];
 const result=rankMemoryCandidates(rows,['project','rollback'],8);
 assert.equal(result[0],'specific');
 assert.equal(result.filter(id=>id==='specific'||id==='duplicate').length,1);
 assert.ok(!result.includes('unrelated'));
});
