import { describe, expect, test } from "bun:test";
import { pickModelSystemPrompt } from "../model-prompts";

/**
 * Model-scoped prompts decide what a narrator with no prompt of its own runs on, so the matcher
 * is the part that must not be clever: exact model, case-insensitive, first enabled match,
 * empty means nothing.
 */
describe("pickModelSystemPrompt", () => {
	const rows = [
		{ model: "anthropic:claude-opus-4-6", prompt: "OPUS" },
		{ model: "  OpenAI:GPT-5  ", prompt: "GPT5" },
		{ model: "anthropic:claude-sonnet-4-5", prompt: "DISABLED", enabled: false },
		{ model: "anthropic:claude-haiku-4-5", prompt: "" },
	];

	test("matches the exact model", () => {
		expect(pickModelSystemPrompt(rows, "anthropic:claude-opus-4-6")).toBe("OPUS");
	});

	test("ignores case and surrounding whitespace on both sides", () => {
		expect(pickModelSystemPrompt(rows, "openai:gpt-5")).toBe("GPT5");
		expect(pickModelSystemPrompt([{ model: "X:Y", prompt: "P" }], "x:y")).toBe("P");
	});

	test("does not match a prefix or a longer id", () => {
		expect(pickModelSystemPrompt(rows, "anthropic:claude-opus-4-6-mini")).toBeNull();
		expect(pickModelSystemPrompt(rows, "anthropic:claude-opus")).toBeNull();
	});

	test("skips a disabled entry", () => {
		expect(pickModelSystemPrompt(rows, "anthropic:claude-sonnet-4-5")).toBeNull();
	});

	test("an empty prompt is no override, not an empty prompt", () => {
		expect(pickModelSystemPrompt(rows, "anthropic:claude-haiku-4-5")).toBeNull();
	});

	test("an empty or missing model never matches", () => {
		expect(pickModelSystemPrompt(rows, null)).toBeNull();
		expect(pickModelSystemPrompt(rows, "   ")).toBeNull();
		expect(pickModelSystemPrompt(undefined, "anthropic:claude-opus-4-6")).toBeNull();
	});

	test("the first enabled match wins", () => {
		const duplicated = [
			{ model: "m:1", prompt: "FIRST" },
			{ model: "m:1", prompt: "SECOND" },
		];
		expect(pickModelSystemPrompt(duplicated, "m:1")).toBe("FIRST");
	});
});
