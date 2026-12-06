import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { drizzle as pgDrizzle } from "drizzle-orm/bun-sql";
import { cleanDb, readTestMessageContent } from "../../../tests/setup";
import {
	backgroundTasks,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	runtimePublicationOutbox,
} from "../../db/schema";
import * as workerRead from "../../db/worker-read";
import { narratorTraitsLock } from "../../lib/async-mutex";
import { drainCommunicationWork } from "../agent-runtime/async-work";
import { MAILBOX_LIMITS as L } from "../agent-runtime/limits";
import { createMailboxStore } from "../agent-runtime/mailbox";
import { createPostgresRuntimeQueue } from "../agent-runtime/postgres-runtime-queue";
import type { PublicationClock } from "../agent-runtime/publication";
import { backgroundOccupancyStore } from "../background-occupancy-store";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
mock.module("../../db", () => ({ db, sqlite, activeDatabaseBackend: "sqlite" }));
const { backgroundTaskService: tasks } = await import("../background-task-service");
const {
	runtimePublication: publisher,
	createRuntimePublicationService,
	createPgPublicationService,
} = await import("../agent-runtime/publication");
publisher.stop(); // Tests explicitly step the production worker; no clock races.
tasks.setBroadcastFnForTests(() => {});
const mailbox = createMailboxStore(db);
const pendingBroadcasts = new Set<Promise<void>>();
const broadcasts = tasks as unknown as Record<
	"broadcastTaskUpsert" | "broadcastListDelta",
	(...args: unknown[]) => Promise<void>
>;
for (const method of ["broadcastTaskUpsert", "broadcastListDelta"] as const) {
	const original = broadcasts[method].bind(tasks);
	broadcasts[method] = (...args) => {
		const work = original(...args);
		pendingBroadcasts.add(work);
		void work.then(
			() => pendingBroadcasts.delete(work),
			() => pendingBroadcasts.delete(work),
		);
		return work;
	};
}
async function drain() {
	await backgroundOccupancyStore.drain();
	while (pendingBroadcasts.size) await Promise.allSettled([...pendingBroadcasts]);
}
const time = "2026-09-09T00:00:00.000Z";
function pending(kind: "agent" | "bash") {
	return db
		.select()
		.from(narratorBufferedMessages)
		.where(
			and(
				eq(narratorBufferedMessages.narratorId, "parent"),
				eq(narratorBufferedMessages.noticeKind, kind),
				eq(narratorBufferedMessages.state, "queued"),
			),
		)
		.orderBy(asc(narratorBufferedMessages.arrivalSeq))
		.all();
}
function fill(kind: "agent" | "bash") {
	for (let i = 0; i < L.noticePending; i++)
		mailbox.enqueue({
			kind: "task_notice",
			noticeKind: kind,
			narratorId: "parent",
			sourceKey: `old-${kind}-${i}`,
			text: "old",
			projectedByteSize: 3,
		});
}
async function startBash(id: string) {
	return tasks.createBashTask({ id, parentNarratorId: "parent", command: "true", alias: id });
}
beforeEach(async () => {
	await drain();
	cleanDb(sqlite);
	db.insert(narrators)
		.values([
			{ id: "parent", createdAt: time, updatedAt: time },
			{
				id: "child",
				parentNarratorId: "parent",
				variant: "subagent:general",
				createdAt: time,
				updatedAt: time,
			},
		])
		.run();
});
afterAll(async () => {
	publisher.stop();
	await drain();
	mock.restore();
	await fixture.close();
});

test("transferred terminal notice still wakes its idle recipient when Worker metadata fails", async () => {
	const service = createRuntimePublicationService(db);
	service.stop();
	const wake = mock(() => {});
	service.setWake(wake);
	const run = {
		producerKind: "agent" as const,
		taskId: "child",
		recipientId: "parent",
		logicalRunId: "wake-failure",
	};
	service.store.reserveRunSlots(run);
	service.store.commitIntent({
		...run,
		eventKind: "completed",
		summary: "ready",
		resultRef: "message:ready",
	});
	const read = spyOn(workerRead, "readQueryFirst").mockRejectedValueOnce(
		new Error("metadata Worker unavailable"),
	);
	try {
		const result = await service.flushRecipient("parent").catch((error) => error);
		expect(wake).toHaveBeenCalledWith("parent");
		expect(result).toBe(1);
		expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(0);
		expect(pending("agent")).toHaveLength(1);
		expect(await service.flushRecipient("parent")).toBe(0);
		expect(wake).toHaveBeenCalledTimes(1);
	} finally {
		read.mockRestore();
	}
});

