/** Tracks Stop requests that race an IPC prompt which has not been admitted yet. */
export class SendStopGate {
	private readonly active = new Map<string, string | undefined>();
	private readonly requested = new Set<string>();

	begin(submissionId: string, instanceId?: string): void {
		this.active.set(submissionId, instanceId);
	}

	attach(submissionId: string, instanceId: string): void {
		if (this.active.has(submissionId)) this.active.set(submissionId, instanceId);
	}

	request(instanceId?: string): number {
		let requested = 0;
		for (const [submissionId, activeInstanceId] of this.active) {
			if (activeInstanceId === instanceId) {
				this.requested.add(submissionId);
				requested += 1;
			}
		}
		return requested;
	}

	isRequested(submissionId: string): boolean {
		return this.requested.has(submissionId);
	}

	consume(submissionId: string): boolean {
		return this.requested.delete(submissionId);
	}

	finish(submissionId: string): void {
		this.active.delete(submissionId);
		this.requested.delete(submissionId);
	}
}
