import { REDACTION_LIMITS, type RedactionHit, type RedactionSettings } from "@shared/redaction";
import { compiledWorkerSpecifiers, connectCompiledWorker } from "../compiled-worker";
import { hotSafe } from "../hot-safe";
import { type PoolWorker, WorkerPool, type WorkerTaskContext } from "../worker-runtime/pool";
import { type RedactionEngine, RedactionRestorer } from "./redact";
import {
	mappingBudgetExceeded,
	REDACTION_WORKER_BUDGET,
	type RedactionWork,
	RedactionWorkerError,
	type RedactionWorkResult,
	redactionPayloadBytes,
} from "./worker-protocol";

function createPool() {
	return new WorkerPool<RedactionWork, RedactionWorkResult>({
		concurrency: 1,
		maxQueued: 8,
		maxQueuedBytes: 64 * 1024 * 1024,
		idleTimeoutMs: 10_000,
		create: createRedactionWorker,
	});
}
// v2 exchanges source-aware snapshots and returns current-request mappings only.
const owner = hotSafe("narrafork.redaction.workers.v2", () => ({
	pool: createPool(),
	closed: false,
}));

export async function closeRedactionWorkers(): Promise<void> {
	owner.closed = true;
	await owner.pool.close();
}
export async function resetRedactionWorkersForTests(): Promise<void> {
	await closeRedactionWorkers();
	owner.pool = createPool();
	owner.closed = false;
}

async function createRedactionWorker(
	context: WorkerTaskContext,
): Promise<PoolWorker<RedactionWork, RedactionWorkResult>> {
	const { worker, handle } = await connectCompiledWorker(
		compiledWorkerSpecifiers("lib/redaction/worker-entry.ts", "./worker-entry.ts", import.meta.url),
		{ signal: context.signal, deadlineAt: Math.min(context.deadlineAt, Date.now() + 5_000) },
	);
	worker.unref();
	return {
		get closed() {
			return handle.closed;
		},
		close: () => handle.close(),
		run: (work, { requestId, signal, deadlineAt }) =>
			new Promise((resolve, reject) => {
				let settled = false;
				const finish = (result?: RedactionWorkResult, error?: unknown, stop = false) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					worker.off("message", receive);
					worker.off("error", failed);
					worker.off("messageerror", failed);
					worker.off("exit", failed);
					signal.removeEventListener("abort", aborted);
					if (result) resolve(result);
					else if (stop) void handle.close().then(() => reject(error), reject);
					else reject(error);
				};
				const failed = () =>
					finish(
						undefined,
						new RedactionWorkerError("REDACTION_UNAVAILABLE", "Redaction worker stopped"),
						true,
					);
				const aborted = () => finish(undefined, signal.reason, true);
				const invalid = () =>
					finish(
						undefined,
						new RedactionWorkerError(
							"REDACTION_INVALID_RESPONSE",
							"Invalid redaction worker response",
						),
						true,
					);
				const receive = (message: unknown) => {
					if (!message || typeof message !== "object" || Array.isArray(message)) return invalid();
					if ("ready" in message && message.ready === true && !("requestId" in message)) return;
					if (!("requestId" in message) || typeof message.requestId !== "string") return invalid();
					if (message.requestId !== requestId) return;
					if (
						"error" in message &&
						typeof message.error === "string" &&
						"code" in message &&
						typeof message.code === "string"
					) {
						finish(undefined, new RedactionWorkerError(message.code, message.error));
						return;
					}
					if (!("result" in message) || !message.result || typeof message.result !== "object")
						return invalid();
					const result = message.result;
					if (
						!("value" in result) ||
						!("hits" in result) ||
						!Array.isArray(result.hits) ||
						!("mappings" in result) ||
						!Array.isArray(result.mappings)
					)
						return invalid();
					try {
						redactionPayloadBytes(result, REDACTION_WORKER_BUDGET.outputBytes);
						if (
							!result.mappings.every(
								(entry: unknown) =>
									!!entry &&
									typeof entry === "object" &&
									"value" in entry &&
									typeof entry.value === "string" &&
									"kind" in entry &&
									typeof entry.kind === "string" &&
									(!("source" in entry) ||
										entry.source === undefined ||
										typeof entry.source === "string") &&
									"placeholder" in entry &&
									typeof entry.placeholder === "string",
							)
						)
							return invalid();
						finish(result as RedactionWorkResult);
					} catch (error) {
						finish(undefined, error, true);
					}
				};
				const timer = setTimeout(
					() =>
						finish(
							undefined,
							new RedactionWorkerError("REDACTION_TIMEOUT", "Redaction deadline exceeded"),
							true,
						),
					Math.max(1, deadlineAt - Date.now()),
				);
				worker.on("message", receive);
				worker.once("error", failed);
				worker.once("messageerror", failed);
				worker.once("exit", failed);
				signal.addEventListener("abort", aborted, { once: true });
				if (signal.aborted) return aborted();
				try {
					worker.postMessage({ requestId, work });
				} catch (error) {
					finish(undefined, error, true);
				}
			}),
	};
}

