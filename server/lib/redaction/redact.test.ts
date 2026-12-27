import { afterAll, describe, expect, test } from "bun:test";
import {
	DEFAULT_REDACTION_SETTINGS,
	normalizeRedactionRuleKind,
	type RedactionSettings,
	validateRedactionRules,
} from "@shared/redaction";
import type { ParsedStreamEvent } from "../agent/provider";
import { RedactionEngine } from "./redact";
import { StreamingTextRestorer, wrapRedactedStream } from "./stream-restorer";
import { closeRedactionWorkers, validateRedactionWithWorker } from "./worker-client";

afterAll(closeRedactionWorkers);

function cfg(overrides: Partial<RedactionSettings> = {}): RedactionSettings {
	return {
		...DEFAULT_REDACTION_SETTINGS,
		enabled: true,
		personalKinds: { ...DEFAULT_REDACTION_SETTINGS.personalKinds, ...overrides.personalKinds },
		...overrides,
	};
}

describe("RedactionEngine", () => {
	test("masks secrets with deterministic HMAC placeholders and restores them identically", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 7));
		const secret = "sk-proj-abc1234567890XYZ987654";
		const input = `Please check key ${secret} and again ${secret}.`;

		const first = engine.maskText(input, cfg());
		expect(first.hits).toHaveLength(2);
		expect(first.text).not.toContain(secret);
		expect(first.hits[0]?.placeholder).toBe(first.hits[1]?.placeholder);
		expect(first.hits[0]?.placeholder).toMatch(/^\{\{API_KEY_[a-z0-9]{8}\}\}$/);

		const restored = engine.restoreText(first.text);
		expect(restored.text).toBe(input);
		expect(restored.restored).toBe(2);
		expect(restored.unresolved).toBe(0);
	});

	test("known-value scrubbing re-masks a previously seen secret even without surrounding markers", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 9));
		const secret = "mySuperSecretValue99";
		const turn1 = engine.maskText(`DB_PASSWORD=${secret}`, cfg());
		expect(turn1.text).toMatch(/DB_PASSWORD=\{\{SECRET_[a-z0-9]{8}\}\}/);

		// Turn 2: vendor/model echoes the value in plain prose without `DB_PASSWORD=`
		const turn2 = engine.maskText(`The credential was ${secret} in memory.`, cfg());
		expect(turn2.text).toBe(`The credential was ${turn1.hits[0]?.placeholder} in memory.`);
	});

	test("masks URL passwords, JWTs, PEM blocks, and CJK password phrases", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 11));
		const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig_value_123456";
		const input = [
			"postgres://admin:p@ssw0rd123@db.internal:5432/app",
			`token=${jwt}`,
			"密码是 hunter2secret",
			pem,
		].join("\n");

		const out = engine.maskText(input, cfg());
		expect(out.text).not.toContain("p@ssw0rd123");
		expect(out.text).not.toContain(jwt);
		expect(out.text).not.toContain("hunter2secret");
		expect(out.text).not.toContain("MIIEowIBAAKCAQEA");
		expect(engine.restoreText(out.text).text).toBe(input);
	});

	test("masks personal data (email, CN phone, CN ID card, Luhn bank card) only when enabled", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 3));
		const text =
			"Email alice@acme-corp.io, phone 13800138000, ID 11010519491231002X, dummy a@example.com";

		const off = engine.maskText(text, cfg({ personal: false }));
		expect(off.text).toBe(text);

		const on = engine.maskText(text, cfg({ personal: true }));
		expect(on.text).not.toContain("alice@acme-corp.io");
		expect(on.text).not.toContain("13800138000");
		expect(on.text).not.toContain("11010519491231002X");
		// Placeholder domain example.com must remain unmasked
		expect(on.text).toContain("a@example.com");
		expect(engine.restoreText(on.text).text).toBe(text);
	});

	test("honors custom words (anyCase/wholeWord), custom rules, and allowlist", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 5));
		const config = cfg({
			words: ["Nightjar", "ABC"],
			wordsAnyCase: true,
			wordsWhole: true,
			rules: [{ kind: "gateway key", prefix: "oc_sk_" }],
			allow: ["sk-ant-allowed-0000000000000000"],
		});

		const input =
			"NIGHTJAR and XABCD vs ABC, oc_sk_1234567890abcdef, sk-ant-allowed-0000000000000000";
		const masked = engine.maskText(input, config);
		expect(masked.text).not.toContain("NIGHTJAR");
		// Whole-word option must not mask ABC inside XABCD
		expect(masked.text).toContain("XABCD");
		expect(masked.text).toContain("{{GATEWAY_KEY_");
		expect(masked.text).toContain("sk-ant-allowed-0000000000000000");
		expect(engine.restoreText(masked.text).text).toBe(input);
	});

	test("custom regexes select the full match only when no capture was declared", () => {
		const engine = new RedactionEngine();
		const config = cfg({
			rules: [
				{ kind: "AUDIT", regex: "audit_[0-9]{6}" },
				{ kind: "LITERAL", regex: "(?:label|mark)\\([0-9]+\\)" },
				{ kind: "GROUP", regex: "item:(?<id>[0-9]+)([a-z]+)" },
				{ kind: "OPTIONAL", regex: "slot:(?:([0-9]+)|empty)" },
				{ kind: "BLANK", regex: "blank:([A-Z]*)" },
			],
		});
		const text = "audit_123456 label(17) item:42abc slot:81 slot:empty blank:";
		const result = engine.maskText(text, config);
		expect(result.hits.map((hit) => engine.lookupOriginal(hit.placeholder))).toEqual([
			"audit_123456",
			"label(17)",
			"42",
			"81",
		]);
		expect(result.text).toEndWith(
			`item:${result.hits[2]?.placeholder}abc slot:${result.hits[3]?.placeholder} slot:empty blank:`,
		);
		expect(engine.restoreText(result.text).text).toBe(text);
	});

	test("remembered personal values follow individual and global switches without losing restoration", () => {
		const engine = new RedactionEngine();
		const email = "audit.owner@sample-company.org";
		const phone = "13800138000";
		const enabled = cfg({ personal: true });
		const first = engine.maskValue([email, phone], enabled);
		expect(first.hits.map((hit) => hit.kind)).toEqual(["EMAIL", "PHONE"]);
		const emailOff = { ...enabled, personalKinds: { ...enabled.personalKinds, EMAIL: false } };
		expect(engine.maskValue([email, phone], emailOff).value).toEqual([email, first.value[1]]);
		expect(engine.maskValue([email, phone], cfg()).hits).toEqual([]);
		expect(engine.restoreValue(first.value)).toEqual([email, phone]);
	});

	test("known custom captures require the original rule, not just its kind or an enabled builtin", () => {
		const engine = new RedactionEngine();
		const value = "audit_123456";
		const rule = { kind: "SECRET", regex: "audit:(audit_[0-9]{6})" };
		const enabled = cfg({ rules: [rule] });
		const first = engine.maskText(`audit:${value}`, enabled);
		expect(first.hits).toHaveLength(1);
		expect(engine.maskText(value, enabled).text).toBe(first.hits[0].placeholder);
		expect(engine.maskText(value, { ...enabled, allow: [value] }).hits).toEqual([]);
		expect(engine.maskText(value, { ...enabled, secrets: false }).hits).toEqual([]);
		expect(engine.maskText(value, cfg()).hits).toEqual([]);
		const changed = cfg({ rules: [{ ...rule, regex: "other:(audit_[0-9]{6})" }] });
		expect(engine.maskText(value, changed).hits).toEqual([]);
		expect(engine.maskText(`other:${value}`, changed).hits).toHaveLength(1);
	});

	test("validates custom rule definitions and rejects empty-matching regexes in a worker", async () => {
		expect(normalizeRedactionRuleKind("gateway.key-1")).toBe("GATEWAY_KEY_1");
		await expect(
			validateRedactionWithWorker(cfg({ rules: [{ kind: "BAD", regex: "a*" }] })),
		).rejects.toThrow(/empty/);
		expect(() =>
			validateRedactionRules([{ kind: "BOTH", prefix: "sk_", regex: "sk_[a-z]+" }]),
		).toThrow(/both/);
		expect(() => validateRedactionRules([{ kind: "SHORT", prefix: "ab" }])).toThrow(/3-64/);
	});

	test("masks business values regardless of field names", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 13));
		const secret = "sk-proj-structured999999999999";
		const payload = {
			id: secret,
			role: "user",
			content: [{ type: "text", text: `Use ${secret}` }],
			args: { apiKey: secret },
		};
		const { value: masked } = engine.maskValue(payload, cfg());
		expect(masked.id).not.toContain(secret);
		expect(masked.content[0]?.text).not.toContain(secret);
		expect(masked.args.apiKey).not.toContain(secret);
		expect(engine.restoreValue(masked)).toEqual(payload);
	});
});

