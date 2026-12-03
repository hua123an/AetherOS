import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const petSource = readFileSync(new URL("../components/pet/desktop-pet.tsx", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
const electronMainSource = readFileSync(new URL("../../electron/main.ts", import.meta.url), "utf8");

describe("pet session isolation", () => {
	it("owns its own conversation instead of borrowing the user's active session", () => {
		// The pet has a durable chat of its own, discoverable by label across restarts...
		expect(petSource).toContain('const COMPANION_SESSION_LABEL = "小窗对话";');
		expect(petSource).toContain("label: COMPANION_SESSION_LABEL, pet: true");
		expect(petSource).toContain("inst.label === COMPANION_SESSION_LABEL");
		// ...and nothing resolves a session through the main window's active chat.
		expect(petSource).not.toContain("resolveRealSessionId");
		expect(petSource).not.toContain("activeSessionId");
		expect(petSource).not.toContain("if (!isValidSessionId(sessionIdRef.current)) setSessionId(instId);");
	});

	it("routes perception prompts to a throwaway thread and user prompts to its own chat", () => {
		expect(petSource).toContain("const targetId = opts?.perception ? await ensurePerceptionSession(false) : await ensureCompanionSession();");
		expect(petSource).toContain('desktopApi.createConversation({ mode: "work", label: "感知会话", ephemeral: true })');
		// Both automatic entry points are marked as perception.
		expect(petSource.match(/perception: true,/g)?.length).toBe(2);
	});

	it("destroys the perception thread the moment its turn settles", () => {
		expect(petSource).not.toContain("PERCEPTION_SESSION_IDLE_MS");
		const settleBlock = petSource.slice(
			petSource.indexOf('type === "agent_settled" ||'),
			petSource.indexOf('} else if (type === "send_error"'),
		);
		expect(settleBlock).toContain("if (instId === perceptionSessionRef.current) {");
		expect(settleBlock).toContain("void disposePerceptionSession();");
		expect(petSource).toContain("for (const delayMs of [0, 400, 1_200])");
	});

	it("keeps pet-owned sessions out of the main window's active conversation", () => {
		expect(apiSource).toContain("ephemeral: input.ephemeral,");
		expect(apiSource).toContain("pet: input.pet,");
		// Creating, sending and reading a pet session all bypass the active-chat bookkeeping.
		expect(electronMainSource).toContain("if (input.ephemeral === true || input.pet === true) nonUserSessionIds.add(id);");
		expect(electronMainSource).toContain("if (!nonUserSessionIds.has(sessionId)) {");
		const sendBlock = electronMainSource.slice(
			electronMainSource.indexOf('case "send_message":'),
			electronMainSource.indexOf('case "retry_last_turn":'),
		);
		expect(sendBlock).toContain("if (!nonUserSessionIds.has(sessionId)) {");
		const readBlock = electronMainSource.slice(
			electronMainSource.indexOf('case "get_conversation": {'),
			electronMainSource.indexOf('case "watch_conversation_stream":'),
		);
		expect(readBlock).toContain("if (!nonUserSessionIds.has(sessionId)) {");
		expect(electronMainSource).toContain("nonUserSessionIds.delete(sessionId);");
	});
});
