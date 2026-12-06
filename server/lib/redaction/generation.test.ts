import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_REDACTION_SETTINGS } from "@shared/redaction";
import { runRedactedGeneration } from "./generation";
import { resetSharedRedactionEngineForTests } from "./redact";
import { closeRedactionWorkers, resetRedactionWorkersForTests } from "./worker-client";

const config = {
	...structuredClone(DEFAULT_REDACTION_SETTINGS),
	enabled: true,
	words: ["PRIVATE_AUDIT_VALUE"],
};

beforeEach(async () => {
	resetSharedRedactionEngineForTests();
	await resetRedactionWorkersForTests();
});
afterAll(closeRedactionWorkers);

describe("auxiliary generation redaction", () => {
	test("masks both input channels and restores every callback split and final result", async () => {
		let visible = "";
		let reasoning = "";
		const result = await runRedactedGeneration(
			{ text: "user PRIVATE_AUDIT_VALUE", systemInstruction: "system PRIVATE_AUDIT_VALUE" },
			config,
			{
				onTextDelta: (chunk) => {
					visible += chunk;
				},
				onReasoningDelta: (chunk) => {
					reasoning += chunk;
				},
			},
			async (input, options) => {
				expect(input.text).not.toContain("PRIVATE_AUDIT_VALUE");
				expect(input.systemInstruction).not.toContain("PRIVATE_AUDIT_VALUE");
				for (const character of input.text) await options?.onTextDelta?.(character);
				for (const character of input.systemInstruction ?? "")
					await options?.onReasoningDelta?.(character);
				return {
					text: input.text,
					reasoningSummary: input.systemInstruction,
					credentialId: "unchanged-credential",
				};
			},
		);
		expect(result.text).toBe("user PRIVATE_AUDIT_VALUE");
		expect(result.reasoningSummary).toBe("system PRIVATE_AUDIT_VALUE");
		expect(result.credentialId).toBe("unchanged-credential");
		expect(visible).toBe(result.text);
		expect(reasoning).toBe(result.reasoningSummary ?? "");
	});

	test("preserves valid JSON when restoring structured generated values", async () => {
		const original = 'private "quoted" \\path';
		const configured = { ...config, words: [original], wordsWhole: false };
		let deltas = "";
		const result = await runRedactedGeneration(
			{ text: original },
			configured,
			{
				responseFormat: { type: "json_schema", name: "answer", schema: { type: "object" } },
				onTextDelta: (chunk) => {
					deltas += chunk;
				},
			},
			async (input, options) => {
				const structured = { value: input.text };
				const text = JSON.stringify(structured);
				for (const character of text) await options?.onTextDelta?.(character);
				return { text, structured };
			},
		);
		expect(JSON.parse(result.text)).toEqual({ value: original });
		expect(JSON.parse(deltas)).toEqual({ value: original });
		expect(result.structured).toEqual({ value: original });
	});

	test("never calls the provider when masking is unavailable or the call is cancelled", async () => {
		await closeRedactionWorkers();
		let calls = 0;
		const provider = async () => {
			calls++;
			return { text: "unexpected" };
		};
		await expect(
			runRedactedGeneration({ text: "PRIVATE_AUDIT_VALUE" }, config, undefined, provider),
		).rejects.toThrow();
		expect(calls).toBe(0);
		await resetRedactionWorkersForTests();
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		await expect(
			runRedactedGeneration(
				{ text: "PRIVATE_AUDIT_VALUE" },
				config,
				{ signal: controller.signal },
				provider,
			),
		).rejects.toThrow();
		expect(calls).toBe(0);
	});

	test("disabled redaction preserves the existing provider contract without a worker", async () => {
		await closeRedactionWorkers();
		const original = { text: "PRIVATE_AUDIT_VALUE" };
		const result = await runRedactedGeneration(
			original,
			{ ...config, enabled: false },
			undefined,
			async (input, options) => {
				expect(input).toBe(original);
				expect(options).toBeUndefined();
				return { text: input.text };
			},
		);
		expect(result.text).toBe(original.text);
	});
});
