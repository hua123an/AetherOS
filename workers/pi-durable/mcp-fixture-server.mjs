import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { appendFile } from 'node:fs/promises';

const server=new Server({name:'aether-test-mcp',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[
  {name:'echo',description:'Echo a message',inputSchema:{type:'object',properties:{message:{type:'string'}},required:['message']}},
  {name:'pwd',description:'Return the server working directory',inputSchema:{type:'object',properties:{}}},
  {name:'progress',description:'Report progress while finishing',inputSchema:{type:'object',properties:{}}},
  {name:'wait',description:'Wait until the client cancels',inputSchema:{type:'object',properties:{}}}
]}));
server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{
  if(request.params.name==='progress') {
    const progressToken=request.params._meta?.progressToken;
    const progressMarker=process.env.AETHER_MCP_PROGRESS_MARKER;
    if(progressMarker) await appendFile(progressMarker,`${JSON.stringify(request.params._meta ?? null)}\n`);
    for(let progress=1;progress<=4;progress++) {
      await new Promise(resolve=>setTimeout(resolve,200));
      await server.notification({method:'notifications/progress',params:{progressToken,progress,total:4,message:`step ${progress}`}});
    }
    return {content:[{type:'text',text:'mcp:progress-complete'}]};
  }
  if(request.params.name==='wait') {
    const marker=process.env.AETHER_MCP_CANCEL_MARKER;
    const cancelled=new Promise(resolve=>{
      if(extra.signal.aborted) resolve();
      else extra.signal.addEventListener('abort',resolve,{once:true});
    });
    if(marker) await appendFile(marker,'started\n');
    await cancelled;
    if(marker) await appendFile(marker,'cancelled\n');
    return {content:[{type:'text',text:'mcp:cancelled'}]};
  }
  if(request.params.name==='pwd') return {content:[{type:'text',text:`pwd:${process.cwd()}`}]};
  return {content:[{type:'text',text:`mcp:${request.params.arguments.message}`}]};
});
await server.connect(new StdioServerTransport());
