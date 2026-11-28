import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import jevPolicyExtension from './jev-policy.mjs';

async function withPolicy(input, run, hostTools = []) {
	const requests = [];
	const server = net.createServer(socket => {
		let buffered = '';
		socket.on('data', chunk => {
			buffered += chunk.toString();
			if (!buffered.includes('\n')) return;
			const request = JSON.parse(buffered.slice(0,buffered.indexOf('\n')));
			requests.push(request);
			const response=request.action==='host_tools/call'
				? {output:'shared ToolRegistry result',isError:false}
				: {allow:true};
			socket.end(`${JSON.stringify(response)}\n`);
		});
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	process.env.AETHER_JEV_ADDRESS = `127.0.0.1:${server.address().port}`;
	process.env.AETHER_JEV_TOKEN = 'test-token';
	process.env.AETHER_JEV_SESSION_ID = 'session-test';
	process.env.AETHER_HOST_TOOLS = JSON.stringify(hostTools);
	let toolCall;
	const registeredTools=[];
	jevPolicyExtension({
		on: (name, handler) => { if (name === 'tool_call') toolCall = handler; },
		registerTool: definition => registeredTools.push(definition),
	});
	try { return await run(toolCall, input, registeredTools, requests); }
	finally {
		delete process.env.AETHER_JEV_ADDRESS;
		delete process.env.AETHER_JEV_TOKEN;
		delete process.env.AETHER_JEV_SESSION_ID;
		delete process.env.AETHER_HOST_TOOLS;
		await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	}
}

test('Pi bash gets the shared 120 second default', async () => {
	await withPolicy({ command: 'echo ok' }, async (toolCall, input) => {
		await toolCall({ toolName: 'bash', input });
		assert.equal(input.timeout, 120);
	});
});

test('Pi bash accepts explicit bounds and blocks an over-limit timeout', async () => {
	await withPolicy({ command: 'echo ok', timeout: 3600 }, async (toolCall, input) => {
		assert.equal(await toolCall({ toolName: 'bash', input }), undefined);
		assert.equal(input.timeout, 3600);
	});
	await withPolicy({ command: 'echo ok', timeout: 3601 }, async (toolCall, input) => {
		const result = await toolCall({ toolName: 'bash', input });
		assert.equal(result.block, true);
		assert.match(result.reason, /1 to 3600/);
	});
});

test('Pi registers shared Aether tools and routes calls back through the host bridge', async () => {
	const schema={type:'object',properties:{path:{type:'string'}},required:['path']};
	await withPolicy({}, async (_toolCall, _input, registered, requests) => {
		assert.equal(registered.length,1);
		assert.equal(registered[0].name,'aether__read');
		assert.deepEqual(registered[0].parameters,schema);
		const result=await registered[0].execute('call-1',{path:'README.md'});
		assert.equal(result.content[0].text,'shared ToolRegistry result');
		assert.equal(result.isError,false);
		assert.equal(requests.length,1);
		assert.equal(requests[0].sessionId,'session-test');
		assert.equal(requests[0].toolName,'read');
		assert.equal(requests[0].toolCallId,'call-1');
	},[{name:'read',description:'Read through AetherOS',inputSchema:schema}]);
});

test('Pi does not run Jev twice for a host-managed tool', async () => {
	await withPolicy({}, async (toolCall, _input, _registered, requests) => {
		assert.equal(await toolCall({toolName:'aether__write',input:{path:'file',content:'x'}}),undefined);
		assert.equal(requests.length,0);
	},[{name:'write',description:'Write through AetherOS',inputSchema:{type:'object',properties:{}}}]);
});