describe("StreamingTextRestorer & wrapRedactedStream", () => {
	test("stitches placeholders split across consecutive stream deltas", async () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 21));
		const secret = "sk-ant-stream-split-secret-12345";
		const placeholder = engine.makePlaceholder("API_KEY", secret);
		const p1 = placeholder.slice(0, 6); // e.g. `{{API_`
		const p2 = placeholder.slice(6); // e.g. `KEY_xxxxxxxx}}`

		const restorer = new StreamingTextRestorer(engine);
		expect(restorer.push(`Key is ${p1}`)).toBe("Key is ");
		expect(restorer.push(`${p2} done`)).toBe(`${secret} done`);
		expect(restorer.flush()).toBe("");
	});

	test("restores split reasoning and tool-input chunks plus authoritative snapshots", async () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 23));
		const secret = "sk-ant-lane-specific-secret-67890";
		const placeholder = engine.makePlaceholder("API_KEY", secret);
		const first = placeholder.slice(0, 6);
		const rest = placeholder.slice(6);

		async function* source(): AsyncGenerator<ParsedStreamEvent> {
			yield { reasoning: `considering ${first}` };
			yield { reasoning: `${rest} carefully` };
			yield {
				toolUseChunk: {
					toolUseId: "tool-1",
					name: "bash",
					input: `{"command":"echo ${first}`,
				},
			};
			yield {
				toolUseChunk: { toolUseId: "tool-1", input: `${rest}"}` },
			};
			yield {
				toolUseChunk: {
					toolUseId: "tool-2",
					finalInput: `{"secret":"${placeholder}"}`,
				},
			};
			yield {
				textCitations: [
					{
						startIndex: 0,
						endIndex: 1,
						url: `https://example.test/${placeholder}`,
						title: placeholder,
					},
				],
			};
		}

		const events: ParsedStreamEvent[] = [];
		for await (const event of wrapRedactedStream(source(), engine)) events.push(event);

		expect(events.map((event) => event.reasoning ?? "").join("")).toBe(
			`considering ${secret} carefully`,
		);
		expect(
			events
				.filter((event) => event.toolUseChunk?.toolUseId === "tool-1")
				.map((event) => event.toolUseChunk?.input ?? "")
				.join(""),
		).toBe(`{"command":"echo ${secret}"}`);
		expect(
			events.find((event) => event.toolUseChunk?.toolUseId === "tool-2")?.toolUseChunk?.finalInput,
		).toBe(`{"secret":"${secret}"}`);
		const citations = events.find((event) => event.textCitations)?.textCitations;
		expect(citations?.[0]?.url).toBe(`https://example.test/${secret}`);
		expect(citations?.[0]?.title).toBe(secret);
	});

	test("flushes unclosed ordinary braces at stream end without dropping text", async () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 22));
		const secret = "ghp_1234567890abcdefghijklmnopqrstuv";
		const placeholder = engine.makePlaceholder("API_KEY", secret);

		async function* source(): AsyncGenerator<ParsedStreamEvent> {
			yield { text: `Hello ${placeholder.slice(0, 5)}` };
			yield { text: `${placeholder.slice(5)} and {{not_closed` };
			yield {
				toolUses: [{ toolUseId: "t1", name: "bash", input: { cmd: `echo ${placeholder}` } }],
			};
			yield { stopReason: "end_turn" };
		}

		const events: ParsedStreamEvent[] = [];
		for await (const ev of wrapRedactedStream(source(), engine)) {
			events.push(ev);
		}
		const fullText = events.map((e) => e.text ?? "").join("");
		expect(fullText).toBe(`Hello ${secret} and {{not_closed`);
		const toolEvent = events.find((e) => e.toolUses?.length);
		expect(toolEvent?.toolUses?.[0]?.input).toEqual({ cmd: `echo ${secret}` });
	});
});