/** Drive the production scheduler; the PG facade uses an async port over this SQLite fixture. */
function scheduledPublication(backend: "sqlite" | "postgres") {
	const ticks: Array<{ delay: number; callback: () => void; cancelled: boolean }> = [];
	const delays: number[] = [];
	const clock: PublicationClock = {
		after(delay, callback) {
			const tick = { delay, callback, cancelled: false };
			ticks.push(tick);
			return () => {
				tick.cancelled = true;
			};
		},
	};
	const sqliteService = createRuntimePublicationService(db, clock);
	const store = sqliteService.store;
	let service: Pick<typeof sqliteService, "schedule" | "stop" | "setWake"> = sqliteService;
	if (backend === "postgres") {
		sqliteService.stop();
		// drizzle.mock provides a typed handle without opening any connection. The real
		// PG builder is preserved; only its execution result is supplied by the fixture.
		const queue = createPostgresRuntimeQueue(pgDrizzle.mock());
		const list = queue.outbox.listPending.bind(queue.outbox);
		spyOn(queue.outbox, "listPending").mockImplementation((options, tx) => {
			const query = list(options, tx);
			spyOn(query, "execute").mockImplementation(() => store.listPending(options));
			return query;
		});
		spyOn(queue.outbox, "transferNext").mockImplementation(async (recipient, kind) =>
			store.transferNext(recipient, kind),
		);
		service = createPgPublicationService(queue, clock);
	}
	service.setWake(undefined);
	return {
		service,
		store,
		delays,
		pendingTicks: () => ticks.filter((tick) => !tick.cancelled).length,
		async tick() {
			let tick = ticks.shift();
			while (tick?.cancelled) tick = ticks.shift();
			if (!tick) throw new Error("No publication tick scheduled");
			delays.push(tick.delay);
			tick.callback();
			await drainCommunicationWork();
		},
	};
}

function seedPublicationPages(
	store: ReturnType<typeof createRuntimePublicationService>["store"],
	blocked: number,
) {
	db.insert(narrators).values({ id: "ready-recipient", createdAt: time, updatedAt: time }).run();
	fill("bash");
	db.transaction((tx) => {
		for (let index = 0; index <= blocked; index++) {
			const run = {
				producerKind: "bash" as const,
				taskId: `page-task-${index}`,
				logicalRunId: `page-run-${index}`,
				recipientId: index < blocked ? "parent" : "ready-recipient",
			};
			store.reserveRunSlots(run, {}, tx);
			store.commitIntent(
				{ ...run, eventKind: "completed", summary: "ready", resultRef: "result" },
				tx,
			);
			tx.update(runtimePublicationOutbox)
				.set({ id: `page-${String(index).padStart(5, "0")}` })
				.where(eq(runtimePublicationOutbox.logicalRunId, run.logicalRunId))
				.run();
		}
	});
}

