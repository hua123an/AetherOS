/**
 * Reference-counted IPC event channel registry keyed by `(webContentsId, channel)`.
 *
 * Multiple React components inside the same BrowserWindow subscribe to shared channels
 * such as `aether:conversation-event` (e.g. `App`, `NowSurface`, `SuperagentWork`).
 * A plain `Set<string>` let any unmounting view (navigating away from Today or switching
 * conversations) delete the channel for the entire window, silently dropping all live
 * streaming deltas and forcing fallback to synchronous journal polling.
 */
export class WindowChannelRegistry {
	private readonly counts = new Map<number, Map<string, number>>();

	add(senderId: number, channel: string): number {
		let channels = this.counts.get(senderId);
		if (!channels) {
			channels = new Map<string, number>();
			this.counts.set(senderId, channels);
		}
		const next = (channels.get(channel) ?? 0) + 1;
		channels.set(channel, next);
		return next;
	}

	remove(senderId: number, channel: string): number {
		const channels = this.counts.get(senderId);
		if (!channels) return 0;
		const next = (channels.get(channel) ?? 0) - 1;
		if (next <= 0) {
			channels.delete(channel);
			if (channels.size === 0) this.counts.delete(senderId);
			return 0;
		}
		channels.set(channel, next);
		return next;
	}

	has(senderId: number, channel: string): boolean {
		return (this.counts.get(senderId)?.get(channel) ?? 0) > 0;
	}

	clearSender(senderId: number): void {
		this.counts.delete(senderId);
	}

	summary(): string {
		return [...this.counts.values()].map((channels) => channels.size).join(",");
	}
}
