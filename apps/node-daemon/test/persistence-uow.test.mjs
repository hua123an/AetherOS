import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("Repository ports and Unit of Work commit atomically, roll back failures, and enforce idempotency", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-uow-test-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, { withNodeUnitOfWork }] = await Promise.all([
			import("../dist/database.js"), import("../dist/persistence.js"),
		]);
		await initializeNodeDatabase();
		const ticketId = randomUUID();
		const epochDb = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"));
		const epoch = Number(epochDb.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get().value);
		epochDb.prepare("INSERT INTO work_triggers(id,source,thread_id,actor,payload,admission,received_at) VALUES(?,?,?,?,?,?,?)")
			.run(ticketId, "test", randomUUID(), "local-user", "{}", "{}", new Date().toISOString());
		epochDb.prepare(`INSERT INTO work_tickets(id,trigger_id,source,thread_id,title,mandate_json,state,assignment_state,cwd,session_id,created_at,updated_at,epoch)
			VALUES(?,?,?,?,?,?,'open','queued',NULL,NULL,?,?,?)`).run(ticketId, ticketId, "test", randomUUID(), "ticket", "{}", new Date().toISOString(), new Date().toISOString(), epoch);
		epochDb.close();
		const event = {
			id: randomUUID(), topic: "test.committed", aggregateId: "fixture-1",
			dedupeKey: "test-uow:fixture-1", payloadJson: JSON.stringify({ ok: true }), createdAt: new Date().toISOString(),
		};
		assert.equal(withNodeUnitOfWork((unit) => unit.runtimeOutbox.append(event)), true);
		assert.equal(withNodeUnitOfWork((unit) => unit.runtimeOutbox.append({ ...event, id: randomUUID() })), false);
		const inbound = { eventId: randomUUID(), source: "fake-webhook", idempotencyKey: "fake-webhook:delivery-1", payloadJson: "{\"ok\":true}", receivedAt: new Date().toISOString() };
		assert.equal(withNodeUnitOfWork((unit) => unit.runtimeInbox.accept(inbound)), true);
		assert.equal(withNodeUnitOfWork((unit) => unit.runtimeInbox.accept({ ...inbound, eventId: randomUUID() })), false);
		assert.equal(withNodeUnitOfWork((unit) => unit.runtimeInbox.markProcessed(inbound.eventId, new Date().toISOString())), true);
		assert.equal(withNodeUnitOfWork((unit) => unit.runtimeInbox.markProcessed(inbound.eventId, new Date().toISOString())), false);
		assert.equal(withNodeUnitOfWork((unit) => unit.workTickets.compareAndSwap({ id: ticketId, expectedRevision: 1, expectedEpoch: epoch, expectedState: "open", state: "waiting_for_person", assignmentState: "queued", updatedAt: new Date().toISOString() })), true);
		assert.equal(withNodeUnitOfWork((unit) => unit.workTickets.compareAndSwap({ id: ticketId, expectedRevision: 1, expectedEpoch: epoch, expectedState: "open", state: "ended", assignmentState: "ended", updatedAt: new Date().toISOString() })), false, "stale revisions cannot overwrite a ticket");
		assert.equal(withNodeUnitOfWork((unit) => unit.workTickets.compareAndSwap({ id: ticketId, expectedRevision: 2, expectedEpoch: epoch, expectedState: "waiting_for_person", state: "ended", assignmentState: "ended", updatedAt: new Date().toISOString() })), true);
		assert.throws(() => withNodeUnitOfWork((unit) => unit.workTickets.compareAndSwap({ id: ticketId, expectedRevision: 3, expectedEpoch: epoch, expectedState: "ended", state: "open", assignmentState: "queued", updatedAt: new Date().toISOString() })), /Invalid work ticket state transition/);
		assert.equal(withNodeUnitOfWork((unit) => unit.workTickets.compareAndSwap({ id: ticketId, expectedRevision: 3, expectedEpoch: epoch - 1, expectedState: "ended", state: "ended", assignmentState: "ended", updatedAt: new Date().toISOString() })), false, "stale daemon epochs cannot update tickets");
		assert.throws(() => withNodeUnitOfWork((unit) => {
			unit.runtimeOutbox.append({ ...event, id: randomUUID(), topic: "test.rolled_back", dedupeKey: "test-uow:rollback" });
			throw new Error("injected failure");
		}), /injected failure/);
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			assert.equal(db.prepare("SELECT COUNT(*) AS count FROM runtime_outbox WHERE dedupe_key=?").get(event.dedupeKey).count, 1);
			assert.equal(db.prepare("SELECT COUNT(*) AS count FROM runtime_outbox WHERE dedupe_key='test-uow:rollback'").get().count, 0);
		} finally { db.close(); }

		const competingTicketId = randomUUID();
		const setup = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"));
		setup.prepare("INSERT INTO work_triggers(id,source,thread_id,actor,payload,admission,received_at) VALUES(?,?,?,?,?,?,?)")
			.run(competingTicketId, "test", randomUUID(), "local-user", "{}", "{}", new Date().toISOString());
		setup.prepare(`INSERT INTO work_tickets(id,trigger_id,source,thread_id,title,mandate_json,state,assignment_state,cwd,session_id,created_at,updated_at,epoch)
			VALUES(?,?,?,?,?,?,'open','queued',NULL,NULL,?,?,?)`).run(competingTicketId, competingTicketId, "test", randomUUID(), "race ticket", "{}", new Date().toISOString(), new Date().toISOString(), epoch);
		setup.close();
		const persistenceUrl = new URL("../dist/persistence.js", import.meta.url).href;
		const contender = (state) => new Promise((resolve, reject) => {
			const script = `import { withNodeUnitOfWork } from ${JSON.stringify(persistenceUrl)}; const changed = withNodeUnitOfWork(unit => unit.workTickets.compareAndSwap({ id: ${JSON.stringify(competingTicketId)}, expectedRevision: 1, expectedEpoch: ${epoch}, expectedState: "open", state: ${JSON.stringify(state)}, assignmentState: "queued", updatedAt: new Date().toISOString() })); process.stdout.write(JSON.stringify({ changed }));`;
			const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
			child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
			child.once("error", reject);
			child.once("exit", (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`CAS contender exited ${code}: ${stderr}`)));
		});
		const results = await Promise.all([contender("waiting_for_person"), contender("in_review")]);
		assert.equal(results.filter((result) => result.changed).length, 1, "only one process may commit a revision-1 transition");
		const verifyRace = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			const ticket = verifyRace.prepare("SELECT state,revision,epoch FROM work_tickets WHERE id=?").get(competingTicketId);
			assert.equal(ticket.revision, 2);
			assert.equal(ticket.epoch, epoch);
			assert.ok(["waiting_for_person", "in_review"].includes(ticket.state));
		} finally { verifyRace.close(); }
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
