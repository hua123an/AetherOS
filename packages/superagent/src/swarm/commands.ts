/**
 * The `/swarm` command.
 *
 * The operator types a requirement and nothing else:
 *
 *   /swarm 把 parser 的三个失败用例修掉，别动测试
 *
 * Who works on it, how many agents, how the work splits — that is the coordinator's call, not
 * the operator's. So this only has to recognise the command and hand the coordinator a brief
 * that says "delegate, do not do it yourself". `@` is never involved: the composer uses it for
 * file references.
 */

export type SwarmCommand =
	/** `/swarm` alone: report who is on the board and what state they are in. */
	| { kind: "status" }
	/** `/swarm <requirement>`: the coordinator decides composition and dispatches. */
	| { kind: "requirement"; body: string }
	/** `/swarm guard on|off`: the read-only coordinator guard. */
	| { kind: "guard"; enabled: boolean };

const PREFIX = /^\/swarm(?:\s+([\s\S]*))?$/i;

export function parseSwarmCommand(text: string): SwarmCommand | null {
	const match = PREFIX.exec(text.trim());
	if (!match) return null;
	const body = (match[1] ?? "").trim();
	if (!body || /^status$/i.test(body)) return { kind: "status" };
	const guard = /^guard\s+(on|off)$/i.exec(body);
	if (guard) return { kind: "guard", enabled: guard[1]!.toLowerCase() === "on" };
	return { kind: "requirement", body };
}

/**
 * The brief prepended to the coordinator's turn.
 *
 * It is not a second system prompt: it is the operator's instruction that this turn must be
 * delegated. The rules are the ones that decide whether a swarm is cheap or expensive, so they
 * are stated once, here, rather than left to the model's judgement.
 */
export function renderSwarmBrief(body: string): string {
	return [
		"用户要求用 swarm 完成下面的任务。你是协调者：**自己决定要几个 worker、怎么分工**，不要问用户。",
		"",
		"规则：",
		"- 本回合你只有协同/板报工具（`swarm` / `post_message` / `read_board` / `swarm_wait`），没有本地读写或 bash 工具，无法亲自扫描或改文件；不要说“我自己直接扫描”。",
		"- 需要读代码、查本地环境或执行命令时至少派 1 个 worker；先按能真正并行的部分拆活：一个 worker 一个文件 / 一个目标 / 一个问题，两个 worker 改同一个文件就是设计失败。",
		"- 用 `swarm{action:\"add\", name, brief}` 派活（多个同构切片可传 `tasks` 数组自动拆成 `<name>-1..n`）。brief 必须自包含：worker 看不到这段对话，要说清它拥有什么、不许碰什么、什么算完成。",
		"- 只有用户要求独立复核，或结果需要独立验证时，才另派只读 verifier。简单任务用成员提供的证据核对即可。",
		"- 协调者不写代码、不跑长任务：派完活后简短告知分工就结束回合，等板上的回报。",
		"- 名字按职责取（parser / verifier / docs），小写、唯一。",
		"",
		"需求：",
		body,
	].join("\n");
}
