import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { openTurn } from './worker.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function fixture() {
  const directory=await mkdtemp(join(tmpdir(),'aether-pi-durable-'));
  const faux=fauxProvider({api:'aether-test-faux'});
  const models=createModels();models.setProvider(faux.provider);
  const request={directory,cwd:directory,turnKey:'turn-1',revision:null,history:[],content:'hello',
    instructions:'test',maxTools:8,timeBudget:20,modelRef:{provider:'faux',modelId:'faux-1'},spec:{id:'faux-1',reasoning:false}};
  return {request,faux,models,cleanup:()=>rm(directory,{recursive:true,force:true})};
}

function openTestTurn(request,emit,models,onControl) {
  return openTurn(request,emit,models,onControl,async()=>({allow:true}));
}

test('reopening a settled request ID returns its answer without another model call',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage('remembered answer')]);
    let events=[];
    let turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    assert.equal(events.at(-1).text,'remembered answer');
    await turn.acknowledge('revision-1');await turn.close();
    const calls=f.faux.state.callCount;
    events=[];
    turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    assert.equal(events.at(-1).text,'remembered answer');
    assert.equal(f.faux.state.callCount,calls);
    assert.equal(events.filter(event=>event.type==='message').length,0,'acknowledged entries must not be mirrored again');
    await turn.acknowledge('revision-1');await turn.close();
  } finally {await f.cleanup();}
});

test('Aether host tools execute through the Rust host request path',async()=>{
  const f=await fixture();
  try {
    f.request.hostTools=[{name:'read',description:'Read a file through AetherOS',replay:'safe',
      inputSchema:{type:'object',properties:{path:{type:'string'}},required:['path']}}];
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('aether__read',{path:'README.md'}),{stopReason:'toolUse'}),
      fauxAssistantMessage('shared tool finished')
    ]);
    const events=[];const hostCalls=[];
    const turn=await openTurn(f.request,event=>events.push(event),f.models,undefined,async request=>{
      if(request.action==='host_tool_call') {
        hostCalls.push(request);
        return {output:'Read through shared ToolRegistry',isError:false};
      }
      if(request.action==='tool_result') return {content:request.content,isError:false};
      return {allow:true};
    });
    assert.equal(hostCalls.length,1);
    assert.equal(hostCalls[0].toolName,'read');
    assert.equal(hostCalls[0].input.path,'README.md');
    assert.equal(events.at(-1).text,'shared tool finished');
    await turn.acknowledge('revision-1');await turn.close();
  } finally {await f.cleanup();}
});

test('Jev blocked results switch to no-tools synthesis and restore tools for the next turn',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write',{path:'guarded.txt',content:'verified detail'}),{stopReason:'toolUse'}),
      (transcript)=>{
        const results=transcript.messages.filter(message=>message.role==='toolResult');
        assert(results.some(message=>message.content.some(part=>part.type==='text' && part.text.includes('Do not call tools again'))));
        return fauxAssistantMessage('Final synthesis after Jev blocked further tools');
      }
    ]);
    const calls=[];const events=[];
    let turn=await openTurn(f.request,event=>events.push(event),f.models,undefined,async request=>{
      calls.push(request.action);
      if(request.action==='tool_result') return {content:request.content,isError:true,jevBlocked:true};
      return {allow:true};
    });
    assert.equal(await readFile(join(f.request.directory,'guarded.txt'),'utf8'),'verified detail');
    assert.equal(events.at(-1).text,'Final synthesis after Jev blocked further tools');
    assert.equal(events.find(event=>event.type==='done').aborted,false);
    assert.deepEqual(calls,['tool_call','tool_result']);
    await turn.acknowledge('guarded-turn');await turn.close();

    f.request={...f.request,turnKey:'turn-2',revision:'revision-2',content:'continue with tools'};
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write',{path:'next-turn.txt',content:'tools restored'}),{stopReason:'toolUse'}),
      fauxAssistantMessage('Next turn completed')
    ]);
    const next=[];turn=await openTestTurn(f.request,event=>next.push(event),f.models);
    assert.equal(await readFile(join(f.request.directory,'next-turn.txt'),'utf8'),'tools restored');
    assert.equal(next.at(-1).text,'Next turn completed');
    await turn.acknowledge('next-turn');await turn.close();
  } finally {await f.cleanup();}
});