for (const backend of ["sqlite", "postgres"] as const) {
	test(`${backend} publisher reaches recipient 601 beyond full pages and stops without spinning`, async () => {
		const worker = scheduledPublication(backend);
		const read = spyOn(worker.store, "listPending");
		try {
			seedPublicationPages(worker.store, 600);
			worker.service.schedule();
			for (let page = 0; page < 7; page++) await worker.tick();
			expect(worker.delays).toEqual(Array(7).fill(0));
			expect(read).toHaveBeenCalledTimes(7);
			expect(worker.pendingTicks()).toBe(0);
			expect(
				db
					.select()
					.from(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.narratorId, "ready-recipient"))
					.all(),
			).toHaveLength(1);
			expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(600);
		} finally {
			worker.service.stop();
			read.mockRestore();
		}
	});

	test(`${backend} publisher resets the storage-error budget after successful pages`, async () => {
		const worker = scheduledPublication(backend);
		seedPublicationPages(worker.store, 600);
		const read = spyOn(worker.store, "listPending").mockRejectedValueOnce(
			new Error("storage unavailable"),
		);
		try {
			worker.service.schedule();
			await worker.tick();
			await worker.tick();
			// A different page fails after progress; its retry starts at the first delay.
			read.mockRejectedValueOnce(new Error("storage unavailable again"));
			await worker.tick();
			for (let page = 0; page < 6; page++) await worker.tick();
			expect(worker.delays).toEqual([0, 100, 0, 100, 0, 0, 0, 0, 0]);
			expect(worker.pendingTicks()).toBe(0);
			expect(
				db
					.select()
					.from(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.narratorId, "ready-recipient"))
					.all(),
			).toHaveLength(1);
		} finally {
			worker.service.stop();
			read.mockRestore();
		}
	});

	test(`${backend} publisher bounds persistent storage errors`, async () => {
		const worker = scheduledPublication(backend);
		const read = spyOn(worker.store, "listPending").mockRejectedValue(
			new Error("storage unavailable"),
		);
		try {
			worker.service.schedule();
			for (let attempt = 0; attempt <= L.claimMaxAttempts; attempt++) await worker.tick();
			expect(read).toHaveBeenCalledTimes(L.claimMaxAttempts + 1);
			expect(worker.pendingTicks()).toBe(0);
			expect(worker.delays).toEqual([0, 100, 200, 400, 800, 1000]);
		} finally {
			worker.service.stop();
			read.mockRestore();
		}
	});
}

describe("atomic background agent registration", () => {
	const create = () =>
		tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "atomic-tool" } },
		});
	const actor = () => db.select().from(narrators).where(eq(narrators.id, "child")).get();

	test.each([
		["task", "BEFORE INSERT ON background_tasks"],
		[
			"mirror",
			"BEFORE UPDATE OF background_status ON narrators WHEN NEW.background_status = 'running'",
		],
		["outbox", "BEFORE INSERT ON runtime_publication_outbox"],
	])("%s write failure rolls back the complete registration", async (_point, trigger) => {
		const before = actor();
		const refresh = spyOn(backgroundOccupancyStore, "refreshNarrator");
		sqlite.run(
			`CREATE TRIGGER atomic_start_failure ${trigger} BEGIN SELECT RAISE(ABORT, 'injected registration failure'); END`,
		);
		try {
			await expect(create()).rejects.toThrow("injected registration failure");
			expect(actor()).toEqual(before);
			expect(db.select().from(backgroundTasks).all()).toHaveLength(0);
			expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(0);
			expect(refresh).not.toHaveBeenCalled();
		} finally {
			sqlite.run("DROP TRIGGER atomic_start_failure");
			refresh.mockRestore();
		}
	});

	test("a second SQLite connection holding a write lock leaves no running projection", async () => {
		const before = actor();
		const blocker = new Database(sqlite.filename);
		blocker.run("BEGIN IMMEDIATE");
		try {
			await expect(create()).rejects.toThrow("locked");
			expect(actor()).toEqual(before);
			expect(db.select().from(backgroundTasks).all()).toHaveLength(0);
			expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(0);
		} finally {
			blocker.run("ROLLBACK");
			blocker.close();
		}
	});

	test("registration merges the latest traits under the existing traits lock", async () => {
		db.update(narrators)
			.set({ traits: ["original"], backgroundResult: "old result", backgroundCompletedAt: time })
			.where(eq(narrators.id, "child"))
			.run();
		const gate = Promise.withResolvers<void>();
		const concurrent = narratorTraitsLock.acquire("child", async () => {
			await gate.promise;
			db.update(narrators)
				.set({ traits: ["original", "concurrent"] })
				.where(eq(narrators.id, "child"))
				.run();
		});
		const started = create();
		gate.resolve();
		await concurrent;
		const task = await started;
		expect(actor()).toMatchObject({
			logicalRunId: task.logicalRunId,
			isBackground: true,
			backgroundStatus: "running",
			backgroundResult: null,
			backgroundCompletedAt: null,
			traits: ["original", "concurrent", "background"],
		});
		expect(db.select().from(backgroundTasks).get()?.logicalRunId).toBe(task.logicalRunId);
		expect(db.select().from(runtimePublicationOutbox).get()?.logicalRunId).toBe(task.logicalRunId!);
	});

	test("a task registration requires its destination before writing any mirror", () => {
		const before = actor();
		expect(() =>
			publisher.startRun({
				narratorId: "child",
				binding: {},
				taskRow: {
					id: "child",
					parentNarratorId: "parent",
					type: "agent",
					status: "running",
					startedAt: time,
					createdAt: time,
					updatedAt: time,
				},
			}),
		).toThrow("requires a delivery destination");
		expect(actor()).toEqual(before);
		expect(db.select().from(backgroundTasks).all()).toHaveLength(0);
		expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(0);
	});

	test("a foreground registration keeps its narrator background fields", () => {
		const before = actor();
		publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "foreground-tool" } },
		});
		expect(actor()).toMatchObject({
			isBackground: before?.isBackground,
			backgroundStatus: before?.backgroundStatus,
			traits: before?.traits,
		});
		expect(db.select().from(backgroundTasks).all()).toHaveLength(0);
	});
});

