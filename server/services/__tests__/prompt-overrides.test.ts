import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	invalidatePromptOverrideCache,
	type PromptOverrideRecord,
	type ResolvedPromptOverride,
	resolvePromptOverride,
} from "../../lib/prompt-override-store";
import { buildEffectiveSystemPrompt } from "../narrator-prompt";
import {
	describePromptOverrides,
	removePromptOverride,
	savePromptOverride,
} from "../prompt-overrides";

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
	previousHome = process.env.NARRAFORK_HOME;
	home = mkdtempSync(join(tmpdir(), "narrafork-prompt-override-"));
	process.env.NARRAFORK_HOME = home;
	invalidatePromptOverrideCache();
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	invalidatePromptOverrideCache();
	rmSync(home, { recursive: true, force: true });
});

function resolved(
	mode: PromptOverrideRecord["mode"],
	text: string,
	suppress: PromptOverrideRecord["suppress"] = [],
): ResolvedPromptOverride {
	return {
		record: {
			scope: "global",
			target: null,
			mode,
			text,
			suppress,
			updatedAt: new Date(0).toISOString(),
			updatedBy: "test",
		},
		source: "global",
	};
}

describe("prompt override store", () => {
	test("the most specific scope wins", () => {
		savePromptOverride({ scope: "global", mode: "replace", text: "G" }, "test");
		expect(resolvePromptOverride({ narratorId: "n1", modelId: "m1" })?.source).toBe("global");

		savePromptOverride({ scope: "model", target: "m1", mode: "replace", text: "M" }, "test");
		expect(resolvePromptOverride({ narratorId: "n1", modelId: "m1" })?.source).toBe("model");
		expect(resolvePromptOverride({ narratorId: "n1", modelId: "m2" })?.source).toBe("global");

		savePromptOverride({ scope: "session", target: "n1", mode: "append", text: "S" }, "test");
		expect(resolvePromptOverride({ narratorId: "n1", modelId: "m1" })?.source).toBe("session");
		expect(resolvePromptOverride({ narratorId: "n2", modelId: "m1" })?.source).toBe("model");
		expect(resolvePromptOverride({})?.source).toBe("global");
	});

	test("a scope is replaced, never stacked", () => {
		savePromptOverride({ scope: "session", target: "n1", mode: "replace", text: "first" }, "a");
		savePromptOverride({ scope: "session", target: "n1", mode: "append", text: "second" }, "b");
		const state = describePromptOverrides();
		expect(state.count).toBe(1);
		expect(state.overrides[0]?.mode).toBe("append");
		expect(state.overrides[0]?.updatedBy).toBe("b");
	});

	test("global ignores a supplied target", () => {
		const record = savePromptOverride(
			{ scope: "global", target: "ignored", mode: "replace", text: "x" },
			"test",
		);
		expect(record.target).toBeNull();
	});

	test("clear removes only the matching record", () => {
		savePromptOverride({ scope: "global", mode: "replace", text: "G" }, "test");
		savePromptOverride({ scope: "session", target: "n1", mode: "replace", text: "S" }, "test");
		expect(removePromptOverride("session", "n1").removed).toBe(true);
		expect(describePromptOverrides().count).toBe(1);
		expect(removePromptOverride("session", "n1").removed).toBe(false);
		expect(resolvePromptOverride({ narratorId: "n1" })?.source).toBe("global");
	});

	test("an unknown suppress key is rejected instead of ignored", () => {
		expect(() =>
			savePromptOverride(
				{ scope: "global", mode: "replace", text: "x", suppress: ["not-a-section"] },
				"test",
			),
		).toThrow(/unknown suppress keys/);
	});

	test("empty text is rejected", () => {
		expect(() =>
			savePromptOverride({ scope: "global", mode: "replace", text: "   " }, "test"),
		).toThrow(/text must not be empty/);
	});

	test("an unreadable file is quarantined before the next write", () => {
		const file = join(home, "prompt-overrides.json");
		writeFileSync(file, "{ not json", "utf8");
		invalidatePromptOverrideCache();
		expect(resolvePromptOverride({})).toBeNull();
		savePromptOverride({ scope: "global", mode: "replace", text: "recovered" }, "test");
		expect(
			readdirSync(home).some((name) => name.startsWith("prompt-overrides.json.corrupt-")),
		).toBe(true);
		expect(resolvePromptOverride({})?.record.text).toBe("recovered");
		expect(readFileSync(file, "utf8")).toContain("recovered");
	});
});

describe("prompt assembly", () => {
	const cwd = mkdtempSync(join(tmpdir(), "narrafork-prompt-cwd-"));
	const build = async (promptOverride: ResolvedPromptOverride | null) => {
		const result = await buildEffectiveSystemPrompt({
			basePrompt: "BASE PROMPT",
			cwd,
			locale: "en" as const,
			promptOverride,
		});
		if (result.prompt === null) {
			throw new Error("Expected a rendered prompt for the nonempty base prompt");
		}
		return { ...result, prompt: result.prompt };
	};

	test("no override leaves the host prompt untouched", async () => {
		const result = await build(null);
		expect(result.prompt.startsWith("BASE PROMPT")).toBe(true);
	});

	test("replace drops the base prompt", async () => {
		const result = await build(resolved("replace", "OVERRIDE BODY"));
		expect(result.prompt.startsWith("OVERRIDE BODY")).toBe(true);
		expect(result.prompt.includes("BASE PROMPT")).toBe(false);
	});

	test("prepend puts the override first", async () => {
		const result = await build(resolved("prepend", "OVERRIDE BODY"));
		expect(result.prompt.indexOf("OVERRIDE BODY")).toBe(0);
		expect(result.prompt.indexOf("BASE PROMPT")).toBeGreaterThan(0);
	});

	test("append puts the override after the base prompt", async () => {
		const result = await build(resolved("append", "OVERRIDE BODY"));
		expect(result.prompt.indexOf("BASE PROMPT")).toBe(0);
		expect(result.prompt.indexOf("OVERRIDE BODY")).toBeGreaterThan(0);
	});

	test("suppress removes named parts and the contract sections", async () => {
		const result = await build(resolved("replace", "OVERRIDE BODY", ["workspace", "contract"]));
		expect(result.parts.some((part) => part.key === "workspace")).toBe(false);
		expect(result.prompt.includes("## File References")).toBe(false);
	});

	test("suppress without the key keeps the sections", async () => {
		const result = await build(resolved("replace", "OVERRIDE BODY"));
		expect(result.parts.some((part) => part.key === "workspace")).toBe(true);
		expect(result.prompt.includes("## File References")).toBe(true);
	});
});
