/**
 * Swarm: several agents, one shared board, and a park/wake state machine.
 *
 * The board is the only source of truth. A member that has nothing to do is parked at a
 * sequence watermark and costs nothing; a post that names it is the doorbell that resumes it.
 * Nothing here calls a model: the host supplies a `SwarmRuntimePort`.
 */

export { createSwarmBoard, mentionsIn } from "./board.js";
export { parseSwarmCommand, renderSwarmBrief } from "./commands.js";
export type { SwarmCommand } from "./commands.js";
export type { AppendInput, BoardView, SwarmBoard, ViewOptions } from "./board.js";
export {
	MAIN_CHANNEL,
	PostMessageArgsSchema,
	ReadBoardArgsSchema,
	RESERVED_NAMES,
	SwarmAddArgsSchema,
	SwarmArgsSchema,
	SwarmControlOpSchema,
	SwarmControlSchema,
	SwarmMemberSchema,
	SwarmMetaSchema,
	SwarmPhaseSchema,
	SwarmPostKindSchema,
	SwarmPostSchema,
	SwarmRoleSchema,
	SwarmRosterSchema,
	SwarmWaitArgsSchema,
	SwarmWakeModeSchema,
	isReservedName,
} from "./contracts.js";
export type {
	SwarmArgs,
	SwarmControl,
	SwarmControlOp,
	SwarmMember,
	SwarmMeta,
	SwarmPhase,
	SwarmPost,
	SwarmPostKind,
	SwarmRole,
	SwarmRoster,
	SwarmWakeMode,
} from "./contracts.js";
export {
	channelOf,
	channelsAt,
	defaultChannelsForRole,
	effectiveChannels,
	mentions,
	nameMatches,
	normalizeChannel,
	parseMentions,
	postChannel,
	seesChannel,
	seesPost,
	subscriberChannels,
} from "./mentions.js";
export type { ChannelState, ParsedMentions } from "./mentions.js";
export { createSwarmService } from "./service.js";
export type { MemberStatus, SwarmRuntimePort, SwarmService, SwarmServiceOptions } from "./service.js";
export { createFileSwarmStore, swarmStorePaths } from "./store.js";
export type { SwarmStore, SwarmStorePaths } from "./store.js";
export { createSwarmTools } from "./tools.js";
export type { SwarmToolDescriptor, SwarmToolResult, SwarmToolsInput } from "./tools.js";
export { catchUp, concerning, createWakeEngine, decideWake, fastForwardAuthor, parkDecision } from "./wake.js";
export type { DecideInput, WakeDecision, WakeEngine, WakeEngineInput, WakeReason } from "./wake.js";