test('a natural continue intent stays an ordinary turn when no durable task is pending',async()=>{
  const f=await fixture();
  try {
    f.request={...f.request,mode:'resume_if_pending',content:'继续'};
    f.faux.setResponses([fauxAssistantMessage('There is no pending task; this is a normal turn.')]);
    const events=[];const turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    assert.equal(events.at(-1).text,'There is no pending task; this is a normal turn.');
    assert.equal(events.find(event=>event.type==='done').aborted,false);
    await turn.acknowledge('ordinary-continue');await turn.close();
  } finally {await f.cleanup();}
});

test('a lost mirror acknowledgement replays the same entry IDs without rerunning the model',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage('stored before ack')]);
    const first=[];let turn=await openTestTurn(f.request,event=>first.push(event),f.models);
    await turn.close(); // simulate a dead host before its durable journal ACK
    const count=f.faux.state.callCount;
    const second=[];turn=await openTestTurn(f.request,event=>second.push(event),f.models);
    assert.equal(f.faux.state.callCount,count);
    assert.deepEqual(second.filter(e=>e.type==='message').map(e=>e.entryId),first.filter(e=>e.type==='message').map(e=>e.entryId));
    await turn.acknowledge('revision-1');await turn.close();
  } finally {await f.cleanup();}
});

test('a journal handoff imports original roles before starting the next task',async()=>{
  const f=await fixture();
  try {
    f.request.history=[{role:'user',content:'native history marker',timestamp:1}];f.request.revision='native-1';
    f.faux.setResponses([(context)=>{assert(context.messages.some(m=>m.role==='user' && m.content==='native history marker'));
      return fauxAssistantMessage('first answer');}]);
    let turn=await openTestTurn(f.request,()=>{},f.models);await turn.acknowledge('durable-1');await turn.close();
    f.request={...f.request,turnKey:'turn-2',revision:'native-2',history:[{role:'user',content:'another native marker',timestamp:2}]};
    f.faux.setResponses([(context)=>{assert(context.messages.some(m=>m.role==='user' && m.content==='another native marker'));
      return fauxAssistantMessage('second answer');}]);
    turn=await openTestTurn(f.request,()=>{},f.models);await turn.acknowledge('durable-2');await turn.close();
  } finally {await f.cleanup();}
});

test('stop interrupts an actual running bash task',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('bash',{command:'sleep 30'}),{stopReason:'toolUse'})]);
    let abort;let stopping;const events=[];const start=Date.now();
    const turn=await openTestTurn(f.request,event=>{events.push(event);
      if(event.event?.type==='tool_execution_start') stopping=setTimeout(()=>void abort(),150);
    },f.models,control=>{abort=control;});
    clearTimeout(stopping);
    assert(events.some(event=>event.type==='done' && event.aborted));
    assert(Date.now()-start<10000,'stop must interrupt execution rather than just stop waiting');
    await turn.acknowledge('aborted');await turn.close();
  } finally {await f.cleanup();}
});

test('the persisted wall-clock deadline interrupts a running task',async()=>{
  const f=await fixture();
  try {
    f.request.timeBudget=0.25;
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('bash',{command:'sleep 30'}),{stopReason:'toolUse'})]);
    const events=[];const start=Date.now();
    let turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    assert(events.some(event=>event.type==='aborting'));
    assert(events.some(event=>event.type==='done' && event.aborted));
    assert(Date.now()-start<5000);
    assert.equal(events.find(event=>event.type==='done').reason,'time budget reached');
    await turn.acknowledge('timed-out',false);await turn.close();

    f.request={...f.request,mode:'resume_if_pending',content:'继续',timeBudget:5};
    f.faux.setResponses([fauxAssistantMessage('resumed after time budget')]);
    const resumed=[];turn=await openTestTurn(f.request,event=>resumed.push(event),f.models);
    assert.equal(resumed.at(-1).text,'resumed after time budget');
    assert.equal(resumed.find(event=>event.type==='done').aborted,false);
    await turn.acknowledge('resumed');await turn.close();
  } finally {await f.cleanup();}
});

