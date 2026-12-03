import { describe, expect, it } from "vitest";
import { WindowChannelRegistry } from "./ipc-listeners.js";

describe("WindowChannelRegistry", () => {
	it("keeps a shared channel active when one of multiple subscribers in the same window unmounts", () => {
		const registry = new WindowChannelRegistry();

		// App.tsx subscribes, then Today (NowSurface) also subscribes to the same channel.
		expect(registry.add(1, "aether:conversation-event")).toBe(1);
		expect(registry.add(1, "aether:conversation-event")).toBe(2);
		expect(registry.has(1, "aether:conversation-event")).toBe(true);

		// Navigating from Today -> Chat unmounts NowSurface, which must NOT kill App's stream.
		expect(registry.remove(1, "aether:conversation-event")).toBe(1);
		expect(registry.has(1, "aether:conversation-event")).toBe(true);

		// Only when the last listener unsubscribes should the channel become inactive.
		expect(registry.remove(1, "aether:conversation-event")).toBe(0);
		expect(registry.has(1, "aether:conversation-event")).toBe(false);
	});

	it("clamps extra removals at zero and isolates independent windows", () => {
		const registry = new WindowChannelRegistry();
		registry.add(1, "aether:conversation-event");
		registry.add(2, "aether:conversation-event");

		expect(registry.remove(1, "aether:conversation-event")).toBe(0);
		expect(registry.remove(1, "aether:conversation-event")).toBe(0);
		expect(registry.add(1, "aether:conversation-event")).toBe(1);
		expect(registry.has(1, "aether:conversation-event")).toBe(true);
		expect(registry.has(2, "aether:conversation-event")).toBe(true);

		registry.clearSender(1);
		expect(registry.has(1, "aether:conversation-event")).toBe(false);
		expect(registry.has(2, "aether:conversation-event")).toBe(true);
	});
});
