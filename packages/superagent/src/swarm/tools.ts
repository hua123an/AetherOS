import { z } from "zod";

import { PostMessageArgsSchema, ReadBoardArgsSchema, SwarmArgsSchema, SwarmWaitArgsSchema } from "./contracts.js";
import type { SwarmService } from "./service.js";

/**
 * The four tools a swarm member gets.
 *
 * They are described as plain JSON Schema so any host can register them: the Pi tool
 * registry in the daemon today, anything else later. The descriptions carry the operating
 * rules, because a rule the model cannot read is a rule it will break.
 */

export type SwarmToolResult = { content: Array<{ type: "text"; text: string }> };

export type SwarmToolDescriptor = {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
	execute: (args: unknown) => Promise<SwarmToolResult>;
};

export type SwarmToolsInput = {
	service: SwarmService;
	/** Member name of the conversation these tools are bound to. */
	self: string;
	signal?: AbortSignal;
};

function schemaOf(schema: z.ZodType): Record<string, unknown> {
	const json = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
	delete json.$schema;
	return json;
}

function text(value: unknown): SwarmToolResult {
	return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

const SWARM_DESCRIPTION = [
	"Manage this swarm: who is on it, what model each member runs, and the channels they talk in.",
	"action=status: who is waiting, working, stopped or killed. A `waiting` worker costs nothing — it is idle capacity, so hand it work by name.",
	"action=add: start a worker. The brief is posted publicly as `@name <brief>` and is the only context the worker gets: state what it owns, what not to touch, and what done looks like.",
	"action=kill: permanent. Replacing a killed worker means a fresh add with a new name.",
	"action=model: switch a parked member's model; it keeps its conversation and resumes where it stopped.",
	"action=channel: create / archive / subscribe / unsubscribe a channel. Everyone always sees `main`.",
].join("\n");

export function createSwarmTools(input: SwarmToolsInput): SwarmToolDescriptor[] {
	const { service, self } = input;

	return [
		{
			name: "swarm",
			label: "Swarm",
			description: SWARM_DESCRIPTION,
			parameters: schemaOf(SwarmArgsSchema),
			async execute(raw) {
				const args = SwarmArgsSchema.parse(raw);
				switch (args.action) {
					case "status":
						return text(service.status());
					case "add": {
						if (!args.name || !args.brief) throw new Error("add requires name and brief");
						if (args.tasks && args.tasks.length > 0) {
							const results = [];
							for (let index = 0; index < args.tasks.length; index += 1) {
								const slice = args.tasks[index]!;
								const shardName = `${args.name}-${index + 1}`;
								const shardBrief = `${args.brief}\n\nAssigned slice (${index + 1}/${args.tasks.length}): ${slice}`;
								results.push(await service.add({
									name: shardName,
									brief: shardBrief,
									...(args.model ? { model: args.model } : {}),
									...(args.channels ? { channels: args.channels } : {}),
									...(args.fork ? { fork: args.fork } : {}),
									...(args.workspace ? { workspace: args.workspace } : {}),
								}));
							}
							return text({
								members: results,
								note: `Spawned ${results.length} workers (${results.map((item) => item.name).join(", ")}). Point the user at the Swarm pane; they start now.`,
							});
						}
						const result = await service.add({
							name: args.name,
							brief: args.brief,
							...(args.model ? { model: args.model } : {}),
							...(args.channels ? { channels: args.channels } : {}),
							...(args.fork ? { fork: args.fork } : {}),
							...(args.workspace ? { workspace: args.workspace } : {}),
						});
						return text({
							...result,
							note: "The brief is on the board as #" + result.briefSeq + ". Point the user at the Swarm pane; the worker starts now.",
						});
					}
					case "kill": {
						if (!args.name) throw new Error("kill requires name");
						return text(await service.kill(args.name));
					}
					case "title": {
						if (!args.title) throw new Error("title requires title");
						return text(await service.setTitle(args.title));
					}
					case "model": {
						const target = args.name ?? self;
						if (!args.model) throw new Error("model requires model");
						return text(await service.setModel(target, args.model));
					}
					case "channel": {
						if (!args.op || !args.channel) throw new Error("channel requires op and channel");
						return text(await service.channel({
							op: args.op,
							channel: args.channel,
							...(args.topic ? { topic: args.topic } : {}),
							...(args.name ? { members: [args.name] } : {}),
						}));
					}
				}
			},
		},
		{
			name: "post_message",
			label: "Post to the board",
			description:
				"Say something on the swarm board. This is how work is assigned. `@name` is a doorbell, not a CC: every mention wakes that agent and costs a turn, so name only who acts next. `@all` wakes everyone — use it for a rule or a decision, never for status. Post area work in the area's channel; keep `main` for what crosses areas.",
			parameters: schemaOf(PostMessageArgsSchema),
			async execute(raw) {
				const args = PostMessageArgsSchema.parse(raw);
				const post = await service.post({
					agent: self,
					text: args.text,
					...(args.channel ? { channel: args.channel } : {}),
				});
				return text({ seq: post.seq, agent: post.agent, channel: post.channel ?? "main", at: post.at });
			},
		},
		{
			name: "read_board",
			label: "Read the board",
			description:
				"Read posts you have not caught up to. Pass the highest seq you have already seen as `since` — not the head — so a post that arrived while you worked is not slept through. `channel:\"*\"` reads every channel you can see.",
			parameters: schemaOf(ReadBoardArgsSchema),
			async execute(raw) {
				const args = ReadBoardArgsSchema.parse(raw);
				const view = service.read(self, {
					...(args.since !== undefined ? { since: args.since } : {}),
					...(args.channel ? { channel: args.channel } : {}),
					...(args.limit ? { limit: args.limit } : {}),
				});
				return text({
					head: view.head,
					posts: view.posts.map((post) => ({ seq: post.seq, agent: post.agent, channel: post.channel ?? "main", kind: post.kind, text: post.text })),
				});
			},
		},
		{
			name: "swarm_wait",
			label: "Wait on the board",
			description:
				"Park yourself and end the turn. Parking is free: the board wakes you when somebody names you, and `mentions_only:false` wakes you for anything in your channels. Never block or poll read_board in a loop — end the turn and let the board call you back.",
			parameters: schemaOf(SwarmWaitArgsSchema),
			async execute(raw) {
				const args = SwarmWaitArgsSchema.parse(raw);
				// Parking must not block: a member inside a turn is invisible to the wake engine, so
				// waiting here would deadlock the very doorbell it is waiting for. The stop hook
				// decides whether it is allowed to sleep, and the turn ends either way.
				const decision = await service.park(self);
				if (decision.wake) {
					return text({
						parked: false,
						reason: decision.reason,
						post: { seq: decision.post.seq, agent: decision.post.agent, channel: decision.post.channel ?? "main", text: decision.post.text },
						next: "Handle this, then end your turn: the board wakes you again when someone names you.",
					});
				}
				return text({ parked: true, next: "Nothing is naming you, so you are parked. End your turn now." });
			},
		},
	];
}
