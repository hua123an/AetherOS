import { MAIN_CHANNEL, type SwarmControl, type SwarmMember, type SwarmPost, type SwarmRole } from "./contracts.js";

/**
 * Mention and channel semantics.
 *
 * Ported from the board rules the native swarm uses, with one difference: this module is
 * pure. It reads a post list and returns what a member can see, so the same functions serve
 * the wake engine, the `read_board` tool and any UI without a second implementation.
 */

const TOKEN = /[A-Za-z0-9_-]/;
const WORD_START_BEFORE = /[^A-Za-z0-9_-]/;

export function normalizeChannel(channel: string | undefined | null): string {
	const value = (channel ?? "").trim().replace(/^#/, "").toLowerCase();
	return value === "" ? MAIN_CHANNEL : value;
}

export function channelOf(post: SwarmPost): string {
	return normalizeChannel(post.channel);
}

export function isControlPost(post: SwarmPost): boolean {
	return post.kind === "control" && post.control !== undefined;
}

function isWordStart(text: string, at: number): boolean {
	return at === 0 || WORD_START_BEFORE.test(text[at - 1]!);
}

/** Read the token that starts at `from`, or null when there is none. */
function readToken(text: string, from: number): string | null {
	let end = from;
	while (end < text.length && TOKEN.test(text[end]!)) end += 1;
	return end === from ? null : text.slice(from, end);
}

/** `parser` matches `@parser` and also `@parser-1` when copies were spawned as a group. */
export function nameMatches(token: string, name: string): boolean {
	if (token === name) return true;
	const head = `${name}-`;
	if (!token.startsWith(head)) return false;
	const suffix = token.slice(head.length);
	return suffix.length > 0 && /^[0-9]+$/.test(suffix);
}

export type ParsedMentions = {
	/** member names addressed by name or group prefix, in first-seen order */
	names: string[];
	/** `@all` was used */
	all: boolean;
	/** `@#channel` targets, normalized, never `main` */
	channels: string[];
};

export function parseMentions(text: string, names: readonly string[]): ParsedMentions {
	const found = new Set<string>();
	const channels = new Set<string>();
	let all = false;
	for (let index = 0; index < text.length; index += 1) {
		if (text[index] !== "@" || !isWordStart(text, index)) continue;
		const channel = text[index + 1] === "#";
		const token = readToken(text, channel ? index + 2 : index + 1);
		if (!token) continue;
		if (channel) {
			const target = normalizeChannel(token);
			if (target !== MAIN_CHANNEL) channels.add(target);
			continue;
		}
		const lower = token.toLowerCase();
		if (lower === "all") {
			all = true;
			continue;
		}
		for (const name of names) {
			if (nameMatches(lower, name.toLowerCase())) found.add(name);
		}
	}
	return { names: [...found], all, channels: [...channels] };
}

/** True when this post names the member directly, by group prefix, or through `@all`. */
export function mentions(post: SwarmPost, name: string, allNames: readonly string[]): boolean {
	if (post.agent.toLowerCase() === name.toLowerCase()) return false;
	const parsed = parseMentions(post.text, [name]);
	if (parsed.names.length > 0) return true;
	return parseMentions(post.text, allNames).all;
}

/** Coordinator, narrator and monitor watch every channel; workers start on main only. */
export function defaultChannelsForRole(role: SwarmRole): string[] {
	return role === "worker" ? [MAIN_CHANNEL] : ["*"];
}

export function effectiveChannels(member: Pick<SwarmMember, "role" | "channels">): string[] {
	if (member.channels && member.channels.length > 0) return member.channels.map(normalizeChannel);
	return defaultChannelsForRole(member.role);
}

export function seesChannel(member: Pick<SwarmMember, "role" | "channels">, channel: string): boolean {
	const channels = effectiveChannels(member);
	if (channels.includes("*")) return true;
	const target = normalizeChannel(channel);
	return channels.includes(target) || target === MAIN_CHANNEL;
}

/** A control post only moves its own target channel; ordinary posts go to theirs. */
export function postChannel(post: SwarmPost): string {
	return post.control ? normalizeChannel(post.control.channel) : channelOf(post);
}

export function seesPost(member: Pick<SwarmMember, "role" | "channels">, post: SwarmPost): boolean {
	return seesChannel(member, postChannel(post));
}

export type ChannelState = {
	topic: string;
	archived: boolean;
	createdBy: string | null;
	subscribers: Set<string>;
};

/**
 * Replay channel control posts to the head. Channels are derived state: the board stays the
 * single source of truth, so a restart needs no migration and a replayed board renders the same.
 */
export function channelsAt(posts: readonly SwarmPost[]): Map<string, ChannelState> {
	const channels = new Map<string, ChannelState>();
	const ensure = (channel: string): ChannelState => {
		const existing = channels.get(channel);
		if (existing) return existing;
		const created: ChannelState = { topic: "", archived: false, createdBy: null, subscribers: new Set() };
		channels.set(channel, created);
		return created;
	};
	ensure(MAIN_CHANNEL);
	for (const post of posts) {
		const control: SwarmControl | undefined = post.control;
		if (!control) continue;
		const channel = normalizeChannel(control.channel);
		const state = ensure(channel);
		switch (control.op) {
			case "create": {
				state.createdBy = post.agent;
				if (control.topic) state.topic = control.topic;
				for (const member of control.members ?? []) state.subscribers.add(member);
				break;
			}
			case "archive":
				state.archived = true;
				break;
			case "subscribe":
				for (const member of control.members ?? []) state.subscribers.add(member);
				break;
			case "unsubscribe":
				for (const member of control.members ?? []) state.subscribers.delete(member);
				break;
		}
	}
	return channels;
}

export function subscriberChannels(posts: readonly SwarmPost[], name: string): string[] {
	const result: string[] = [];
	for (const [channel, state] of channelsAt(posts)) {
		if (channel === MAIN_CHANNEL) continue;
		if (state.subscribers.has(name)) result.push(channel);
	}
	return result;
}
