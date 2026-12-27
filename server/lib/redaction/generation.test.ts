import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_REDACTION_SETTINGS, REDACTION_LIMITS } from "@shared/redaction";
import { runRedactedGeneration } from "./generation";
import { getSharedRedactionEngine, resetSharedRedactionEngineForTests } from "./redact";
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

	test("structured deltas, reasoning and final values use a request-only view across LRU eviction", async () => {
		const original = 'private "quoted" \\path';
		const engine = getSharedRedactionEngine();
		const other = engine.makePlaceholder("TERM", "another request");
		let deltas = "";
		let reasoning = "";
		const result = await runRedactedGeneration(
			{ text: original },
			{ ...config, words: [original], wordsWhole: false },
			{
				responseFormat: { type: "json_schema", name: "answer", schema: { type: "object" } },
				onTextDelta: (chunk) => {
					deltas += chunk;
				},
				onReasoningDelta: (chunk) => {
					reasoning += chunk;
				},
			},
			async (input, options) => {
				expect(engine.lookupOriginal(input.text)).toBe(original);
				const structured = { value: input.text, other };
				const text = JSON.stringify(structured);
				const split = text.indexOf(input.text) + 5;
				await options?.onTextDelta?.(text.slice(0, split));
				await options?.onReasoningDelta?.(input.text.slice(0, 5));
				engine.makePlaceholder("TERM", "x".repeat(REDACTION_LIMITS.maxMappingChars));
				expect(engine.lookupOriginal(input.text)).toBeUndefined();
				await options?.onTextDelta?.(text.slice(split));
				await options?.onReasoningDelta?.(input.text.slice(5));
				return { text, structured, reasoningSummary: input.text };
			},
		);
		expect(JSON.parse(deltas)).toEqual({ value: original, other });
		expect(reasoning).toBe(original);
		expect(JSON.parse(result.text)).toEqual({ value: original, other });
		expect(result.structured).toEqual({ value: original, other });
		expect(result.reasoningSummary).toBe(original);
	});

	test("a request with no hits cannot restore placeholders belonging to earlier requests", async () => {
		const foreign = getSharedRedactionEngine().makePlaceholder("TERM", "another request");
		let deltas = "";
		const result = await runRedactedGeneration(
			{ text: "plain input" },
			config,
			{
				onTextDelta: (chunk) => {
					deltas += chunk;
				},
			},
			async (input, options) => {
				expect(input.text).toBe("plain input");
				await options?.onTextDelta?.(foreign);
				return { text: foreign, reasoningSummary: foreign, structured: [foreign] };
			},
		);
		expect(deltas).toBe(foreign);
		expect(result).toEqual({ text: foreign, reasoningSummary: foreign, structured: [foreign] });
	});

	test("an over-budget request fails before provider invocation or shared mapping import", async () => {
		const full = Array.from(
			{ length: REDACTION_LIMITS.maxKnownValues + 1 },
			(_, i) => `audit_${String(i).padStart(6, "0")}`,
		).join(" ");
		let calls = 0;
		await expect(
			runRedactedGeneration(
				{ text: full },
				{ ...config, rules: [{ kind: "AUDIT", regex: "audit_[0-9]{6}" }] },
				undefined,
				async () => {
					calls++;
					return { text: "unexpected" };
				},
			),
		).rejects.toMatchObject({ code: "REDACTION_BUDGET_EXCEEDED" });
		expect(calls).toBe(0);
		expect(getSharedRedactionEngine().exportMappings()).toHaveLength(0);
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
