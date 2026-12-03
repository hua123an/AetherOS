export type RestartScheduler = {
	setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
	clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

/** Keep the Electron-managed daemon available across startup failures and process exits. */
export function createDaemonSupervisor(
	startDaemon: () => Promise<void>,
	onFailure: (error: unknown) => void = () => undefined,
	scheduler: RestartScheduler = globalThis,
) {
	let desiredRunning = false;
	let restartTimer: ReturnType<typeof setTimeout> | undefined;
	let stableTimer: ReturnType<typeof setTimeout> | undefined;
	let restartAttempt = 0;
	let starting: Promise<void> | undefined;
	const stableRunMs = 60_000;

	const clearStableTimer = (): void => {
		if (!stableTimer) return;
		scheduler.clearTimeout(stableTimer);
		stableTimer = undefined;
	};

	const scheduleRestart = (): void => {
		if (!desiredRunning || restartTimer) return;
		clearStableTimer();
		const delayMs = Math.min(30_000, 250 * 2 ** Math.min(7, restartAttempt++));
		restartTimer = scheduler.setTimeout(() => {
			restartTimer = undefined;
			void run().catch(() => undefined);
		}, delayMs);
		(restartTimer as NodeJS.Timeout).unref?.();
	};

	const run = (): Promise<void> => {
		if (!desiredRunning) return Promise.resolve();
		if (starting) return starting;
		starting = startDaemon().then(() => {
			clearStableTimer();
			stableTimer = scheduler.setTimeout(() => {
				stableTimer = undefined;
				restartAttempt = 0;
			}, stableRunMs);
			(stableTimer as NodeJS.Timeout).unref?.();
		}).catch((error: unknown) => {
			onFailure(error);
			scheduleRestart();
			throw error;
		}).finally(() => { starting = undefined; });
		return starting;
	};

	return {
		start(): Promise<void> {
			desiredRunning = true;
			clearStableTimer();
			restartAttempt = 0;
			if (restartTimer) { scheduler.clearTimeout(restartTimer); restartTimer = undefined; }
			return run();
		},
		notifyUnexpectedExit(): void { scheduleRestart(); },
		stop(): void {
			desiredRunning = false;
			clearStableTimer();
			if (restartTimer) { scheduler.clearTimeout(restartTimer); restartTimer = undefined; }
		},
		isDesiredRunning(): boolean { return desiredRunning; },
	};
}
