import { createInterface } from 'node:readline';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import * as responsesApi from '@earendil-works/pi-ai/api/openai-responses';
import { Harness, createRegistry, defineDoc, defineExtension, defineTask, hook, wrapTool, ToolTask, GenerationTask, LiveDoc, AssistantEntry } from '@earendil-works/pi-durable';
import { CodingTools, createBashTool } from '@earendil-works/pi-durable/tools';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Type } from 'typebox';

const MCP_REQUEST_IDLE_TIMEOUT_MS=120_000;
const MCP_REQUEST_MAX_TIMEOUT_MS=3_600_000;

// The host document is committed before admission. It fences a different turn
// from accidentally resuming pending work, including the admission-crash window.
const Host = defineDoc({ kind:'aether.host', version:1, scope:'conversation', history:'latest', fork:'initial', checkpointWhen:()=>false,
  initial:() => ({ turnKey:null, complete:true, resumeReady:false, resumeCount:0, submissionId:null, revision:null, cursor:null, calls:[], schedules:[], instructions:'', deadline:0, input:[], maxTools:0 }) });
const BashTimeoutPolicy = defineExtension({name:'aether-bash-timeout-policy',wraps:[wrapTool(createBashTool(),bash=>({...bash,
  description:`${bash.description} Default timeout: 120 seconds; maximum: 3600 seconds.`,
  execute:async(args,api,ctx)=>{
    const timeout=args.timeout ?? 120;
    if(!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) throw new Error('Bash timeout must be an integer from 1 to 3600 seconds');
    return bash.execute({...args,timeout},api,ctx);
  }
}))]});

const ScheduledWake = defineTask({name:'aether.scheduled-wakeup',version:1,
  initial:input=>({phase:'sleep',due:input.due}),
  phases:{
    sleep:async(task,runtime,ctx)=>runtime.sleepUntil(task.state.checkpoint.due,{phase:'wake',due:task.state.checkpoint.due},ctx),
    wake:async(task,runtime,ctx)=>{
      const conversation=await runtime.conversation(task.conversationId,ctx);
      if(!conversation) throw new Error('scheduled wake conversation no longer exists');
      const submission=await conversation.submit({type:'input',content:[{type:'text',text:`Scheduled wake-up: ${task.input.prompt}`}],whenBusy:'followUp'},ctx);
      await submission.wait(ctx);
      await runtime.commit(()=>({status:'terminal',outcome:{status:'completed',result:{wokeAt:runtime.now()}}}),ctx);
    }
  },
  abort:async(_task,runtime,ctx)=>runtime.commit(()=>({status:'terminal',outcome:{status:'aborted'}}),ctx)
});
const ChildSubtask = defineTask({name:'aether.child-subtask',version:1,
  initial:()=>({phase:'submit'}),
  phases:{submit:async(task,runtime,ctx)=>{
    const conversation=await runtime.conversation(task.conversationId,ctx);
    if(!conversation) throw new Error('subtask conversation no longer exists');
    await conversation.submit({type:'input',content:[{type:'text',text:`Durable subtask: ${task.input.prompt}`}],whenBusy:'followUp'},ctx);
    await runtime.commit(()=>({status:'terminal',outcome:{status:'completed',result:{submittedAt:runtime.now()}}}),ctx);
  }},
  abort:async(_task,runtime,ctx)=>runtime.commit(()=>({status:'terminal',outcome:{status:'aborted'}}),ctx)
});

function createScheduleWakeTool(onScheduled){return {name:'schedule_wakeup',label:'Schedule wake-up',description:'Durably wake this conversation later with a follow-up instruction.',
  parameters:Type.Object({afterSeconds:Type.Number({minimum:1,maximum:2592000}),prompt:Type.String({minLength:1,maxLength:4000})}),
  replay:'unsafe',execute:async(args,api,ctx)=>{
    const due=Date.now()+Math.floor(args.afterSeconds*1000);
    const id=await api.createTask(ScheduledWake,{due,prompt:args.prompt},
      {ownership:{kind:'conversation'},conversationId:api.conversationId,background:true},ctx);
    await api.commit(async tx=>{const state=await tx.doc(Host,api.conversationId);state.schedules ||= [];
      if(!state.schedules.some(item=>item.id===id)) state.schedules.push({id,due,prompt:args.prompt});},ctx);
    onScheduled({id,due,prompt:args.prompt});
    return {output:[{type:'text',text:`Scheduled durable wake-up ${id} for ${new Date(due).toISOString()}.`}],
      details:{taskId:id,due,prompt:args.prompt}};
  }};}
