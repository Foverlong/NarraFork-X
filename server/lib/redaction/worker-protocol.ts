import type { RedactionHit, RedactionSettings } from "@shared/redaction";
import type { RedactionMapping, RedactionSnapshot } from "./redact";

export const REDACTION_WORKER_BUDGET = {
	inputBytes: 16 * 1024 * 1024,
	outputBytes: 32 * 1024 * 1024,
	nodes: 200_000,
	depth: 128,
	timeoutMs: 10_000,
} as const;

export type RedactionWork =
	| { operation: "validate"; config: RedactionSettings }
	| {
			operation: "mask";
			config: RedactionSettings;
			value: unknown;
			snapshot: RedactionSnapshot;
			protocol: boolean;
	  };
export interface RedactionWorkResult {
	value: unknown;
	hits: RedactionHit[];
	mappings: RedactionMapping[];
}
export type RedactionWorkerResponse =
	| { requestId: string; result: RedactionWorkResult }
	| { requestId: string; error: string; code: string };

export class RedactionWorkerError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "RedactionWorkerError";
	}
}

export function mappingBudgetExceeded(): RedactionWorkerError {
	return new RedactionWorkerError(
		"REDACTION_BUDGET_EXCEEDED",
		"Redaction restoration map exceeds its budget",
	);
}

/** Count without stringify/clone; reject over-budget and non-data payloads before IPC. */
export function redactionPayloadBytes(value: unknown, maximum: number): number {
	let bytes = 0;
	let nodes = 0;
	const ancestors = new Set<object>();
	const add = (amount: number) => {
		bytes += amount;
		if (bytes > maximum)
			throw new RedactionWorkerError(
				"REDACTION_BUDGET_EXCEEDED",
				"Redaction payload exceeds its byte budget",
			);
	};
	const visit = (item: unknown, depth: number): void => {
		if (++nodes > REDACTION_WORKER_BUDGET.nodes || depth > REDACTION_WORKER_BUDGET.depth) {
			throw new RedactionWorkerError(
				"REDACTION_BUDGET_EXCEEDED",
				"Redaction payload exceeds its structure budget",
			);
		}
		if (typeof item === "string") {
			add(item.length * 2 + 16);
			return;
		}
		if (item == null || ["boolean", "number", "undefined"].includes(typeof item)) {
			add(8);
			return;
		}
		if (typeof item !== "object")
			throw new RedactionWorkerError(
				"REDACTION_INVALID_INPUT",
				"Redaction requires a data payload",
			);
		if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) {
			add(item.byteLength);
			return;
		}
		if (ancestors.has(item))
			throw new RedactionWorkerError("REDACTION_INVALID_INPUT", "Redaction payload is cyclic");
		ancestors.add(item);
		add(32);
		for (const key in item) {
			if (!Object.hasOwn(item, key)) continue;
			add(key.length * 2 + 16);
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			if (!descriptor || !("value" in descriptor))
				throw new RedactionWorkerError(
					"REDACTION_INVALID_INPUT",
					"Redaction payload must not have accessors",
				);
			visit(descriptor.value, depth + 1);
		}
		ancestors.delete(item);
	};
	visit(value, 0);
	return bytes;
}
