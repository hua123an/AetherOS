import net from 'node:net';

function askHost(payload) {
	const address = process.env.AETHER_JEV_ADDRESS;
	const token = process.env.AETHER_JEV_TOKEN;
	const sessionId = process.env.AETHER_JEV_SESSION_ID;
	if (!address || !token) throw new Error('Jev policy bridge is unavailable; refusing the tool call.');
	const [host, portText] = address.split(':');
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ host, port: Number(portText) });
		let buffered = '';
		socket.setTimeout(5000, () => socket.destroy(new Error('Jev policy check timed out')));
		socket.on('connect', () => socket.write(`${JSON.stringify({ ...payload, token, sessionId })}\n`));
		socket.on('data', chunk => {
			buffered += chunk.toString('utf8');
			const newline = buffered.indexOf('\n');
			if (newline < 0) return;
			try { resolve(JSON.parse(buffered.slice(0, newline))); }
			catch (error) { reject(error); }
			socket.end();
		});
		socket.on('error', reject);
	});
}

export default function jevPolicyExtension(pi) {
	let hostTools = [];
	try {
		const parsed = JSON.parse(process.env.AETHER_HOST_TOOLS || '[]');
		if (Array.isArray(parsed)) hostTools = parsed;
	} catch (error) {
		throw new Error(`Aether host tool definitions are invalid: ${error.message}`);
	}
	for (const tool of hostTools) {
		if (typeof pi.registerTool !== 'function') {
			throw new Error('This Pi version does not support registering Aether host tools.');
		}
		pi.registerTool({
			name: `aether__${tool.name}`,
			label: `Aether ${tool.name}`,
			description: tool.description || `AetherOS shared ${tool.name} tool`,
			parameters: tool.inputSchema || { type: 'object', properties: {} },
			async execute(toolCallId, params) {
				const result = await askHost({
					action: 'host_tools/call',
					backend: 'pi',
					toolCallId,
					toolName: tool.name,
					input: params,
				});
				const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? result);
				return {
					content: [{ type: 'text', text }],
					isError: !!result.isError,
					details: { backendTool: tool.name, hostManaged: true },
				};
			},
		});
	}

	pi.on('tool_call', async event => {
		// Host tools run Jev inside the host ToolRegistry; avoid making the same
		// policy decision twice, while still sharing the regular tool lifecycle.
		if (typeof event.toolName === 'string' && event.toolName.startsWith('aether__')) return;
		let result;
		try {
			result = await askHost({ action: 'tool_call', backend: 'pi', toolCallId: event.toolCallId || event.toolCall?.id || event.id, toolName: event.toolName, input: event.input });
		} catch (error) {
			return { block: true, reason: `Jev could not verify this tool call: ${error.message}` };
		}
		if (!result.allow) return { block: true, reason: result.reason || 'Blocked by Jev policy.' };
		if (result.input && event.input && typeof event.input === 'object') {
			for (const key of Object.keys(event.input)) delete event.input[key];
			Object.assign(event.input, result.input);
		}
		// Pi's bash tool has no default timeout. Keep it aligned with Native and
		// Pi Durable so a forgotten timeout cannot leave a turn running forever.
		if (event.toolName === 'bash' && event.input && typeof event.input === 'object') {
			if (event.input.timeout === undefined) event.input.timeout = 120;
			else if (!Number.isInteger(event.input.timeout) || event.input.timeout < 1 || event.input.timeout > 3600) {
				return { block: true, reason: 'Bash timeout must be an integer from 1 to 3600 seconds' };
			}
		}
	});

	pi.on('tool_result', async event => {
		// `host_tools/call` already applies the result filter in the bridge.
		if (typeof event.toolName === 'string' && event.toolName.startsWith('aether__')) return;
		try {
			const result = await askHost({
				action: 'tool_result',
				backend: 'pi',
				toolCallId: event.toolCallId || event.toolCall?.id || event.id,
				toolName: event.toolName,
				input: event.input,
				content: event.content,
				isError: event.isError,
			});
			return { content: result.content, ...(result.isError === undefined ? {} : { isError: result.isError }) };
		} catch (error) {
			return {
				content: [{ type: 'text', text: `Jev output filtering failed closed: ${error.message}` }],
				isError: true,
			};
		}
	});
}
