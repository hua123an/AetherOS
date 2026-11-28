import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonSupervisor } from "./daemon-supervisor.js";

afterEach(() => vi.useRealTimers());

describe("Electron daemon supervisor", () => {
	it("backs off repeated early exits and resets only after a stable run", async () => {
		vi.useFakeTimers();
		const start = vi.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error("startup failed"))
			.mockResolvedValue(undefined);
		const onFailure = vi.fn();
		const supervisor = createDaemonSupervisor(start, onFailure);

		await expect(supervisor.start()).rejects.toThrow("startup failed");
		expect(onFailure).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(249);
		expect(start).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(start).toHaveBeenCalledTimes(2);

		supervisor.notifyUnexpectedExit();
		await vi.advanceTimersByTimeAsync(499);
		expect(start).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(start).toHaveBeenCalledTimes(3);

		await vi.advanceTimersByTimeAsync(60_000);
		supervisor.notifyUnexpectedExit();
		await vi.advanceTimersByTimeAsync(249);
		expect(start).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(start).toHaveBeenCalledTimes(4);
	});

	it("cancels pending retries after an explicit stop", async () => {
		vi.useFakeTimers();
		const start = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("startup failed"));
		const supervisor = createDaemonSupervisor(start);

		await expect(supervisor.start()).rejects.toThrow("startup failed");
		supervisor.stop();
		expect(supervisor.isDesiredRunning()).toBe(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("allows restarting cleanly after an explicit stop", async () => {
		const start = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
		const supervisor = createDaemonSupervisor(start);

		await supervisor.start();
		expect(supervisor.isDesiredRunning()).toBe(true);

		supervisor.stop();
		expect(supervisor.isDesiredRunning()).toBe(false);

		await supervisor.start();
		expect(supervisor.isDesiredRunning()).toBe(true);
		expect(start).toHaveBeenCalledTimes(2);
		supervisor.stop();
	});
});
