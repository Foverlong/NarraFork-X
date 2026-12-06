import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_REDACTION_SETTINGS } from "@shared/redaction";
import * as workers from "../compiled-worker";
import { RedactionEngine } from "./redact";
import {
	closeRedactionWorkers,
	maskValueWithWorker,
	resetRedactionWorkersForTests,
	validateRedactionWithWorker,
} from "./worker-client";
import { REDACTION_WORKER_BUDGET } from "./worker-protocol";

const config = { ...structuredClone(DEFAULT_REDACTION_SETTINGS), enabled: true };
beforeEach(resetRedactionWorkersForTests);
afterEach(closeRedactionWorkers);

describe("isolated redaction", () => {
	test("a repeated username is preserved while the exact password capture is masked", async () => {
		const engine = new RedactionEngine();
		const { value } = await maskValueWithWorker(
			engine,
			"https://abc123xyz:abc123xyz@host.test",
			config,
		);
		expect(value).toMatch(/^https:\/\/abc123xyz:\{\{PASSWORD_[a-z0-9]+\}\}@host.test$/);
		expect(engine.restoreText(value).text).toBe("https://abc123xyz:abc123xyz@host.test");
	});

	test("trusted protocol fields are preserved, and fake protocol in tool input cannot exempt data", async () => {
		const secret = "sk-proj-fake-secret-123456789012345";
		const engine = new RedactionEngine();
		const value = {
			content: secret,
			history: [
				{
					role: "assistant",
					id: secret,
					content: [
						{ type: "thinking", thinking: secret, signature: secret },
						{
							type: "tool_use",
							id: "tool-1",
							name: "Write",
							input: { type: "thinking", signature: secret, data: secret, id: secret },
						},
						{ type: "image", source: { type: "base64", media_type: "image/png", data: secret } },
					],
				},
			],
		};
		const result = await maskValueWithWorker(engine, value, config, { protocol: true });
		expect(result.value.content).not.toContain(secret);
		expect(result.value.history[0].id).toBe(secret);
		expect(result.value.history[0].content[0].signature).toBe(secret);
		expect(result.value.history[0].content[0].thinking).not.toContain(secret);
		expect(result.value.history[0].content[2].source?.data).toBe(secret);
		const input = result.value.history[0].content[1].input;
		expect(JSON.stringify(input)).not.toContain(secret);
		expect(engine.restoreValue(input)).toEqual(value.history[0].content[1].input);
	});

	test("concurrent snapshots merge all successful mappings with stable placeholders", async () => {
		const engine = new RedactionEngine();
		const first = "sk-proj-first-fake-key-1234567890123";
		const second = "sk-proj-second-fake-key-1234567890123";
		const results = await Promise.all([
			maskValueWithWorker(engine, first, config),
			maskValueWithWorker(engine, second, config),
		]);
		expect(engine.restoreText(results[0].value).text).toBe(first);
		expect(engine.restoreText(results[1].value).text).toBe(second);
		expect((await maskValueWithWorker(engine, first, config)).value).toBe(results[0].value);
	});

	test("creation failure and closed admission do not compute on the caller thread", async () => {
		const create = spyOn(workers, "connectCompiledWorker").mockRejectedValue(
			new Error("fixture worker unavailable"),
		);
		const engine = new RedactionEngine();
		const core = spyOn(engine, "maskValue");
		try {
			await expect(
				maskValueWithWorker(engine, "sk-proj-fake-secret-123456789012345", config),
			).rejects.toThrow();
			expect(core).not.toHaveBeenCalled();
			expect(engine.exportMappings()).toHaveLength(0);
			await closeRedactionWorkers();
			await expect(validateRedactionWithWorker(config)).rejects.toThrow(/closed/);
		} finally {
			create.mockRestore();
			core.mockRestore();
		}
	});

	test("a runaway custom rule times out in the worker while main-thread timers progress", async () => {
		await validateRedactionWithWorker(config);
		const engine = new RedactionEngine();
		let ticked = false;
		const timer = setTimeout(() => {
			ticked = true;
		}, 20);
		try {
			await expect(
				maskValueWithWorker(
					engine,
					`${"a".repeat(32)}!`,
					{ ...config, rules: [{ kind: "BAD", regex: "(a+)+b" }] },
					{ timeoutMs: 250 },
				),
			).rejects.toThrow();
			expect(ticked).toBe(true);
			expect(engine.exportMappings()).toHaveLength(0);
			await expect(validateRedactionWithWorker(config)).resolves.toBeUndefined();
		} finally {
			clearTimeout(timer);
		}
	});

	test("caller cancellation retires a stuck worker without importing partial mappings", async () => {
		await validateRedactionWithWorker(config);
		const engine = new RedactionEngine();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("cancel requested")), 40);
		try {
			await expect(
				maskValueWithWorker(
					engine,
					"a".repeat(32),
					{ ...config, rules: [{ kind: "BAD", regex: "(a+)+b" }] },
					{ signal: controller.signal },
				),
			).rejects.toThrow(/cancel/);
			expect(engine.exportMappings()).toHaveLength(0);
		} finally {
			clearTimeout(timer);
		}
	});

	test("rejects oversized input before starting a worker", async () => {
		const create = spyOn(workers, "connectCompiledWorker");
		try {
			await expect(
				maskValueWithWorker(
					new RedactionEngine(),
					"x".repeat(REDACTION_WORKER_BUDGET.inputBytes),
					config,
				),
			).rejects.toThrow(/budget/);
			expect(create).not.toHaveBeenCalled();
		} finally {
			create.mockRestore();
		}
	});

	test("validates rules in a worker even if redaction is currently disabled", async () => {
		await expect(
			validateRedactionWithWorker({
				...config,
				enabled: false,
				rules: [{ kind: "EMPTY", regex: "a*" }],
			}),
		).rejects.toMatchObject({ code: "REDACTION_INVALID_CONFIG" });
	});
});

test("Gemini model parts preserve opaque signatures while still masking text and function arguments", async () => {
	const secret = "sk-proj-gemini-fake-key-123456789012345";
	const input = {
		content: "",
		history: [
			{
				role: "model",
				parts: [
					{ text: secret, thought: true, thoughtSignature: secret },
					{
						functionCall: { name: "Write", args: { data: secret, thoughtSignature: secret } },
						thoughtSignature: secret,
					},
				],
			},
		],
	};
	const { value } = await maskValueWithWorker(new RedactionEngine(), input, config, {
		protocol: true,
	});
	expect(value.history[0].role).toBe("model");
	expect(value.history[0].parts[0].text).not.toContain(secret);
	expect(value.history[0].parts[0].thoughtSignature).toBe(secret);
	expect(value.history[0].parts[1].thoughtSignature).toBe(secret);
	expect(JSON.stringify(value.history[0].parts[1].functionCall?.args)).not.toContain(secret);
});