test('the tool budget prevents a second file write',async()=>{
  const f=await fixture();
  try {
    f.request.maxTools=1;
    f.faux.setResponses([fauxAssistantMessage([
      fauxToolCall('write',{path:'first.txt',content:'one'}),
      fauxToolCall('write',{path:'second.txt',content:'two'})],{stopReason:'toolUse'})]);
    const events=[];const turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    assert.equal(await readFile(join(f.request.directory,'first.txt'),'utf8'),'one');
    await assert.rejects(readFile(join(f.request.directory,'second.txt')),{code:'ENOENT'});
    assert(events.some(event=>event.type==='done' && event.aborted));
    assert.equal(events.find(event=>event.type==='done').reason,'tool budget reached');
    await turn.acknowledge('budgeted');await turn.close();
  } finally {await f.cleanup();}
});

test('configured MCP tools execute through durable tool tasks',async()=>{
  const f=await fixture();
  try {
    f.request.mcpServers=[{name:'echo',command:process.execPath,args:[new URL('./mcp-fixture-server.mjs',import.meta.url).pathname],env:{}}];
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('mcp__echo__echo',{message:'hello'}),{stopReason:'toolUse'}),fauxAssistantMessage('MCP finished')]);
    const events=[];const turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    const result=events.find(event=>event.type==='message' && event.message.role==='toolResult');
    assert(result,'the MCP call result is journal-visible');
    assert.equal(result.message.content[0].text,'mcp:hello');
    await turn.acknowledge('mcp');await turn.close();
  } finally {await f.cleanup();}
});

test('stop cancels an in-flight MCP request instead of waiting for its 120s idle timeout',async()=>{
  const f=await fixture();
  let turn;let closed=false;let stopTask;
  try {
    const marker=join(f.request.directory,'mcp-cancel.log');
    f.request.mcpServers=[{name:'slow',command:process.execPath,args:[new URL('./mcp-fixture-server.mjs',import.meta.url).pathname],
      env:{AETHER_MCP_CANCEL_MARKER:marker}}];
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('mcp__slow__wait',{}),{stopReason:'toolUse'})]);
    let abort;const events=[];const start=Date.now();
    turn=await openTestTurn(f.request,event=>{
      events.push(event);
      if(event.event?.type==='tool_execution_start' && !stopTask) {
        stopTask=(async()=>{
          for(let attempt=0;attempt<100;attempt++) {
            const text=await readFile(marker,'utf8').catch(()=> '');
            if(text.includes('started')) { await abort(); return true; }
            await delay(50);
          }
          await abort();
          return false;
        })();
      }
    },f.models,control=>{abort=control;});
    assert.equal(await stopTask,true,'the test MCP tool must have started before cancellation');
    assert(events.some(event=>event.type==='done' && event.aborted));
    assert(Date.now()-start<10000,'MCP cancellation must not wait for the request timeout');
    let markerText='';
    for(let attempt=0;attempt<40;attempt++) {
      markerText=await readFile(marker,'utf8').catch(()=> '');
      if(markerText.includes('cancelled')) break;
      await delay(50);
    }
    assert.match(markerText,/started/);
    assert.match(markerText,/cancelled/,'the MCP server must receive notifications/cancelled');
    await turn.acknowledge('mcp-cancelled');await turn.close();closed=true;
  } finally {
    if(turn&&!closed) await turn.close().catch(()=>{});
    await f.cleanup();
  }
});

