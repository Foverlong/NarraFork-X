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
	const { value, restorer } = await maskValueWithWorker(getSharedRedactionEngine(), input, config, {
		signal: options?.signal,
	});
	options?.signal?.throwIfAborted();
	const textRestorer = options?.responseFormat
		? new StreamingJsonRestorer(restorer)
		: new StreamingTextRestorer(restorer);
	const reasoningRestorer = new StreamingTextRestorer(restorer);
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
	const result = await run(value, wrapped);
	options?.signal?.throwIfAborted();
	const trailingText = textRestorer.flush();
	const trailingReasoning = reasoningRestorer.flush();
	if (trailingText) await options?.onTextDelta?.(trailingText);
	if (trailingReasoning) await options?.onReasoningDelta?.(trailingReasoning);
	let text: string;
	if (options?.responseFormat && !result.responseFormatDegraded) {
		const json = new StreamingJsonRestorer(restorer);
		text = json.push(result.text) + json.flush();
	} else text = restorer.restoreText(result.text).text;
	return {
		...result,
		text,
		...(result.structured === undefined
			? {}
			: { structured: restorer.restoreValue(result.structured) }),
		...(result.reasoningSummary === undefined
			? {}
			: { reasoningSummary: restorer.restoreText(result.reasoningSummary).text }),
	};
}
