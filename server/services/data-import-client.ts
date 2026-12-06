import { compiledWorkerSpecifiers, connectCompiledWorker } from "../lib/compiled-worker";
import { hotSafe } from "../lib/hot-safe";
import { type PoolWorker, WorkerPool, type WorkerTaskContext } from "../lib/worker-runtime/pool";
import type { ImportResult } from "./data-import-protocol";
import {
	DataImportError,
	type DataImportRequest,
	type DataImportResponse,
} from "./data-import-protocol";

interface ImportTask {
	request: DataImportRequest;
	beforeCommit: () => void;
	onDispatched: () => void;
	state: { commitSent: boolean; rollbackConfirmed: boolean; result?: ImportResult };
}
function createPool() {
	return new WorkerPool<ImportTask, ImportResult>({
		concurrency: 1,
		maxQueued: 0,
		maxQueuedBytes: 0,
		reuse: false,
		create: connect,
	});
}
const owner = hotSafe("narrafork.dataImport.workers.v1", () => ({
	pool: createPool(),
	closed: false,
}));
export async function closeDataImportWorkers(): Promise<void> {
	owner.closed = true;
	await owner.pool.close();
}
export async function resetDataImportWorkersForTests(): Promise<void> {
	await closeDataImportWorkers();
	owner.pool = createPool();
	owner.closed = false;
}

async function connect(context: WorkerTaskContext): Promise<PoolWorker<ImportTask, ImportResult>> {
	const { worker, handle } = await connectCompiledWorker(
		compiledWorkerSpecifiers(
			"services/data-import-worker.ts",
			"./data-import-worker.ts",
			import.meta.url,
		),
		{ signal: context.signal, deadlineAt: Math.min(context.deadlineAt, Date.now() + 5000) },
	);
	worker.unref();
	return {
		get closed() {
			return handle.closed;
		},
		close: () => handle.close(),
		run: (task, { requestId, signal, deadlineAt }) =>
			new Promise((resolve, reject) => {
				let settled = false;
				let commitSent = false;
				const finish = (result?: ImportResult, error?: unknown) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					worker.off("message", receive);
					worker.off("error", failed);
					worker.off("messageerror", failed);
					worker.off("exit", failed);
					signal.removeEventListener("abort", aborted);
					if (result) resolve(result);
					else void handle.close().then(() => reject(error), reject);
				};
				const unknownResult = (reason: string) =>
					new DataImportError(
						reason,
						commitSent ? "IMPORT_OUTCOME_UNKNOWN" : "IMPORT_INTERRUPTED",
						503,
						commitSent,
					);
				const failed = () =>
					finish(
						undefined,
						unknownResult(
							"Import worker stopped; inspect the result before creating a new preview",
						),
					);
				const aborted = () =>
					finish(undefined, unknownResult("Import cancelled; no automatic retry will run"));
				const receive = (message: DataImportResponse) => {
					if (settled || "ready" in message || message.requestId !== requestId) return;
					if (message.phase === "failed") {
						task.state.rollbackConfirmed = !message.outcomeUnknown;
						return finish(
							undefined,
							new DataImportError(
								message.error,
								message.code,
								message.statusCode,
								message.outcomeUnknown === true,
							),
						);
					}
					if (message.phase === "prepared") {
						if (commitSent) return;
						try {
							signal.throwIfAborted();
							task.beforeCommit();
							signal.throwIfAborted();
							commitSent = true;
							task.state.commitSent = true;
							worker.postMessage({ action: "commit", requestId });
						} catch (error) {
							finish(undefined, error);
						}
					} else if (message.phase === "committed" && commitSent) {
						task.state.result = message.result;
						finish(message.result);
					}
				};
				const timer = setTimeout(
					() => finish(undefined, unknownResult("Import timed out; no automatic retry will run")),
					Math.max(1, deadlineAt - Date.now()),
				);
				worker.on("message", receive);
				worker.once("error", failed);
				worker.once("messageerror", failed);
				worker.once("exit", failed);
				signal.addEventListener("abort", aborted, { once: true });
				if (signal.aborted) return aborted();
				try {
					task.onDispatched();
					worker.postMessage({ action: "prepare", requestId, request: task.request });
				} catch (error) {
					finish(undefined, error);
				}
			}),
	};
}

export function runDataImport(
	request: DataImportRequest,
	callbacks: { beforeCommit(): void; onDispatched(): void },
	signal?: AbortSignal,
): Promise<ImportResult> {
	signal?.throwIfAborted();
	if (owner.closed)
		throw new DataImportError("Import workers are closed", "IMPORT_UNAVAILABLE", 503);
	if (
		Object.keys(request.options.conflictById ?? {}).length > 10_000 ||
		request.prefixEntries.length > 1000
	)
		throw new DataImportError("Import options exceed their budget", "IMPORT_TOO_LARGE", 413);
	const bytes = JSON.stringify(request).length * 2;
	if (bytes > 2 * 1024 * 1024)
		throw new DataImportError("Import options exceed their budget", "IMPORT_TOO_LARGE", 413);
	const state: ImportTask["state"] = { commitSent: false, rollbackConfirmed: false };
	return owner.pool
		.run({ request, ...callbacks, state }, { signal, bytes, deadlineAt: request.deadlineAt })
		.catch((error: unknown) => {
			// The shared pool can win the cancellation race; preserve the commit outcome here too.
			if (state.result) return state.result;
			if (state.commitSent && !state.rollbackConfirmed)
				throw new DataImportError(
					"Import commit outcome is unknown; inspect imported data before retrying",
					"IMPORT_OUTCOME_UNKNOWN",
					503,
					true,
				);
			throw error;
		});
}
