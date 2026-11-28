import { z } from "zod";

/**
 * Swarm contracts.
 *
 * A swarm is a set of agents, each its own conversation, collaborating through one
 * append-only board. The board and the roster are durable state; who is awake is a
 * separate decision made by the wake engine (`wake.ts`) from sequence cursors alone.
 */

const SeqSchema = z.number().int().nonnegative();
const NameSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/, "member names are lowercase, digits, - and _");

export const SwarmRoleSchema = z.enum(["coordinator", "worker", "narrator", "monitor"]);
export type SwarmRole = z.infer<typeof SwarmRoleSchema>;

/** `killed` is terminal; `stopped` is parked after a restart and revivable by a post. */
export const SwarmPhaseSchema = z.enum(["waiting", "working", "stopped", "killed"]);
export type SwarmPhase = z.infer<typeof SwarmPhaseSchema>;

/**
 * `mentions`: only a post that names this member (or its whole `<name>-N` group) wakes it.
 * `anything`: any new post in a channel it sees wakes it.
 */
export const SwarmWakeModeSchema = z.enum(["mentions", "anything"]);
export type SwarmWakeMode = z.infer<typeof SwarmWakeModeSchema>;

export const SwarmPostKindSchema = z.enum(["post", "brief", "done", "stall", "control"]);
export type SwarmPostKind = z.infer<typeof SwarmPostKindSchema>;

export const SwarmControlOpSchema = z.enum(["create", "archive", "subscribe", "unsubscribe"]);
export type SwarmControlOp = z.infer<typeof SwarmControlOpSchema>;

/** A channel change travels on the board like a post so replay is a plain tail read. */
export const SwarmControlSchema = z
	.object({
		op: SwarmControlOpSchema,
		channel: z.string().min(1).max(40),
		topic: z.string().max(200).optional(),
		members: z.array(NameSchema).max(64).optional(),
	})
	.strict();
export type SwarmControl = z.infer<typeof SwarmControlSchema>;

export const SwarmPostSchema = z
	.object({
		seq: z.number().int().positive(),
		agent: NameSchema,
		text: z.string().min(1).max(32_000),
		at: z.iso.datetime({ offset: true }),
		kind: SwarmPostKindSchema,
		/** absent or "" is `main` */
		channel: z.string().max(40).optional(),
		control: SwarmControlSchema.optional(),
	})
	.strict();
export type SwarmPost = z.infer<typeof SwarmPostSchema>;

export const SwarmMemberSchema = z
	.object({
		name: NameSchema,
		conversationId: z.string().min(1),
		role: SwarmRoleSchema,
		phase: SwarmPhaseSchema,
		wakeMode: SwarmWakeModeSchema,
		/** null means the role default: workers get [main], coordinator/narrator/monitor see all. */
		channels: z.array(z.string().max(40)).nullable(),
		model: z.string().max(120).nullable(),
		/** the seq this member has been woken up to; posts at or below it are not new work */
		lastReadSeq: SeqSchema,
		/** the seq `swarm_wait` parked on; used so a busy member does not sleep through a post */
		waitSince: SeqSchema,
		lastNudgedSeq: SeqSchema,
		/** the seq whose wake was already refused once, so a park guard does not spin */
		lastParkBlockedSeq: SeqSchema,
		killed: z.boolean(),
		/** last failure that stopped this member from running, so a dead worker is visible */
		lastError: z.string().max(500).nullable().optional(),
		/** consecutive failed turns at the same nudge; reset as soon as the member makes progress */
		failures: z.number().int().nonnegative().optional(),
		/** the nudge seq those failures happened at, so a later post starts the count over */
		failuresAtSeq: SeqSchema.optional(),
	})
	.strict();
export type SwarmMember = z.infer<typeof SwarmMemberSchema>;

export const SwarmMetaSchema = z
	.object({
		version: z.literal(1),
		swarmId: z.string().min(1),
		coordinatorConversationId: z.string().min(1),
		title: z.string().max(180),
		backend: z.literal("local"),
		createdAt: z.iso.datetime({ offset: true }),
	})
	.strict();
export type SwarmMeta = z.infer<typeof SwarmMetaSchema>;

export const SwarmRosterSchema = z
	.object({
		title: z.string().max(180),
		members: z.record(NameSchema, SwarmMemberSchema),
	})
	.strict();
export type SwarmRoster = z.infer<typeof SwarmRosterSchema>;

/** Channel metadata is derived from the board, never stored twice. */
export type SwarmChannelSnapshot = {
	channel: string;
	topic: string;
	archived: boolean;
	subscribers: string[];
};

/* ------------------------------------------------------------------ */
/* Tool arguments                                                      */
/* ------------------------------------------------------------------ */

export const SwarmAddArgsSchema = z
	.object({
		name: NameSchema,
		brief: z.string().min(1).max(32_000),
		model: z.string().min(1).max(120).optional(),
		channels: z.array(z.string().min(1).max(40)).max(16).optional(),
		/** one slice per spawned copy; spawns `<name>-1` .. `<name>-n` */
		tasks: z.array(z.string().min(1)).max(16).optional(),
		fork: z.string().min(1).max(64).optional(),
		workspace: z.enum(["inherit", "share", "branch"]).optional(),
	})
	.strict();

export const SwarmArgsSchema = z
	.object({
		action: z.enum(["status", "add", "kill", "title", "model", "channel"]),
		name: NameSchema.optional(),
		title: z.string().min(1).max(180).optional(),
		model: z.string().min(1).max(120).optional(),
		brief: z.string().min(1).max(32_000).optional(),
		channels: z.array(z.string().min(1).max(40)).max(16).optional(),
		tasks: z.array(z.string().min(1)).max(16).optional(),
		fork: z.string().min(1).max(64).optional(),
		workspace: z.enum(["inherit", "share", "branch"]).optional(),
		op: SwarmControlOpSchema.optional(),
		channel: z.string().min(1).max(40).optional(),
		topic: z.string().max(200).optional(),
	})
	.strict();
export type SwarmArgs = z.infer<typeof SwarmArgsSchema>;

export const PostMessageArgsSchema = z
	.object({
		text: z.string().min(1).max(32_000),
		channel: z.string().min(1).max(40).optional(),
	})
	.strict();

export const ReadBoardArgsSchema = z
	.object({
		since: SeqSchema.optional(),
		channel: z.string().min(1).max(40).optional(),
		limit: z.number().int().min(1).max(500).optional(),
	})
	.strict();

export const SwarmWaitArgsSchema = z
	.object({
		since: SeqSchema.optional(),
		mentions_only: z.boolean().optional(),
		timeout_ms: z.number().int().min(0).max(300_000).optional(),
	})
	.strict();

export const RESERVED_NAMES = Object.freeze(["all", "coordinator"]);
export const MAIN_CHANNEL = "main";

export function isReservedName(name: string): boolean {
	return RESERVED_NAMES.includes(name.toLowerCase());
}