const SpawnSubtaskTool={name:'spawn_subtask',label:'Spawn subtask',description:'Create a durable child task that queues a follow-up instruction in this conversation.',
  parameters:Type.Object({prompt:Type.String({minLength:1,maxLength:4000})}),replay:'unsafe',
  execute:async(args,api,ctx)=>{
    const id=await api.createTask(ChildSubtask,{prompt:args.prompt},
      {ownership:{kind:'task',taskId:api.taskId},conversationId:api.conversationId},ctx);
    await api.commit(async tx=>{const state=await tx.doc(Host,api.conversationId);state.children ||= [];
      if(!state.children.some(item=>item.id===id)) state.children.push({id,prompt:args.prompt});},ctx);
    return {output:[{type:'text',text:`Created durable child task ${id}.`}],details:{taskId:id,prompt:args.prompt}};
  }};

export function providerModels(spec) {
  const models = createModels();
  const cap = options => ({ ...options, ...(spec.max_tokens > 0 ? {maxTokens:spec.max_tokens} : {}) });
  models.setProvider(createProvider({id:'aether', name:'AetherOS', baseUrl:spec.base_url,
    auth:{apiKey:{name:'AetherOS', login:async()=>{throw new Error('host-managed credentials');},
      resolve:async()=>({auth:{apiKey:spec.api_key},source:'host'})}},
    models:[{id:spec.id,name:spec.id,provider:'aether',api:'openai-responses',baseUrl:spec.base_url,
      reasoning:spec.reasoning,input:['text','image'],contextWindow:spec.context_window || 128000,
      maxTokens:spec.max_tokens || 16384,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
    api:{stream:(model, messages, options)=>responsesApi.stream(model,messages,cap(options)),
      streamSimple:(model,messages,options)=>responsesApi.streamSimple(model,messages,cap(options))}}));
  return models;
}

async function installMcp(registry, servers) {
  const clients=[];
  for (const server of servers || []) {
    const transport=new StdioClientTransport({command:server.command,args:server.args || [],
      cwd:server.cwd,env:{...process.env,...(server.env || {})},stderr:'ignore'});
    const client=new Client({name:'aetheros-pi-durable',version:'0.1.0'});
    await client.connect(transport);
    clients.push({client,transport});
    const {tools=[]}=await client.listTools();
    const registrations=tools.map(remote=>({
      name:`mcp__${server.name}__${remote.name}`,
      label:remote.title || remote.name,
      description:remote.description || `MCP tool ${remote.name} from ${server.name}`,
      parameters:Type.Unsafe(remote.inputSchema || {type:'object',properties:{}}),
      replay:'unsafe',callers:['model'],
      execute:async(args,api,ctx)=>{
        const result=await client.callTool({name:remote.name,arguments:args},undefined,{
          signal:ctx.abortSignal,
          timeout:MCP_REQUEST_IDLE_TIMEOUT_MS,
          maxTotalTimeout:MCP_REQUEST_MAX_TIMEOUT_MS,
          resetTimeoutOnProgress:true,
          onprogress:progress=>{
            const message=typeof progress.message==='string' ? progress.message.slice(0,500) : '';
            const count=typeof progress.total==='number' ? `${progress.progress}/${progress.total}` : String(progress.progress);
            api.output(`[MCP progress] ${message || count}\n`);
          }
        });
        const content=(result.content || []).map(item=>{
          if(item.type==='image') return {type:'image',data:item.data,mimeType:item.mimeType};
          if(item.type==='text') return {type:'text',text:item.text};
          return {type:'text',text:JSON.stringify(item)};
        });
        return {output:content.length ? content : [{type:'text',text:'(empty MCP result)'}],isError:!!result.isError,
          details:{server:server.name,tool:remote.name,structuredContent:result.structuredContent ?? null}};
      }
    }));
    registry.install(defineExtension({name:`mcp-${server.name}`,tools:registrations}));
  }
  return clients;
}

export function aetherHostToolsExtension(hostTools, onHostToolRequest) {
  const tools=(hostTools || []).filter(tool=>typeof tool?.name==='string' && tool.name.length>0).map(tool=>({
    name:`aether__${tool.name}`,
    label:`Aether ${tool.name}`,
    description:tool.description || `AetherOS shared ${tool.name} tool`,
    parameters:Type.Unsafe(tool.inputSchema || {type:'object',properties:{}}),
    replay:tool.replay==='safe' ? 'safe' : 'unsafe',
    callers:['model'],
    execute:async(args,api)=>{
      const result=await onHostToolRequest({action:'host_tool_call',toolName:tool.name,toolCallId:api.callId,input:args});
      const output=typeof result?.output==='string' ? result.output : JSON.stringify(result?.output ?? result);
      return {output:[{type:'text',text:output}],isError:!!result?.isError,
        details:{backendTool:tool.name,hostManaged:true}};
    }
  }));
  return defineExtension({name:'aether-host-tools',tools});
}

export async function openTurn(request, emit, models = providerModels(request.spec), onControl = () => {}, onJevRequest = async () => ({allow:false,reason:'Jev host policy is unavailable'})) {
  process.umask(0o077);
  await mkdir(request.directory,{recursive:true,mode:0o700});
  let root;
  let abortRequested = false;
  let abortReason;
  let notifyAbort;
  const aborted = new Promise(resolve=>{notifyAbort=resolve;});
  let closing = false;
  let timer;
  let maxTools=request.maxTools;
  let toolBudgetSoftWarned=false;
  let toolBudgetFirmWarned=false;
  let streamed='';
  const abort = async reason => {
    if (typeof reason==='string') abortReason ||= reason;
    if (!abortRequested) emit({type:'aborting',reason:abortReason || 'cancelled'});
    abortRequested = true;
    notifyAbort();
    if (root && !closing) await root.abort(context,{background:true});
  };
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(BashTimeoutPolicy);
  if (request.mode !== 'tasks' && request.hostTools?.length) {
    registry.install(aetherHostToolsExtension(request.hostTools,onJevRequest));
  }
  registry.install(defineExtension({name:'aether-scheduling',tools:[createScheduleWakeTool(schedule=>emit({type:'scheduled_wakeup',...schedule})),SpawnSubtaskTool],tasks:[ScheduledWake,ChildSubtask]}));
  registry.install(defineExtension({name:'aether-policy',hooks:[hook(ToolTask,{
    beforeTool:async(call) => {
      const isAetherHostTool=call.name.startsWith('aether__');
      const jev = isAetherHostTool ? {allow:true} : await onJevRequest({action:'tool_call',backend:'pi-durable',toolCallId:call.id,toolName:call.name,input:call.arguments});
      if(!jev.allow) return {block:jev.reason || 'Blocked by Jev policy'};
      if(jev.input) call.arguments=jev.input;
      const admission = await root.commit(async tx => {
        const state = await tx.doc(Host,root.id);
        if (abortRequested) return {blocked:abortReason || 'cancelled',calls:state.calls.length};
        if (state.deadline && Date.now() >= state.deadline) return {blocked:'time budget reached',calls:state.calls.length};
        if (state.calls.includes(call.id)) return {blocked:false,calls:state.calls.length};
        if (maxTools > 0 && state.calls.length >= maxTools) return {blocked:'tool budget reached',calls:state.calls.length};
        state.calls.push(call.id);
        return {blocked:false,calls:state.calls.length};
      },context);
      if (admission.blocked) { queueMicrotask(()=>void abort(admission.blocked).catch(()=>{})); return {block:'AetherOS turn budget reached'}; }
      if (maxTools > 0) {
        const softAt=Math.max(1,Math.floor(maxTools/4));
        const firmAt=Math.max(1,Math.floor(maxTools/2));
        let level;
        let message;
        if (!toolBudgetFirmWarned && admission.calls >= firmAt) {
          toolBudgetFirmWarned=true;toolBudgetSoftWarned=true;level='firm';
          message='工具调用已达到预算的一半，请尽快收敛并汇报当前结果';
        } else if (!toolBudgetSoftWarned && admission.calls >= softAt) {
          toolBudgetSoftWarned=true;level='soft';
          message='工具调用已达到预算的四分之一，请检查是否在重复探索';
        }
        if (level) emit({type:'event',event:{type:'turn_guard',level,toolCalls:admission.calls,budget:maxTools,
          message:`${message}（${admission.calls}/${maxTools}）`}});
      }
      emit({type:'event',event:{type:'tool_execution_start',toolCallId:call.id,toolName:call.name,args:call.arguments}});
    },
    afterTool:async(call,result)=>{
      const filtered=await onJevRequest({action:'tool_result',backend:'pi-durable',toolCallId:call.id,toolName:call.name,input:call.arguments,content:result.output || [],isError:!!result.isError});
      if(filtered.jevBlocked) {
        // StopDecider and leak protection both require a no-more-tools final
        // synthesis. Persist the filter before the next generation request so
        // retries and process recovery cannot execute another tool.
        await root.configure({modelTools:[]},context);
        const output=filtered.content || result.output || [];
        return {output:[...output,{type:'text',text:'AetherOS safety policy blocked further tool use. Do not call tools again. Summarize only the information already available, and state clearly what could not be completed or verified.'}],
          isError:true};
      }
      return {output:filtered.content || result.output || [],isError:filtered.isError ?? result.isError};
    }
  }),hook(GenerationTask,{
    beforeRequest:async()=>{
      const deadline=await root.commit(async tx=>(await tx.doc(Host,root.id)).deadline,context);
      if(abortRequested || (deadline && Date.now()>=deadline)) {
        queueMicrotask(()=>void abort(abortRequested ? abortReason : 'time budget reached').catch(()=>{}));
        throw new Error('AetherOS turn time budget reached');
      }
      streamed='';
      emit({type:'event',event:{type:'message_start',message:{role:'assistant'}}});
    }
  })]}));
  const harness = await Harness.open(await openNodeSqliteStorage(join(request.directory,'state.sqlite')),
    {models,registry,env:({cwd})=>new NodeExecutionEnv({cwd:cwd || request.cwd,
      ...(process.platform==='win32' ? {} : {
        shellPath:fileURLToPath(new URL('./shell.sh',import.meta.url)),
        shellEnv:{...process.env,AETHER_DURABLE_NODE:process.execPath,AETHER_DURABLE_OWNER_PID:String(process.pid),
          AETHER_DURABLE_SHELL_WATCH:fileURLToPath(new URL('./shell-watch.mjs',import.meta.url))},
      })}),
      settings:{toolExecution:'sequential',retry:{maxRetries:2},stream:{maxRetries:0}}},context);
  const heartbeat=setInterval(()=>emit({type:'heartbeat'}),10000);
  heartbeat.unref();
  try {
    root = await harness.root(context);
    const mcpClients=request.mode==='tasks' ? [] : await installMcp(registry,request.mcpServers);
    const previous = await root.commit(async tx => JSON.parse(JSON.stringify(await tx.doc(Host,root.id))),context);
    for(const schedule of previous.schedules || []) {
      const record=await harness.getTask(schedule.id,context);
      if(record && record.state.status!=='terminal') emit({type:'scheduled_wakeup',...schedule});
    }
    if(request.mode==='tasks') {
      const inspection=await harness.inspect(context);
      const tasks=inspection.tasks.map(item=>({id:item.record.id,kind:item.record.kind,state:item.state,
        owner:item.record.owner,conversationId:item.record.conversationId}));
      const schedules=previous.schedules || [];
      const scheduleLines=await Promise.all(schedules.map(async item=>{
        const record=await harness.getTask(item.id,context);
        return `${item.id} · aether.scheduled-wakeup · ${JSON.stringify(record?.state || {status:'unknown'})} · ${new Date(item.due).toISOString()} · ${item.prompt}`;
      }));
      const children=previous.children || [];
      const childLines=await Promise.all(children.map(async item=>{
        const record=await harness.getTask(item.id,context);
        return `${item.id} · aether.child-subtask · ${JSON.stringify(record?.state || {status:'unknown'})} · ${item.prompt}`;
      }));
      const taskLines=tasks.map(task=>`${task.id} · ${task.kind} · ${JSON.stringify(task.state)}`);
      const text=[...taskLines,...childLines,...scheduleLines].join('\n') || 'No Pi Durable tasks, subtasks, or scheduled wake-ups.';
      emit({type:'message',entryId:`tasks-${Date.now()}`,message:{role:'assistant',content:[{type:'text',text}],api:'openai-responses',provider:'aether',model:request.spec.id,
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()}});
      emit({type:'done',text,aborted:false,status:'done',toolCalls:0});
      let acknowledged=false;
      return {abort,acknowledge:async()=>{acknowledged=true;},close:async()=>{closing=true;clearInterval(heartbeat);await harness.close(context);},get acknowledged(){return acknowledged;}};
    }
    if(request.mode==='wake') {
      onControl(abort);
      await root.configure({model:request.modelRef || {provider:'aether',modelId:request.spec.id},
        cwd:request.cwd,instructions:previous.instructions || request.instructions,thinkingLevel:request.spec.reasoning ? 'high' : 'off',modelTools:null},context);
      await root.commit(async tx=>{const state=await tx.doc(Host,root.id);state.deadline=request.timeBudget > 0 ? Date.now()+request.timeBudget*1000 : 0;state.calls=[];},context);
      const dueSchedules=[];
      for(const item of previous.schedules || []) if((request.scheduleIds || []).includes(String(item.id))) {
        const record=await harness.getTask(item.id,context);
        if(record?.state.status==='terminal' && record.state.outcome.status!=='completed') continue;
        dueSchedules.push(item);
      }
      const expected=dueSchedules.map(item=>`Scheduled wake-up: ${item.prompt}`);
      const transcript=await root.watch(context);
      let notify;
      const completed=new Promise(resolve=>{notify=resolve;});
      const checkTranscript=value=>{
        const entries=value.entries || [];
        const settled=expected.every(prompt=>{
          const user=entries.find(entry=>entry.model?.some(message=>message.role==='user' &&
            (typeof message.content==='string' ? message.content===prompt : Array.isArray(message.content) && message.content.some(part=>part.type==='text' && part.text===prompt))));
          if(!user) return false;
          return entries.some(entry=>BigInt(entry.id)>BigInt(user.id) && entry.model?.some(message=>message.role==='assistant' && message.stopReason!=='toolUse'));
        });
        if(settled) notify();
      };
      transcript.start(async value=>checkTranscript(value));
      checkTranscript(transcript.value);
      const wakeBudgetTimer=request.timeBudget > 0
        ? setTimeout(()=>void abort('time budget reached').catch(()=>{}),request.timeBudget*1000)
        : undefined;
      try {
        const tasksSettled=Promise.all((request.scheduleIds || []).map(id=>harness.waitForTask(id,context)));
        await Promise.race([Promise.all([tasksSettled,completed]),aborted]);
        await tasksSettled;
        await root.waitForIdle(context);
      } finally {
        if(wakeBudgetTimer) clearTimeout(wakeBudgetTimer);
        await transcript.stop();
      }
      let cursor=previous.cursor,text='';
      for(const entry of transcript.value.entries) {
        if(cursor && BigInt(entry.id)<=BigInt(cursor)) continue;
        if(entry.kind.startsWith('pi.') && entry.model) for(const message of entry.model) {
          if(['user','assistant','toolResult'].includes(message.role)) {
            emit({type:'message',entryId:`${entry.id}:${entry.model.indexOf(message)}`,message});
            if(message.role==='assistant') text=message.content.filter(part=>part.type==='text').map(part=>part.text).join('');
          }
        }
        cursor=entry.id;
      }
      emit({type:'done',text,aborted:abortRequested,status:abortRequested?'aborted':'done',reason:abortReason || null,toolCalls:0});
      return {abort,acknowledge:async (revision,complete=true)=>{await root.commit(async tx=>{const state=await tx.doc(Host,root.id);state.complete=complete;state.revision=revision;state.cursor=cursor;},context);},
        close:async()=>{closing=true;clearInterval(heartbeat);await harness.close(context);}};
    }
    let turnKey=request.turnKey;
    let content=request.content;
    if (request.mode==='resume' && previous.complete) throw new Error('no unfinished Pi Durable task');
    const resumeRequested=request.mode==='resume' || (request.mode==='resume_if_pending' && !previous.complete);
    if (!previous.complete && previous.turnKey !== request.turnKey) {
      if (!request.mode) throw new Error('durable_turn_pending: send /durable resume to continue, or /durable abort to stop the previous task');
      turnKey=previous.turnKey;content=previous.input;maxTools=previous.maxTools;
    }
    if (resumeRequested) {
      // Explicit resume grants a fresh execution allowance. Reusing an expired
      // persisted deadline would immediately abort every recovery attempt.
      maxTools=request.maxTools > 0 ? previous.calls.length+request.maxTools : 0;
      await root.commit(async tx=>{
        const state=await tx.doc(Host,root.id);
        state.maxTools=maxTools;
        state.deadline=request.timeBudget > 0 ? Date.now()+request.timeBudget*1000 : 0;
        if (state.resumeReady) {
          state.resumeCount=(state.resumeCount || 0)+1;
          state.submissionId=`${turnKey}:resume:${state.resumeCount}`;
          state.resumeReady=false;
        }
      },context);
    }
    let submissionId=previous.turnKey===turnKey ? (previous.submissionId || turnKey) : turnKey;
    if (resumeRequested) {
      submissionId=await root.commit(async tx=>(await tx.doc(Host,root.id)).submissionId || turnKey,context);
    }
    if (previous.complete && previous.turnKey !== turnKey) {
      if (previous.revision !== request.revision) {
        await root.reset(undefined,context);
        await root.commit(async tx => {
          for (const message of request.history) await tx.appendEntry(root.id,{kind:'aether.history',model:[message]});
        },context);
      }
      await root.configure({model:request.modelRef || {provider:'aether',modelId:request.spec.id},
        cwd:request.cwd,instructions:request.instructions,thinkingLevel:request.spec.reasoning ? 'high' : 'off',modelTools:null},context);
      await root.commit(async tx => {
        const state = await tx.doc(Host,root.id);
        state.turnKey=turnKey; state.complete=false;state.resumeReady=false;state.resumeCount=0;state.submissionId=turnKey;state.calls=[];state.input=content;state.maxTools=maxTools;
        state.instructions=request.instructions;
        state.deadline=request.timeBudget > 0 ? Date.now()+request.timeBudget*1000 : 0;
      },context);
    }
    if (request.mode!=='abort' && (await root.agent(context)).model?.modelId !== (request.modelRef?.modelId || request.spec.id)) {
      throw new Error('select the original model before resuming this Pi Durable task');
    }
    onControl(abort);
    let cursor = previous.cursor;
    let text = '';
    const seen = new Set();
    const project = value => {
      for (const entry of value.entries) {
        if ((cursor && BigInt(entry.id) <= BigInt(cursor)) || seen.has(entry.id)) continue;
        seen.add(entry.id);
        if (entry.kind.startsWith('pi.') && entry.model) {
          for (let index=0;index<entry.model.length;index++) {
            const message=entry.model[index];
            // The user input was admitted and journaled by the host daemon before dispatch.
            if (message.role==='assistant' || message.role==='toolResult') {
              emit({type:'message',entryId:`${entry.id}:${index}`,message});
              if (message.role==='assistant') text=message.content.filter(p=>p.type==='text').map(p=>p.text).join('');
              if (message.role==='toolResult') emit({type:'event',event:{type:'tool_execution_end',toolCallId:message.toolCallId,
                toolName:message.toolName,result:{content:message.content},isError:message.isError}});
            }
          }
        }
        cursor=entry.id;
      }
    };
    const transcript = await root.watch(context);
    project(transcript.value);
    transcript.start(project);
    const live = await harness.watchDoc(LiveDoc,root.id,context);
    const progress = value => {
      const partial=value?.generation?.message?.content?.filter(p=>p.type==='text').map(p=>p.text).join('') || '';
      if (partial.startsWith(streamed) && partial.length>streamed.length) {
        emit({type:'event',event:{type:'message_update',assistantMessageEvent:{type:'text_delta',delta:partial.slice(streamed.length)}}});
      }
      streamed=partial;
    };
    live?.start(progress);
    const deadline = await root.commit(async tx => (await tx.doc(Host,root.id)).deadline,context);
    if (deadline && (!previous.complete || previous.turnKey!==turnKey)) timer=setTimeout(()=>void abort('time budget reached').catch(()=>{}),Math.max(0,deadline-Date.now()));
    emit({type:'ready'});
    let settled;
    if (request.mode==='abort') {
      // Never submit the old input just to cancel it: admission may not have
      // happened before the crash. Abort all owned work, including that gap.
      await abort();
      settled={status:'unanswered',type:'input',reason:'aborted'};
    } else {
      const submission = await root.submit({type:'input',content,requestId:submissionId,whenBusy:'reject'},context);
      // Cancelling wait alone does not cancel Durable's owned work.
      if (abortRequested) await root.abort(context,{background:true});
      settled=await submission.wait(context);
    }
    project((await root.viewState(context)).value);
    if (settled.status==='done' && settled.type==='input') {
      const answer=await root.commit(tx=>tx.entry(AssistantEntry,settled.answer),context);
      const message=answer?.model?.find(message=>message.role==='assistant');
      if (message) text=message.content.filter(part=>part.type==='text').map(part=>part.text).join('');
    }
    await transcript.stop(); await live?.stop();
    clearTimeout(timer);
    if (settled.status!=='done' && !abortRequested) emit({type:'event',event:{type:'error',message:`Pi Durable: ${settled.reason || 'unanswered'}`}});
    emit({type:'done',text,aborted:abortRequested || settled.status!=='done',status:settled.status,
      reason:abortReason || settled.reason || null,toolCalls:(await root.commit(async tx=>(await tx.doc(Host,root.id)).calls.length,context))});
    return {
      abort,
      // The host daemon acknowledges only after journal messages have been fsynced.
      acknowledge:async (revision,complete=true) => {
        await root.commit(async tx=>{const state=await tx.doc(Host,root.id);
          state.complete=complete;state.resumeReady=!complete;state.revision=revision;state.cursor=cursor;},context);
      },
      close:async()=>{closing=true;clearInterval(heartbeat);await harness.close(context);
        await Promise.allSettled(mcpClients.map(({client})=>client.close()));},
    };
  } catch(error) {clearTimeout(timer);clearInterval(heartbeat);await harness.close(context);throw error;}
}

async function main() {
  let active;
  let pendingAbort=false;
  let busy=false;
  const emit=value=>process.stdout.write(JSON.stringify(value)+'\n');
  let jevRequestId=0;
  const pendingJev=new Map();
  const requestJev=payload=>new Promise(resolve=>{
    const id=`jev-${++jevRequestId}`;
    pendingJev.set(id,resolve);
    emit({type:'jev_request',id,...payload});
  });
  const lines=createInterface({input:process.stdin});
  for await (const line of lines) {
    let command;
    try {command=JSON.parse(line);} catch {emit({type:'error',message:'invalid worker command'});continue;}
    if (command.type==='turn' && !busy) {
      busy=true;
      void openTurn(command,emit,undefined,abort=>{currentAbort=abort;if(pendingAbort) void abort();},requestJev).then(async result=>{
        active=result;
        if (pendingAbort) await active.abort();
      }).catch(error=>{emit({type:'error',message:error.message});process.exitCode=1;lines.close();});
    } else if (command.type==='abort') {
      pendingAbort=true;
      // The cancellation handle must be available while wait() is running.
      await currentAbort?.();
    } else if (command.type==='ack' && active) {
      await active.acknowledge(command.revision,command.complete !== false);await active.close();lines.close();
    } else if (command.type==='jev_response') {
      const resolve=pendingJev.get(command.id);
      if(resolve){pendingJev.delete(command.id);resolve(command.response || {allow:false,reason:'Invalid Jev response'});}
    }
  }
}

// Set before submission.wait(), so stdin can interrupt a running turn.
let currentAbort;
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  await main();
}
