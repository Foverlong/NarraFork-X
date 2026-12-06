import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as compiled from "../../lib/compiled-worker";
import {
	closeDataImportWorkers,
	resetDataImportWorkersForTests,
	runDataImport,
} from "../data-import-client";
import type { DataImportRequest, ImportResult } from "../data-import-protocol";

beforeEach(resetDataImportWorkersForTests);
afterEach(closeDataImportWorkers);
const result: ImportResult = {
	requestsInserted: 1,
	sessionsInserted: 0,
	sessionsOverwritten: 0,
	sessionsSkipped: 0,
	sessionsRejected: 0,
	providersAdded: 0,
	providersRenamed: 0,
	keysImported: 0,
	keysFailed: 0,
	communication: {
		nodesInserted: 0,
		nodesPreserved: 0,
		parentsDetachedMissingEndpoints: 0,
		parentsDetachedUnauthorized: 0,
		peersRestored: 0,
		peersSkipped: 0,
		peersMissingEndpoints: 0,
		peersUnauthorized: 0,
		peersInvalid: 0,
		peersAlreadyPresent: 0,
	},
};
const request = (): DataImportRequest => ({
	databasePath: "fixture-only.db",
	snapshotPath: "fixture-only-snapshot.db",
	options: {},
	prefixEntries: [],
	deadlineAt: Date.now() + 1000,
});

test("cancellation after a commit dispatch remains unknown even when the pool wins the abort race", async () => {
	const controller = new AbortController();
	let closed = false;
	let prepared = 0;
	const worker = Object.assign(new EventEmitter(), {
		unref() {},
		postMessage(message: { action: string; requestId: string }) {
			if (message.action === "prepare")
				queueMicrotask(() =>
					worker.emit("message", { requestId: message.requestId, phase: "prepared", result }),
				);
			else if (message.action === "commit") controller.abort(new Error("cancel at commit"));
		},
	});
	const connect = spyOn(compiled, "connectCompiledWorker").mockImplementation(
		async () =>
			({
				worker,
				handle: {
					get closed() {
						return closed;
					},
					async close() {
						closed = true;
					},
				},
			}) as unknown as Awaited<ReturnType<typeof compiled.connectCompiledWorker>>,
	);
	try {
		await expect(
			runDataImport(
				request(),
				{
					onDispatched() {},
					beforeCommit() {
						prepared++;
					},
				},
				controller.signal,
			),
		).rejects.toMatchObject({ code: "IMPORT_OUTCOME_UNKNOWN", outcomeUnknown: true });
		expect(prepared).toBe(1);
		expect(closed).toBe(true);
	} finally {
		connect.mockRestore();
	}
});

test("creation failure never runs settings callbacks or dispatches a main-thread merge", async () => {
	const connect = spyOn(compiled, "connectCompiledWorker").mockRejectedValue(
		new Error("worker unavailable"),
	);
	let called = 0;
	try {
		await expect(
			runDataImport(request(), {
				onDispatched() {
					called++;
				},
				beforeCommit() {
					called++;
				},
			}),
		).rejects.toThrow(/unavailable/);
		expect(called).toBe(0);
	} finally {
		connect.mockRestore();
	}
});

test("an unresponsive worker is closed on its deadline without dispatching commit", async () => {
	let closed = false;
	let commands = 0;
	const worker = Object.assign(new EventEmitter(), {
		unref() {},
		postMessage() {
			commands++;
		},
	});
	const connect = spyOn(compiled, "connectCompiledWorker").mockImplementation(
		async () =>
			({
				worker,
				handle: {
					get closed() {
						return closed;
					},
					async close() {
						closed = true;
					},
				},
			}) as unknown as Awaited<ReturnType<typeof compiled.connectCompiledWorker>>,
	);
	try {
		await expect(
			runDataImport(
				{ ...request(), deadlineAt: Date.now() + 25 },
				{
					onDispatched() {},
					beforeCommit() {
						throw new Error("must not run");
					},
				},
			),
		).rejects.toThrow();
		expect(closed).toBe(true);
		expect(commands).toBe(1);
	} finally {
		connect.mockRestore();
	}
});
