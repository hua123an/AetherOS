import { describe, expect, it } from "vitest";
import { expandMentions, mentionCandidates } from "./mentions";

const models = [
	{ provider: "自建", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
	{ provider: "gateway", id: "Qwen/Qwen3.7-Flash", name: "Qwen3.7 Flash" },
	{ provider: "自建", id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
];

describe("mention candidates", () => {
	it("always offers 所有人 first", () => {
		const list = mentionCandidates(models, "");
		expect(list[0]).toEqual({ label: "所有人", model: "__all__", all: true });
		expect(list).toHaveLength(4);
	});

	it("filters by model name or model key", () => {
		expect(mentionCandidates(models, "qwen").map((item) => item.model)).toEqual([
			"__all__",
			"gateway/Qwen/Qwen3.7-Flash",
		]);
		expect(mentionCandidates(models, "gemini").map((item) => item.label)).toContain(
			"Gemini 3.5 Flash Lite",
		);
	});

	it("caps the list so the menu stays usable", () => {
		const many = Array.from({ length: 30 }, (_, index) => ({
			provider: "p",
			id: `m-${index}`,
			name: `模型 ${index}`,
		}));
		expect(mentionCandidates(many, "", 5)).toHaveLength(5);
	});
});

describe("expanding mentions", () => {
	it("@所有人 expands to every model and dedupes", () => {
		const targets = expandMentions([{ label: "所有人", model: "__all__", all: true }], models);
		expect(targets).toHaveLength(3);
		expect(targets.map((target) => target.model)).toContain("gateway/Qwen/Qwen3.7-Flash");
	});

	it("keeps explicit picks and drops duplicates", () => {
		const targets = expandMentions(
			[
				{ label: "Claude Sonnet 4.6", model: "自建/claude-sonnet-4-6", all: false },
				{ label: "Claude Sonnet 4.6", model: "自建/claude-sonnet-4-6", all: false },
			],
			models,
		);
		expect(targets).toEqual([{ label: "Claude Sonnet 4.6", model: "自建/claude-sonnet-4-6" }]);
	});
});