describe("real task producers use publication outbox", () => {
	test("task registration adopts the actor run and preserves its boundary; ordinary starts still replace it", async () => {
		const first = publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		// Registration must not move the first run's boundary past already-produced output.
		db.insert(narratorMessages)
			.values({
				id: "during-run",
				narratorId: "child",
				role: "assistant",
				contentJson: [],
				createdAt: time,
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: "during-run-ref", narratorId: "child", messageId: "during-run", seq: 0 })
			.run();
		const task = await tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		});
		expect(task.logicalRunId).toBe(first.logicalRunId);
		expect(db.select().from(narrators).where(eq(narrators.id, "child")).get()?.logicalRunId).toBe(
			first.logicalRunId,
		);
		expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(1);
		expect(db.select().from(runtimePublicationOutbox).all()[0].resultRef).toBe("source_after:-1");
		const taskRow = {
			id: "projection",
			parentNarratorId: "parent",
			type: "agent" as const,
			status: "running" as const,
			startedAt: time,
			createdAt: time,
			updatedAt: time,
		};
		expect(
			() =>
				publisher.startRun({
					narratorId: "child",
					taskRow,
					resumeRunId: "explicit-stale-run",
					binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
				}).publication!,
		).toThrow("Stale logical run recovery");
		const second = publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		expect(second.logicalRunId).not.toBe(first.logicalRunId);
		expect(db.select().from(narrators).where(eq(narrators.id, "child")).get()?.logicalRunId).toBe(
			second.logicalRunId,
		);
		expect((await tasks.getById("child"))?.logicalRunId).toBe(second.logicalRunId);
	});
	test("a new destination cannot adopt an unsettled registered run", async () => {
		const run = publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "first-tool" } },
		}).publication!;
		await expect(
			tasks.createAgentTask({
				id: "child",
				subagentNarratorId: "child",
				subagentType: "general",
				binding: { deliverTo: { narratorId: "parent", toolUseId: "second-tool" } },
			}),
		).rejects.toThrow("Stale task publication destination");
		expect(db.select().from(narrators).where(eq(narrators.id, "child")).get()?.logicalRunId).toBe(
			run.logicalRunId,
		);
		expect(db.select().from(backgroundTasks).all()).toHaveLength(0);
	});
	test("new task admission does not adopt the actor's old terminal or consumed run", async () => {
		const old = publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		db.transaction((tx) =>
			publisher.commit(
				{
					...old,
					eventKind: "completed",
					resultRef: publisher.persistResult(old, "OLD RESULT", tx),
					summary: "old",
				},
				tx,
			),
		);
		publisher.consumeAwaitedTerminal(old);
		const task = await tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		});
		if (!task.logicalRunId) throw new Error("New task needs a logical run");
		expect(task.logicalRunId).not.toBe(old.logicalRunId);
		expect(db.select().from(narrators).where(eq(narrators.id, "child")).get()?.logicalRunId).toBe(
			task.logicalRunId,
		);
		expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(1);
		expect(db.select().from(runtimePublicationOutbox).all()[0].logicalRunId).toBe(
			task.logicalRunId,
		);
		expect(await publisher.readAgentTerminalResult(old)).toEqual({ output: "OLD RESULT" });
	});

	test("101st Bash completion is terminal while full mailbox retains its intent and immutable source", async () => {
		fill("bash");
		await startBash("last");
		expect(await tasks.markCompleted("last", "complete result")).toBe(true);
		expect((await tasks.getById("last"))?.status).toBe("completed");
		await publisher.flushRecipient("parent");
		expect(pending("bash")).toHaveLength(100);
		const [intent] = db.select().from(runtimePublicationOutbox).all();
		expect(intent.state).toBe("pending");
		expect(intent.resultRef).toBe(
			`background_task:last:${(await tasks.getById("last"))?.logicalRunId}`,
		);
		expect((await tasks.getById("last"))?.output).toBe("complete result");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
		expect(intent.summary).not.toContain("complete result");
	});

	test("late completion cannot steal the only released slot from earlier intent", async () => {
		fill("bash");
		await startBash("early");
		await tasks.markCompleted("early", "earlier");
		await publisher.flushRecipient("parent");
		mailbox.cancel(pending("bash")[0].deliveryId ?? "", "free one slot");
		await startBash("late");
		await tasks.markCompleted("late", "later");
		await publisher.flushRecipient("parent");
		const fresh = pending("bash").filter((row) => row.metadataJson);
		expect(fresh).toHaveLength(1);
		expect(JSON.parse(fresh[0].metadataJson ?? "{}").taskId).toBe("early");
		expect(
			db
				.select()
				.from(runtimePublicationOutbox)
				.all()
				.map((row) => row.taskId),
		).toEqual(["late"]);
	});

	test("result plus publication rollback as one transaction and retry never reruns source task", async () => {
		await startBash("atomic");
		sqlite.exec(
			"CREATE TRIGGER publication_fault BEFORE UPDATE ON runtime_publication_outbox WHEN NEW.state = 'pending' BEGIN SELECT RAISE(ABORT, 'publication fault'); END;",
		);
		try {
			await expect(tasks.markCompleted("atomic", "output")).rejects.toThrow("publication fault");
		} finally {
			sqlite.exec("DROP TRIGGER publication_fault");
		}
		expect((await tasks.getById("atomic"))?.status).toBe("running");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
		expect(await tasks.markCompleted("atomic", "output")).toBe(true);
		expect(await tasks.markCompleted("atomic", "MUST NOT REPLACE")).toBe(false);
		await publisher.flushRecipient("parent");
		await publisher.flushRecipient("parent");
		expect(pending("bash")).toHaveLength(1);
		expect((await tasks.getById("atomic"))?.output).toBe("output");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
	});

	test.each([
		"failed",
		"timeout",
		"cancelled",
	] as const)("actual %s producer retains distinct event identity", async (status) => {
		await startBash(status);
		if (status === "failed") await tasks.markFailed(status, "failure");
		if (status === "timeout") await tasks.markTimedOut(status, "deadline");
		if (status === "cancelled") await tasks.markCancelled(status);
		await publisher.flushRecipient("parent");
		expect(JSON.parse(pending("bash")[0].metadataJson ?? "{}").eventKind).toBe(
			status === "timeout" ? "timed_out" : status,
		);
		expect(await tasks.markCompleted(status, "late success")).toBe(false);
	});

	test("new Agent logical runs preserve old source and planned recovery reuses its reservation", async () => {
		const first = publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		await tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		});
		await tasks.markCompleted("child", "first result");
		const oldIntent = db.select().from(runtimePublicationOutbox).all()[0];
		const second = publisher.startRun({
			narratorId: "child",
			started: true,
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		expect(second.logicalRunId).not.toBe(first.logicalRunId);
		await tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		});
		db.transaction((tx) =>
			publisher.commit(
				{
					...second,
					eventKind: "started",
					resultRef: `narrator:child:${second.logicalRunId}`,
					summary: "restarted",
				},
				tx,
			),
		);
		const restored = publisher.startRun({
			narratorId: "child",
			resumeRunId: second.logicalRunId,
			started: true,
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		expect(restored).toEqual(second);
		await tasks.markCompleted("child", "second result");
		await publisher.flushRecipient("parent");
		expect(pending("agent").map((row) => JSON.parse(row.metadataJson ?? "{}").eventKind)).toEqual([
			"completed",
			"started",
			"completed",
		]);
		expect(
			db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.id, oldIntent.resultRef?.slice(17) ?? ""))
				.get()?.contentText,
		).toBe("first result");
	});

	test("collapsed process scheduling recovers committed intents using a fresh worker without new tasks", async () => {
		await startBash("recovered");
		await tasks.markCompleted("recovered", "durable");
		const restartedWorker = createRuntimePublicationService(db);
		expect(await restartedWorker.flushPage()).toBe(true);
		expect(await restartedWorker.flushPage()).toBe(false);
		expect(pending("bash")).toHaveLength(1);
		expect(db.select().from(backgroundTasks).all()).toHaveLength(1);
		restartedWorker.stop();
	});

	test("Bash points to its normalized output and does not duplicate raw stdout", async () => {
		await startBash("large");
		await tasks.markCompleted("large", "x".repeat(2 * 1024 * 1024));
		const task = await tasks.getById("large");
		expect(Buffer.byteLength(task?.output ?? "")).toBeLessThan(5120);
		expect(task?.output).toContain("toolcall_");
		expect(task?.outputTruncated).toBe(true);
		expect(task?.output).toContain("No observation is needed");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
	});

	test("Agent retains full source and stores only a bounded immutable display receipt", async () => {
		publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		await tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		});
		const text = "result".repeat(150000);
		db.insert(narratorMessages)
			.values({
				id: "assistant-result",
				narratorId: "child",
				role: "assistant",
				contentJson: [{ type: "text", text }],
				contentText: text,
				createdAt: time,
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: "assistant-ref", narratorId: "child", messageId: "assistant-result", seq: 1 })
			.run();
		await tasks.markCompleted("child", text);
		expect(db.select().from(narratorMessages).all()).toHaveLength(2);
		const pointer = db.select().from(runtimePublicationOutbox).all()[0].resultRef ?? "";
		expect(pointer).toStartWith("message-original:publication-result:");
		const receipt = db
			.select()
			.from(narratorMessages)
			.where(eq(narratorMessages.id, pointer.slice(17)))
			.get();
		expect(receipt?.contentText?.length).toBe(12001);
		expect(
			readTestMessageContent<{ publicationResult: unknown }>(sqlite, receipt?.id ?? "")[0]
				.publicationResult,
		).toMatchObject({ sourceResultRef: "message:assistant-result", truncated: true });
	});

	test("Agent with no result message has a UTF8 bounded explicit fallback", async () => {
		publisher.startRun({
			narratorId: "child",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		}).publication!;
		await tasks.createAgentTask({
			id: "child",
			subagentNarratorId: "child",
			subagentType: "general",
			binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
		});
		const text = "故障".repeat(50000);
		await tasks.markFailed("child", text);
		const fallback = db.select().from(narratorMessages).all()[0];
		expect(Buffer.byteLength(fallback.contentText ?? "")).toBeLessThanOrEqual(64 * 1024);
		expect(fallback.contentText).not.toContain("�");
		expect(
			readTestMessageContent<{ publicationResult: unknown }>(sqlite, fallback.id)[0]
				.publicationResult,
		).toMatchObject({ truncated: true, originalBytes: Buffer.byteLength(text) });
	});

	test("Bash result retention does not reap an outbox or unadopted mailbox source", async () => {
		await startBash("retained");
		await tasks.markCompleted("retained", "result");
		db.update(backgroundTasks)
			.set({ completedAt: time })
			.where(eq(backgroundTasks.id, "retained"))
			.run();
		expect(await tasks.cleanupCompleted(0)).toBe(0);
		await publisher.flushRecipient("parent");
		expect(await tasks.cleanupCompleted(0)).toBe(0);
		db.update(narratorBufferedMessages)
			.set({ state: "materialized", adoptedAt: new Date().toISOString() })
			.run();
		expect(await tasks.cleanupCompleted(0)).toBe(1);
	});

	for (const changed of ["status", "publication"] as const)
		test(`retention rechecks a concurrent ${changed} change after its Worker observation`, async () => {
			await startBash("retained");
			await tasks.markCompleted("retained", "result");
			await publisher.flushRecipient("parent");
			db.update(backgroundTasks)
				.set({ completedAt: time })
				.where(eq(backgroundTasks.id, "retained"))
				.run();
			db.update(narratorBufferedMessages).set({ state: "materialized", adoptedAt: time }).run();
			const original = workerRead.readQuery;
			let injected = false;
			const probe = spyOn(workerRead, "readQuery").mockImplementation((async (query, options) => {
				const rows = await original(query as Parameters<typeof original>[0], options);
				if (!injected && query.toSQL().sql.includes('from "background_tasks"')) {
					expect(rows[0]).toHaveProperty("id", "retained");
					injected = true;
					if (changed === "status")
						db.update(backgroundTasks)
							.set({ status: "running" })
							.where(eq(backgroundTasks.id, "retained"))
							.run();
					else db.update(narratorBufferedMessages).set({ adoptedAt: null }).run();
				}
				return rows;
			}) as typeof workerRead.readQuery);
			try {
				const result = await tasks.cleanupCompleted(0).catch((error) => error);
				expect(injected).toBe(true);
				if (changed === "status")
					expect(result).toMatchObject({ code: "RUNTIME_READ_CONFLICT", statusCode: 409 });
				else expect(result).toBe(0);
				expect(
					db.select().from(backgroundTasks).where(eq(backgroundTasks.id, "retained")).get()?.status,
				).toBe(changed === "status" ? "running" : "completed");
			} finally {
				probe.mockRestore();
			}
		});

	test("quota rejection happens before creating a new task or consuming arrival sequence", async () => {
		// Build the quota fixture through the real reservation primitive in one transaction.
		// Repeating unrelated list broadcasts 1,000 times made setup consume the test deadline.
		const startedAt = new Date().toISOString();
		db.transaction((tx) => {
			for (let i = 0; i < L.publicationRecipientSlots - 1; i++) {
				const id = `reserved-${i}`;
				const run = publisher.newBashRun(id, "parent");
				publisher.reserve(run, tx);
				tx.insert(backgroundTasks)
					.values({
						id,
						parentNarratorId: "parent",
						logicalRunId: run.logicalRunId,
						type: "bash",
						status: "running",
						command: "true",
						startedAt,
						createdAt: startedAt,
						updatedAt: startedAt,
					})
					.run();
			}
		});
		await startBash("reserved-last");
		expect(db.select({ id: backgroundTasks.id }).from(backgroundTasks).all()).toHaveLength(
			L.publicationRecipientSlots,
		);
		expect(
			db.select({ id: runtimePublicationOutbox.id }).from(runtimePublicationOutbox).all(),
		).toHaveLength(L.publicationRecipientSlots);
		expect(
			db
				.select({ inboxSequence: narrators.inboxSequence })
				.from(narrators)
				.where(eq(narrators.id, "parent"))
				.get()?.inboxSequence,
		).toBe(0);
		await expect(startBash("rejected")).rejects.toThrow("publication capacity");
		expect(await tasks.getById("rejected")).toBeNull();
		expect(db.select({ id: backgroundTasks.id }).from(backgroundTasks).all()).toHaveLength(
			L.publicationRecipientSlots,
		);
		expect(
			db.select({ id: runtimePublicationOutbox.id }).from(runtimePublicationOutbox).all(),
		).toHaveLength(L.publicationRecipientSlots);
		expect(
			db
				.select({ inboxSequence: narrators.inboxSequence })
				.from(narrators)
				.where(eq(narrators.id, "parent"))
				.get()?.inboxSequence,
		).toBe(0);
	});
});