export interface RedactionWorkOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Set only at the host-owned { content, history } request boundary. */
	protocol?: boolean;
}

function submit(work: RedactionWork, options: RedactionWorkOptions): Promise<RedactionWorkResult> {
	options.signal?.throwIfAborted();
	if (owner.closed)
		throw new RedactionWorkerError("REDACTION_UNAVAILABLE", "Redaction workers are closed");
	const timeout = options.timeoutMs ?? REDACTION_WORKER_BUDGET.timeoutMs;
	if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000)
		throw new RangeError("Redaction timeout must be 1-60000 ms");
	const bytes = redactionPayloadBytes(work, REDACTION_WORKER_BUDGET.inputBytes);
	return owner.pool.run(work, { signal: options.signal, bytes, deadlineAt: Date.now() + timeout });
}

/** Pin only this request's values, independent of the shared LRU and the worker payload. */
class RequestRestorer extends RedactionRestorer {
	readonly #originals = new Map<string, string>();

	constructor({ hits, mappings }: RedactionWorkResult) {
		super();
		if (mappings.length > REDACTION_LIMITS.maxKnownValues) throw mappingBudgetExceeded();
		const required = new Set(hits.map((hit) => hit.placeholder));
		let chars = 0;
		for (const mapping of mappings) {
			chars += mapping.value.length;
			if (chars > REDACTION_LIMITS.maxMappingChars) throw mappingBudgetExceeded();
			if (!required.delete(mapping.placeholder))
				throw new RedactionWorkerError(
					"REDACTION_INVALID_RESPONSE",
					"Unexpected redaction mapping",
				);
			this.#originals.set(mapping.placeholder, mapping.value);
		}
		if (required.size)
			throw new RedactionWorkerError("REDACTION_INVALID_RESPONSE", "Missing redaction mapping");
	}

	lookupOriginal(placeholder: string): string | undefined {
		return this.#originals.get(placeholder);
	}
}

export async function maskValueWithWorker<T>(
	engine: RedactionEngine,
	value: T,
	config: RedactionSettings,
	options: RedactionWorkOptions = {},
): Promise<{ value: T; hits: RedactionHit[]; restorer: RedactionRestorer }> {
	options.signal?.throwIfAborted();
	// Check the caller payload before allocating a snapshot or cloning it for IPC.
	redactionPayloadBytes(value, REDACTION_WORKER_BUDGET.inputBytes);
	const result = await submit(
		{
			operation: "mask",
			config,
			value,
			snapshot: engine.exportSnapshot(),
			protocol: options.protocol === true,
		},
		options,
	);
	options.signal?.throwIfAborted();
	const restorer = new RequestRestorer(result);
	engine.importMappings(result.mappings);
	return { value: result.value as T, hits: result.hits, restorer };
}

export async function validateRedactionWithWorker(
	config: RedactionSettings,
	options: RedactionWorkOptions = {},
): Promise<void> {
	await submit({ operation: "validate", config }, options);
	options.signal?.throwIfAborted();
}