describe("redaction stream protocol boundaries", () => {
	async function collect(source: ParsedStreamEvent[], engine: RedactionEngine) {
		async function* events(): AsyncGenerator<ParsedStreamEvent> {
			yield* source;
		}
		const result: ParsedStreamEvent[] = [];
		for await (const event of wrapRedactedStream(events(), engine)) result.push(event);
		return result;
	}

	test("restores every placeholder split including each opening and closing brace", () => {
		const engine = new RedactionEngine(Buffer.alloc(32, 31));
		const original = "fake-secret-12345";
		const placeholder = engine.makePlaceholder("API_KEY", original);
		for (let split = 1; split < placeholder.length; split++) {
			const restorer = new StreamingTextRestorer(engine);
			expect(
				restorer.push(placeholder.slice(0, split)) +
					restorer.push(placeholder.slice(split)) +
					restorer.flush(),
			).toBe(original);
		}
		const oneCharacter = new StreamingTextRestorer(engine);
		expect(
			[...placeholder].map((ch) => oneCharacter.push(ch)).join("") + oneCharacter.flush(),
		).toBe(original);
	});

	test("flushes literal braces to the correct block before its complete boundary", async () => {
		const engine = new RedactionEngine();
		const events = await collect(
			[
				{ text: "A{{unfinished", textBlockId: "a", textOutputIndex: 0 },
				{ contentBoundary: { kind: "text", phase: "complete", blockId: "a", outputIndex: 0 } },
				{ text: "B", textBlockId: "b", textOutputIndex: 1 },
				{ contentBoundary: { kind: "text", phase: "complete", blockId: "b", outputIndex: 1 } },
			],
			engine,
		);
		expect(
			events
				.filter((event) => event.textBlockId === "a")
				.map((event) => event.text ?? "")
				.join(""),
		).toBe("A{{unfinished");
		expect(
			events
				.filter((event) => event.textBlockId === "b")
				.map((event) => event.text ?? "")
				.join(""),
		).toBe("B");
		expect(events.map((event) => event.text ?? "").join("")).toBe("A{{unfinishedB");
		expect(events.at(-1)?.contentBoundary?.blockId).toBe("b");
	});

	test("keeps interleaved text and reasoning items independent", async () => {
		const engine = new RedactionEngine();
		const a = engine.makePlaceholder("TERM", "alpha");
		const b = engine.makePlaceholder("TERM", "beta");
		const events = await collect(
			[
				{ text: a.slice(0, 5), textBlockId: "a" },
				{ text: b, textBlockId: "b" },
				{ reasoning: a.slice(0, 7), reasoningBlockId: "r1" },
				{ reasoning: b, reasoningBlockId: "r2" },
				{ text: a.slice(5), textBlockId: "a" },
				{ reasoning: a.slice(7), reasoningBlockId: "r1" },
			],
			engine,
		);
		expect(
			events
				.filter((e) => e.textBlockId === "a")
				.map((e) => e.text ?? "")
				.join(""),
		).toBe("alpha");
		expect(
			events
				.filter((e) => e.textBlockId === "b")
				.map((e) => e.text ?? "")
				.join(""),
		).toBe("beta");
		expect(
			events
				.filter((e) => e.reasoningBlockId === "r1")
				.map((e) => e.reasoning ?? "")
				.join(""),
		).toBe("alpha");
		expect(
			events
				.filter((e) => e.reasoningBlockId === "r2")
				.map((e) => e.reasoning ?? "")
				.join(""),
		).toBe("beta");
	});

	test("escapes restored JSON strings in both deltas and final snapshots", async () => {
		const engine = new RedactionEngine();
		const original = 'fake "quoted" \\path\nline\tend';
		const placeholder = engine.makePlaceholder("TERM", original);
		const input = JSON.stringify({ data: placeholder, id: placeholder });
		for (let split = 1; split < input.length; split++) {
			const events = await collect(
				[
					{ toolUseChunk: { toolUseId: "t", input: input.slice(0, split) } },
					{ toolUseChunk: { toolUseId: "t", input: input.slice(split), stop: true } },
				],
				engine,
			);
			expect(JSON.parse(events.map((event) => event.toolUseChunk?.input ?? "").join(""))).toEqual({
				data: original,
				id: original,
			});
		}
		const events = await collect(
			[
				{ toolUseChunk: { toolUseId: "t", input: '{"old":"{{TERM_' } },
				{ toolUseChunk: { toolUseId: "t", finalInput: input, stop: true, outputIndex: 3 } },
			],
			engine,
		);
		expect(events).toHaveLength(2);
		expect(JSON.parse(events[1].toolUseChunk?.finalInput ?? "")).toEqual({
			data: original,
			id: original,
		});
		expect(events[1].toolUseChunk?.outputIndex).toBe(3);
	});

	test("restores JSON unicode escapes even when their escape tokens are split", async () => {
		const engine = new RedactionEngine();
		const placeholder = engine.makePlaceholder("TERM", "restored");
		const encoded = JSON.stringify({ value: placeholder }).replace("{{", "\\u007b\\u007b");
		const source: ParsedStreamEvent[] = [...encoded].map((input) => ({
			toolUseChunk: { toolUseId: "unicode", input },
		}));
		source.push({ toolUseChunk: { toolUseId: "unicode", stop: true } });
		const events = await collect(source, engine);
		expect(JSON.parse(events.map((event) => event.toolUseChunk?.input ?? "").join(""))).toEqual({
			value: "restored",
		});
	});

	test("flushes text carried by the terminal event in order and preserves metadata", async () => {
		const events = await collect(
			[{ text: "tail {{unfinished", stopReason: "end_turn", usage: { inputTokens: 7 } }],
			new RedactionEngine(),
		);
		expect(events.map((event) => event.text ?? "").join("")).toBe("tail {{unfinished");
		expect(events.at(-1)?.stopReason).toBe("end_turn");
		expect(events.at(-1)?.usage).toEqual({ inputTokens: 7 });
	});

	test("remaps citations after placeholder expansion", async () => {
		const engine = new RedactionEngine();
		const original = "short";
		const placeholder = engine.makePlaceholder("TERM", original);
		const events = await collect(
			[
				{ text: `${placeholder} after`, textBlockId: "citation", textOutputIndex: 2 },
				{
					textCitations: [
						{
							startIndex: placeholder.length + 1,
							endIndex: placeholder.length + 6,
							outputIndex: 2,
							url: "https://example.test",
						},
					],
				},
			],
			engine,
		);
		expect(events[1].textCitations?.[0]).toMatchObject({
			startIndex: original.length + 1,
			endIndex: original.length + 6,
			outputIndex: 2,
		});
	});
});
