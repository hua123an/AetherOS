import { SwarmPostSchema, type SwarmMember, type SwarmPost } from "./contracts.js";
import { channelsAt, normalizeChannel, parseMentions, seesPost, type ChannelState } from "./mentions.js";

/**
 * The board: an append-only, ordered log of posts.
 *
 * `seq` is the only cursor. Every member keeps its own watermark so a slow member never
 * loses work to a fast one, and a restart is a tail read from `lastReadSeq`.
 */

export type AppendInput = {
	agent: string;
	text: string;
	kind?: SwarmPost["kind"];
	channel?: string;
	control?: SwarmPost["control"];
	at?: string;
};

export type BoardView = {
	posts: SwarmPost[];
	head: number;
};

export type ViewOptions = { since?: number; channel?: string; limit?: number };

export type SwarmBoard = {
	readonly posts: readonly SwarmPost[];
	head(): number;
	append(input: AppendInput): SwarmPost;
	load(posts: readonly SwarmPost[]): void;
	since(seq: number, filter?: { channel?: string }): SwarmPost[];
	visibleTo(member: SwarmMember, options?: ViewOptions): BoardView;
	unreadFor(member: SwarmMember): SwarmPost[];
	channels(): Map<string, ChannelState>;
	channelsOf(member: SwarmMember): string[];
};

function nextSeq(posts: readonly SwarmPost[]): number {
	const last = posts[posts.length - 1];
	return last ? last.seq + 1 : 1;
}

export function createSwarmBoard(initial: readonly SwarmPost[] = []): SwarmBoard {
	const posts: SwarmPost[] = [...initial].sort((left, right) => left.seq - right.seq);

	return {
		get posts() {
			return posts;
		},
		head: () => (posts.length === 0 ? 0 : posts[posts.length - 1]!.seq),
		append(input) {
			const post = SwarmPostSchema.parse({
				seq: nextSeq(posts),
				agent: input.agent,
				text: input.text,
				at: input.at ?? new Date().toISOString(),
				kind: input.kind ?? "post",
				...(input.channel ? { channel: normalizeChannel(input.channel) } : {}),
				...(input.control ? { control: input.control } : {}),
			});
			posts.push(post);
			return post;
		},
		load(next) {
			posts.length = 0;
			posts.push(...[...next].sort((left, right) => left.seq - right.seq));
		},
		since(seq, filter) {
			const channel = filter?.channel ? normalizeChannel(filter.channel) : null;
			return posts.filter((post) => post.seq > seq && (channel === null || normalizeChannel(post.channel) === channel));
		},
		visibleTo(member, options = {}) {
			const since = options.since ?? 0;
			const one = options.channel && options.channel !== "*" ? normalizeChannel(options.channel) : null;
			const selected = posts.filter((post) => {
				if (post.seq <= since) return false;
				return one === null ? seesPost(member, post) : normalizeChannel(post.channel) === one;
			});
			const limit = options.limit && options.limit > 0 ? options.limit : selected.length;
			return { posts: selected.slice(-limit), head: this.head() };
		},
		/** Posts the member has not caught up to yet, in the channels it sees. */
		unreadFor(member) {
			return posts.filter((post) => post.seq > member.lastReadSeq && seesPost(member, post));
		},
		channels: () => channelsAt(posts),
		channelsOf(member) {
			return [...channelsAt(posts).entries()]
				.filter(([, state]) => state.subscribers.has(member.name))
				.map(([channel]) => channel);
		},
	};
}

/** Names a post addresses, used to route a brief into a member's first channel. */
export function mentionsIn(post: SwarmPost, names: readonly string[]): string[] {
	return parseMentions(post.text, names).names;
}
