import type { RedactionSettings } from "@shared/redaction";
import type { GenerateMetaResult, GenerateOptions } from "../agent/provider";
import { getSharedRedactionEngine } from "./redact";
import { StreamingJsonRestorer, StreamingTextRestorer } from "./stream-restorer";

export interface GenerationInput {
	text: string;
	systemInstruction?: string;
}

/** Shared by lightweight helpers and summaries; preparation failure never calls the provider. */
export async function runRedactedGeneration<T extends GenerateMetaResult>(
	input: GenerationInput,
	config: RedactionSettings | undefined,
	options: GenerateOptions | undefined,
	run: (input: GenerationInput, options: GenerateOptions | undefined) => Promise<T>,
): Promise<T> {
	if (!config?.enabled) return run(input, options);
	const { maskValueWithWorker } = await import("./worker-client");
	const engine = getSharedRedactionEngine();
	const masked = await maskValueWithWorker(engine, input, config, { signal: options?.signal });
	options?.signal?.throwIfAborted();
	const textRestorer = options?.responseFormat
		? new StreamingJsonRestorer(engine)
		: new StreamingTextRestorer(engine);
	const reasoningRestorer = new StreamingTextRestorer(engine);
	const wrapped: GenerateOptions = {
		...options,
		...(options?.onTextDelta
			? {
					onTextDelta: async (delta: string) => {
						const text = textRestorer.push(delta);
						if (text) await options.onTextDelta?.(text);
					},
				}
			: {}),
		...(options?.onReasoningDelta
			? {
					onReasoningDelta: async (delta: string) => {
						const text = reasoningRestorer.push(delta);
						if (text) await options.onReasoningDelta?.(text);
					},
				}
			: {}),
	};
	const result = await run(masked.value, wrapped);
	options?.signal?.throwIfAborted();
	const trailingText = textRestorer.flush();
	const trailingReasoning = reasoningRestorer.flush();
	if (trailingText) await options?.onTextDelta?.(trailingText);
	if (trailingReasoning) await options?.onReasoningDelta?.(trailingReasoning);
	let text: string;
	if (options?.responseFormat && !result.responseFormatDegraded) {
		const json = new StreamingJsonRestorer(engine);
		text = json.push(result.text) + json.flush();
	} else text = engine.restoreText(result.text).text;
	return {
		...result,
		text,
		...(result.structured === undefined
			? {}
			: { structured: engine.restoreValue(result.structured) }),
		...(result.reasoningSummary === undefined
			? {}
			: { reasoningSummary: engine.restoreText(result.reasoningSummary).text }),
	};
}
