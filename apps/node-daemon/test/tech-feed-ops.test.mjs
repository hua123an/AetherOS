import { beforeEach, describe, expect, it } from "vitest";
import { classifyTechFeedItem, getTechFeed, resetTechFeedCache } from "../dist/tech-feed-ops.js";

describe("tech-feed-ops", () => {
	beforeEach(() => {
		resetTechFeedCache();
	});

	it("classifies ai-agent, ai, and general tech stories accurately", () => {
		expect(classifyTechFeedItem("Building multi-agent workflows with MCP and tool use")).toBe("ai-agent");
		expect(classifyTechFeedItem("OpenAI releases new reasoning LLM with faster inference")).toBe("ai");
		expect(classifyTechFeedItem("PostgreSQL 18 adds native async I/O improvements")).toBe("tech");
	});

	it("merges, deduplicates, sorts, and filters feeds across sources", async () => {
		const fetchJson = async (url) => {
			if (url.includes("search_by_date")) {
				return {
					hits: [
						{
							objectID: "1",
							title: "Autonomous AI Agent benchmark 2026",
							url: "https://example.com/agent-bench",
							points: 180,
							num_comments: 42,
							created_at: "2026-11-19T08:00:00Z",
						},
						{
							objectID: "2",
							title: "TypeScript 6.0 released",
							url: "https://example.com/typescript",
							points: 95,
							created_at: "2026-11-19T07:00:00Z",
						},
					],
				};
			}
			if (url.includes("front_page")) {
				return {
					hits: [
						{
							objectID: "1-dup",
							title: "Autonomous AI Agent benchmark 2026",
							url: "https://example.com/agent-bench",
							points: 180,
							created_at: "2026-11-19T08:00:00Z",
						},
					],
				};
			}
			if (url.includes("daily_papers")) {
				return [
					{
						paper: {
							id: "2611.00001",
							title: "Self-improving Multi-Agent Tool Use",
							summary: "We study autonomous agent coordination.",
							publishedAt: "2026-11-19T09:00:00Z",
							upvotes: 64,
						},
					},
				];
			}
			throw new Error("unexpected url");
		};

		const all = await getTechFeed({ topic: "all", fetchJson });
		expect(all.items).toHaveLength(3);
		expect(all.items[0].id).toBe("hf:2611.00001");
		expect(all.items[1].id).toBe("hn:1");
		expect(all.items[2].category).toBe("tech");

		const agentOnly = await getTechFeed({ topic: "ai-agent", fetchJson });
		expect(agentOnly.items.map((item) => item.id)).toEqual(["hf:2611.00001", "hn:1"]);
	});

	it("returns available sources when one feed fails", async () => {
		const fetchJson = async (url) => {
			if (url.includes("daily_papers")) throw new Error("timeout");
			return {
				hits: [
					{
						objectID: "9",
						title: "MCP server best practices for AI agents",
						url: "https://example.com/mcp",
						created_at: "2026-11-19T08:30:00Z",
					},
				],
			};
		};

		const result = await getTechFeed({ topic: "all", fetchJson });
		expect(result.items).toHaveLength(1);
		expect(result.partialError).toContain("Hugging Face Papers: timeout");
	});
});
