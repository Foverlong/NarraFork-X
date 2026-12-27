import { parentPort } from "node:worker_threads";
import { compileRedactionRuleRegex, normalizeRedactionSettings } from "@shared/redaction";
import { RedactionEngine } from "./redact";
import {
	REDACTION_WORKER_BUDGET,
	type RedactionWork,
	RedactionWorkerError,
	type RedactionWorkerResponse,
	redactionPayloadBytes,
} from "./worker-protocol";

parentPort?.on(
	"message",
	(message: { action: "ping" } | { requestId: string; work: RedactionWork }) => {
		if ("action" in message) {
			parentPort?.postMessage({ ready: true });
			return;
		}
		try {
			redactionPayloadBytes(message.work, REDACTION_WORKER_BUDGET.inputBytes);
			let config: ReturnType<typeof normalizeRedactionSettings>;
			try {
				config = normalizeRedactionSettings(message.work.config);
				for (const rule of config.rules) {
					if (compileRedactionRuleRegex(rule).test(""))
						throw new Error("Redaction rule matches empty strings");
				}
			} catch {
				throw new RedactionWorkerError(
					"REDACTION_INVALID_CONFIG",
					"Invalid redaction rule configuration (syntax or empty match)",
				);
			}
			let result = {
				value: undefined as unknown,
				hits: [] as import("@shared/redaction").RedactionHit[],
				mappings: [] as import("./redact").RedactionMapping[],
			};
			if (message.work.operation === "mask") {
				const { snapshot, value, protocol } = message.work;
				const engine = new RedactionEngine(Buffer.from(snapshot.key));
				engine.importMappings(snapshot.mappings);
				const masked = engine.maskValue(value, config, protocol);
				// Only return mappings used by this request; never replay the whole stale snapshot.
				result = { ...masked, mappings: engine.exportMappings(masked.hits) };
			}
			redactionPayloadBytes(result, REDACTION_WORKER_BUDGET.outputBytes);
			parentPort?.postMessage({
				requestId: message.requestId,
				result,
			} satisfies RedactionWorkerResponse);
		} catch (error) {
			parentPort?.postMessage({
				requestId: message.requestId,
				error:
					error instanceof RedactionWorkerError
						? error.message
						: "Redaction failed without producing output",
				code: error instanceof RedactionWorkerError ? error.code : "REDACTION_FAILED",
			} satisfies RedactionWorkerResponse);
		}
	},
);
