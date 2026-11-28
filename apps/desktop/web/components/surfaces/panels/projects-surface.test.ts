import { describe, expect, it } from "vitest";
import { normalizeProjectSearch, projectMatchesSearch } from "./projects-surface";
import type { AgentInstance } from "../../../types";
const project: AgentInstance = { id: "instance-ABC", sessionId: "session-42", label: "  Fix   Keyboard Access  ", cwd: "/work/AetherOS", mode: "code", status: "online" };
describe("projects surface search", () => {
  it("normalizes case and whitespace", () => expect(normalizeProjectSearch("  FIX   keyboard\tACCESS  ")).toBe("fix keyboard access"));
	 it.each(["keyboard access", "INSTANCE-abc", "SESSION-42", "/work/aether"])("matches visible field %s", (query) => expect(projectMatchesSearch(project, query)).toBe(true));
	it("matches the session title supplied by the workspace", () =>
		expect(projectMatchesSearch(project, "release checklist", "Release Checklist")).toBe(true));
	 it("rejects unrelated text", () => expect(projectMatchesSearch(project, "unrelated")).toBe(false));
});
