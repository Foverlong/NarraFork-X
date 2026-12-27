import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ParsedStreamEvent } from "@shared/agent-protocol/types";
import { DEFAULT_REDACTION_SETTINGS, REDACTION_LIMITS } from "@shared/redaction";
import * as workers from "../compiled-worker";
import { RedactionEngine } from "./redact";
import { wrapRedactedStream } from "./stream-restorer";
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

	test("worker snapshots preserve rule identity across settings changes", async () => {
		const engine = new RedactionEngine();
		const custom = { kind: "EMAIL", regex: "note:(audit_[0-9]{6})" };
		const settings = {
			...config,
			personal: true,
			rules: [custom, { kind: "MARK", regex: "mark_[0-9]{6}" }],
		};
		const data = ["audit.owner@sample-company.org", "note:audit_123456", "mark_123456"];
		const first = await maskValueWithWorker(engine, data, settings);
		expect(first.hits.map((hit) => hit.kind)).toEqual(["EMAIL", "EMAIL", "MARK"]);
		const next = [data[0], "audit_123456", data[2]];
		const kept = await maskValueWithWorker(engine, next, {
			...settings,
			personal: false,
			rules: [custom],
		});
		expect(kept.value).toEqual([data[0], first.hits[1]?.placeholder, data[2]]);
		const removed = await maskValueWithWorker(engine, next, {
			...settings,
			rules: [{ ...custom, regex: "new:(audit_[0-9]{6})" }],
		});
		expect(removed.value).toEqual([first.value[0], "audit_123456", data[2]]);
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

	test("an admitted protocol stream keeps only its own mappings after another request fills the LRU", async () => {
		const engine = new RedactionEngine();
		const settings = { ...config, rules: [{ kind: "AUDIT", regex: "audit_[0-9]{6}" }] };
		const other = await maskValueWithWorker(engine, "audit_099999", settings);
		const original = "audit_000000";
		const first = await maskValueWithWorker(
			engine,
			{ content: original, history: [{ role: "user", content: original }] },
			settings,
			{ protocol: true },
		);
		const placeholder = first.value.content;
		expect(first.hits).toHaveLength(2);
		expect(first.value.history[0].content).toBe(placeholder);
		expect(first.restorer.lookupOriginal(other.value)).toBeUndefined();
		const full = Array.from(
			{ length: REDACTION_LIMITS.maxKnownValues },
			(_, i) => `audit_${String(i + 1).padStart(6, "0")}`,
		).join(" ");
		const second = await maskValueWithWorker(engine, full, settings);
		expect(second.hits).toHaveLength(REDACTION_LIMITS.maxKnownValues);
		expect(second.restorer.restoreText(second.value).text).toBe(full);
		expect(engine.lookupOriginal(placeholder)).toBeUndefined();
		expect(first.restorer.lookupOriginal(second.hits[0].placeholder)).toBeUndefined();
		expect(second.restorer.lookupOriginal(placeholder)).toBeUndefined();

		async function* source(): AsyncGenerator<ParsedStreamEvent> {
			yield { text: placeholder.slice(0, 5), reasoning: placeholder };
			yield { text: `${placeholder.slice(5)} ${other.value}` };
			yield { toolUseChunk: { toolUseId: "t1", input: `{"arg":"${placeholder.slice(0, 5)}` } };
			yield { toolUseChunk: { toolUseId: "t1", input: `${placeholder.slice(5)}"}`, stop: true } };
			yield { toolUses: [{ toolUseId: "t1", name: "Test", input: { arg: placeholder } }] };
			yield { stopReason: "end_turn" };
		}
		const events: ParsedStreamEvent[] = [];
		for await (const event of wrapRedactedStream(source(), first.restorer)) events.push(event);
		expect(events.map((e) => e.text ?? "").join("")).toBe(`${original} ${other.value}`);
		expect(events.map((e) => e.reasoning ?? "").join("")).toBe(original);
		expect(JSON.parse(events.map((e) => e.toolUseChunk?.input ?? "").join(""))).toEqual({
			arg: original,
		});
		expect(events.find((e) => e.toolUses)?.toolUses?.[0].input).toEqual({ arg: original });
	});

	test("creation failure and closed admission do not compute on the caller thread", async () => {
		const create = spyOn(workers, "connectCompiledWorker").mockRejectedValue(
			new Error("fixture worker unavailable"),
		);
		const engine = new RedactionEngine();
		const core = spyOn(RedactionEngine.prototype, "maskValue");
		try {
			await expect(
				maskValueWithWorker(engine, "sk-proj-fake-secret-123456789012345", config),
			).rejects.toThrow();
			expect(core).not.toHaveBeenCalled();
			expect(engine.exportMappings()).toHaveLength(0);
			await closeRedactionWorkers();
			await expect(validateRedactionWithWorker(config)).rejects.toThrow(/closed/);
			await expect(maskValueWithWorker(engine, "audit_123456", config)).rejects.toThrow(/closed/);
			expect(core).not.toHaveBeenCalled();
		} finally {
			create.mockRestore();
			core.mockRestore();
		}
	});

	test("a worker missing a required mapping fails even if the shared LRU still has it", async () => {
		const engine = new RedactionEngine();
		const placeholder = engine.makePlaceholder("TERM", "another request");
		const connect = workers.connectCompiledWorker;
		const create = spyOn(workers, "connectCompiledWorker").mockImplementation(async (...args) => {
			const connection = await connect(...args);
			spyOn(connection.worker, "postMessage").mockImplementation(({ requestId }) => {
				connection.worker.emit("message", {
					requestId,
					result: {
						value: placeholder,
						hits: [{ kind: "TERM", placeholder, length: 15, preview: "anot…uest" }],
						mappings: [],
					},
				});
			});
			return connection;
		});
		const core = spyOn(RedactionEngine.prototype, "maskValue");
		try {
			await expect(maskValueWithWorker(engine, "another request", config)).rejects.toMatchObject({
				code: "REDACTION_INVALID_RESPONSE",
			});
			expect(core).not.toHaveBeenCalled();
			expect(engine.lookupOriginal(placeholder)).toBe("another request");
		} finally {
			create.mockRestore();
			core.mockRestore();
		}
	});

	test("a runaway custom rule times out in the worker while main-thread timers progress", async () => {
		await validateRedactionWithWorker(config);
		const engine = new RedactionEngine();
		const core = spyOn(RedactionEngine.prototype, "maskValue");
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
			expect(core).not.toHaveBeenCalled();
			expect(engine.exportMappings()).toHaveLength(0);
			await expect(validateRedactionWithWorker(config)).resolves.toBeUndefined();
		} finally {
			core.mockRestore();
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