test('scheduled wake-ups are persisted as inspectable task graph nodes',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('schedule_wakeup',{afterSeconds:3600,prompt:'check in'}),{stopReason:'toolUse'}),fauxAssistantMessage('Scheduled')]);
    const firstEvents=[];const turn=await openTestTurn(f.request,event=>firstEvents.push(event),f.models);
    await turn.acknowledge('scheduled');await turn.close();
    assert(!firstEvents.some(event=>event.type==='event' && event.event?.type==='error'),JSON.stringify(firstEvents));
    assert(firstEvents.some(event=>event.type==='message' && event.message.role==='toolResult'),JSON.stringify(firstEvents));
    assert.match(firstEvents.find(event=>event.type==='message' && event.message.role==='toolResult').message.content.map(p=>p.text || '').join(' '),/Scheduled durable wake-up/);
    const events=[];const inspect=await openTestTurn({...f.request,turnKey:'tasks',mode:'tasks'},event=>events.push(event),f.models);
    const response=events.find(event=>event.type==='message');
    assert.match(response.message.content[0].text,/aether\.scheduled-wakeup/);
    assert.match(response.message.content[0].text,/sleeping/);
    await inspect.acknowledge('tasks');await inspect.close();
  } finally {await f.cleanup();}
});

test('a due scheduled task wakes the conversation and submits its follow-up',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('schedule_wakeup',{afterSeconds:1,prompt:'check the build'}),{stopReason:'toolUse'}),fauxAssistantMessage('Scheduled')]);
    const first=[];const turn=await openTestTurn(f.request,event=>first.push(event),f.models);
    const result=first.find(event=>event.type==='message' && event.message.role==='toolResult');
    const taskId=result.message.content.map(part=>part.text || '').join(' ').match(/Scheduled durable wake-up (\d+)/)[1];
    await turn.acknowledge('scheduled');await turn.close();
    await delay(1100);
    f.faux.setResponses([fauxAssistantMessage('The scheduled check is complete.')]);
    const events=[];const wake=await openTestTurn({...f.request,turnKey:'wake',mode:'wake',scheduleIds:[taskId]},event=>events.push(event),f.models);
    const status=[];const check=await openTestTurn({...f.request,turnKey:'tasks',mode:'tasks'},event=>status.push(event),f.models);
    await check.acknowledge('tasks');await check.close();
    assert(events.some(event=>event.type==='message' && event.message.role==='user' && JSON.stringify(event.message).includes('check the build')),JSON.stringify({events,status}));
    assert(events.some(event=>event.type==='message' && event.message.role==='assistant' && JSON.stringify(event.message).includes('scheduled check is complete')));
    await wake.acknowledge('wake');await wake.close();
  } finally {await f.cleanup();}
});

test('a due scheduled follow-up uses the shared turn budget instead of a fixed worker deadline',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('schedule_wakeup',{afterSeconds:1,prompt:'check the build'}),{stopReason:'toolUse'}),fauxAssistantMessage('Scheduled')]);
    const first=[];const turn=await openTestTurn(f.request,event=>first.push(event),f.models);
    const result=first.find(event=>event.type==='message' && event.message.role==='toolResult');
    const taskId=result.message.content.map(part=>part.text || '').join(' ').match(/Scheduled durable wake-up (\d+)/)[1];
    await turn.acknowledge('scheduled');await turn.close();
    await delay(1100);

    f.request.timeBudget=0.25;
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('bash',{command:'sleep 30'}),{stopReason:'toolUse'})]);
    const events=[];const start=Date.now();
    const wake=await openTestTurn({...f.request,turnKey:'wake',mode:'wake',scheduleIds:[taskId]},event=>events.push(event),f.models);
    const done=events.find(event=>event.type==='done');
    assert(done?.aborted,JSON.stringify(events));
    assert.equal(done.reason,'time budget reached');
    assert(Date.now()-start<5000,'the explicit turn budget must interrupt a running scheduled follow-up');
    await wake.acknowledge('wake',false);await wake.close();

    const status=[];const inspect=await openTestTurn({...f.request,turnKey:'tasks-after-timeout',mode:'tasks'},event=>status.push(event),f.models);
    const taskList=status.find(event=>event.type==='message').message.content[0].text;
    assert.match(taskList,/aether\.scheduled-wakeup.*"status":"terminal".*"outcome":\{"status":"aborted"/,
      'a wake whose follow-up was interrupted must retain an aborted outcome');
    await inspect.acknowledge('tasks-after-timeout');await inspect.close();
  } finally {await f.cleanup();}
});

test('a child task durably queues its conversation follow-up',async()=>{
  const f=await fixture();
  try {
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall('spawn_subtask',{prompt:'inspect the build'}),{stopReason:'toolUse'}),fauxAssistantMessage('Parent complete')]);
    const events=[];const turn=await openTestTurn(f.request,event=>events.push(event),f.models);
    const result=events.find(event=>event.type==='message' && event.message.role==='toolResult');
    assert.match(result.message.content.map(part=>part.text || '').join(' '),/Created durable child task/);
    await turn.acknowledge('child');await turn.close();
    const status=[];const inspect=await openTestTurn({...f.request,turnKey:'tasks',mode:'tasks'},event=>status.push(event),f.models);
    assert.match(status.find(event=>event.type==='message').message.content[0].text,/aether\.child-subtask/);
    await inspect.acknowledge('tasks');await inspect.close();
  } finally {await f.cleanup();}
});

for (const mode of ['resume','abort']) test(`a killed process can ${mode} without repeating an unsafe tool effect`,async()=>{
  const f=await fixture();
  f.request.timeBudget=1; // Let the persisted deadline expire while the worker is dead.
  const child=spawn(process.execPath,[new URL('./crash-fixture.mjs',import.meta.url).pathname,JSON.stringify(f.request)],
    {detached:true,stdio:['ignore','ignore','pipe']});
  const exited=once(child,'exit');let diagnostics='';child.stderr.on('data',chunk=>{diagnostics+=chunk;});
  try {
    let effect;
    for(let attempt=0;attempt<100;attempt++) {
      effect=await readFile(join(f.request.directory,'effect.txt'),'utf8').catch(()=>null);
      if(effect) break;
      if(child.exitCode!==null) throw new Error(diagnostics);
      await delay(50);
    }
    assert.equal(effect,'effect\n',diagnostics);
    process.kill(-child.pid,'SIGKILL');await exited;
    await delay(2300);
    assert.equal(await readFile(join(f.request.directory,'effect.txt'),'utf8'),'effect\n',
      'the crashed worker must not leave an orphan shell producing side effects');
    f.request.timeBudget=20; // An explicit resume grants a fresh allowance.
    f.faux.setResponses([fauxAssistantMessage('recovered after crash')]);
    // A new input must not quietly take ownership of a different pending task.
    await assert.rejects(openTestTurn({...f.request,turnKey:'new-turn'},()=>{},f.models),/durable_turn_pending/);
    const events=[];
    const turn=await openTestTurn({...f.request,turnKey:'control-command',mode},event=>events.push(event),f.models);
    if(mode==='resume') assert.equal(events.at(-1).text,'recovered after crash');
    else {assert.equal(events.at(-1).aborted,true);assert.equal(f.faux.state.callCount,0,'abort must not ask the model to continue');}
    assert.equal(await readFile(join(f.request.directory,'effect.txt'),'utf8'),'effect\n');
    assert(events.some(event=>event.type==='message' && event.message.role==='toolResult' && event.message.isError),
      'an unsafe interrupted tool must return an interruption result');
    await turn.acknowledge('recovered');await turn.close();
  } finally {
    if(child.exitCode===null && child.signalCode===null) {process.kill(-child.pid,'SIGKILL');await exited;}
    await f.cleanup();
  }
});
