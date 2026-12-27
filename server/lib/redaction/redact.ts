/**
 * Deterministic HMAC placeholder redactor and in-memory restoration store,
 * modeled after `yetone/magpie/internal/redact`.
 */

import { createHmac, randomBytes } from "node:crypto";
import {
	PERSONAL_REDACTION_KINDS,
	REDACTION_LIMITS,
	type RedactionHit,
	type RedactionSettings,
} from "@shared/redaction";
import { BUILTIN_REDACTION_RULES, type BuiltinRule, compileCustomRule } from "./rules";
import { mapRedactionValue } from "./value-walker";
import { mappingBudgetExceeded } from "./worker-protocol";

export interface RedactionMapping {
	readonly placeholder: string;
	readonly value: string;
	readonly kind: string;
	/** Builtin category or normalized custom rule key. Unscoped mappings restore only. */
	readonly source?: string;
}
export interface RedactionSnapshot {
	key: Uint8Array;
	mappings: RedactionMapping[];
}
const MAX_MAPPING_CHARS = REDACTION_LIMITS.maxMappingChars;
const MAX_MATCHES = 50_000;

const PLACEHOLDER_REGEX = /\{\{([A-Z][A-Z0-9_]{0,23})_([a-z0-9]{8,12})\}\}/g;
const MIN_KNOWN_LENGTH = 8;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function encodeBase32Lower(bytes: Buffer, charCount: number): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31] ?? "a";
			bits -= 5;
			if (out.length >= charCount) return out;
		}
	}
	return out.slice(0, charCount);
}

interface MatchSpan {
	start: number;
	end: number;
	kind: string;
	value: string;
	source?: string;
}

function touchesBoundChar(text: string, start: number, end: number, boundChars?: string): boolean {
	if (!boundChars) return false;
	if (start > 0 && boundChars.includes(text[start - 1] ?? "")) return true;
	if (end < text.length && boundChars.includes(text[end] ?? "")) return true;
	return false;
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordBoundaryChar(ch: string): boolean {
	return /^[A-Za-z0-9_]$/.test(ch);
}

function buildPreview(value: string): string {
	if (value.length <= 8) return "*".repeat(value.length);
	return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** The only operations available while consuming a response. */
export abstract class RedactionRestorer {
	abstract lookupOriginal(placeholder: string): string | undefined;

	restoreText(text: string): { text: string; restored: number; unresolved: number } {
		if (!text?.includes("{{")) return { text, restored: 0, unresolved: 0 };
		let restored = 0;
		let unresolved = 0;
		const output = text.replace(PLACEHOLDER_REGEX, (full) => {
			const original = this.lookupOriginal(full);
			if (original !== undefined) {
				restored += 1;
				return original;
			}
			unresolved += 1;
			return full;
		});
		return { text: output, restored, unresolved };
	}

	restoreValue<T>(value: T): T {
		return mapRedactionValue(value, (text) => this.restoreText(text).text);
	}
}

export class RedactionEngine extends RedactionRestorer {
	private readonly secretKey: Buffer;
	private mappingChars = 0;
	private readonly byPlaceholder = new Map<string, RedactionMapping>();
	private readonly byValue = new Map<string, RedactionMapping>();

	constructor(secretKey?: Buffer) {
		super();
		this.secretKey = secretKey ?? randomBytes(32);
	}

	makePlaceholder(kind: string, value: string, source?: string): string {
		const cached = this.byValue.get(value);
		if (cached && cached.kind === kind) {
			this.remember(cached.placeholder, value, kind, source);
			return cached.placeholder;
		}

		const hmac = createHmac("sha256", this.secretKey);
		hmac.update(kind);
		hmac.update("\0");
		hmac.update(value);
		const tag = encodeBase32Lower(hmac.digest(), 8);
		const placeholder = `{{${kind}_${tag}}}`;

		// Keep bounded LRU order
		this.remember(placeholder, value, kind, source);
		return placeholder;
	}

	private remember(placeholder: string, value: string, kind: string, source?: string): void {
		if (value.length > MAX_MAPPING_CHARS) throw mappingBudgetExceeded();
		const old = this.byPlaceholder.get(placeholder);
		if (old) {
			if (old.value !== value) throw new Error("Redaction placeholder collision");
			this.mappingChars -= old.value.length;
			this.byPlaceholder.delete(placeholder);
		}
		const mapping = { placeholder, value, kind, source };
		this.byPlaceholder.set(placeholder, mapping);
		this.mappingChars += value.length;
		this.byValue.set(value, mapping);
		while (
			this.byPlaceholder.size > REDACTION_LIMITS.maxKnownValues ||
			this.mappingChars > MAX_MAPPING_CHARS
		) {
			const oldest = this.byPlaceholder.values().next().value;
			if (!oldest) break;
			this.byPlaceholder.delete(oldest.placeholder);
			this.mappingChars -= oldest.value.length;
			if (this.byValue.get(oldest.value) === oldest) this.byValue.delete(oldest.value);
		}
	}

	lookupOriginal(placeholder: string): string | undefined {
		return this.byPlaceholder.get(placeholder)?.value;
	}

	private isRuleEnabled(rule: BuiltinRule, config: RedactionSettings): boolean {
		if (rule.category === "secret") return config.secrets;
		if (!config.personal) return false;
		if (PERSONAL_REDACTION_KINDS.includes(rule.category)) {
			return config.personalKinds[rule.category] !== false;
		}
		return true;
	}

	/** Mask sensitive values inside a single string according to `config`. */
	maskText(text: string, config: RedactionSettings): { text: string; hits: RedactionHit[] } {
		if (!text || !config.enabled) return { text, hits: [] };

		const allowSet = new Set(config.allow.map((a) => a.trim().toLowerCase()).filter(Boolean));
		const spans: MatchSpan[] = [];

		const activeRules: BuiltinRule[] = BUILTIN_REDACTION_RULES.filter((r) =>
			this.isRuleEnabled(r, config),
		);
		if (config.secrets && config.rules.length > 0) {
			for (const custom of config.rules) {
				const compiled = compileCustomRule(custom);
				if (compiled) activeRules.push(compiled);
			}
		}

		for (const rule of activeRules) {
			const re = new RegExp(
				rule.pattern.source,
				rule.pattern.flags.includes("d") ? rule.pattern.flags : `${rule.pattern.flags}d`,
			);
			for (const match of text.matchAll(re)) {
				if (match.index === undefined) continue;
				if (match[0].length === 0) continue;
				let value = match[0];
				let start = match.index;
				let end = start + value.length;

				// match.length counts every declared group, even when an optional group did not match.
				const group =
					rule.captureGroup === "firstOrWhole" ? (match.length > 1 ? 1 : 0) : rule.captureGroup;
				if (group) {
					const captured = match[group];
					const indices = match.indices?.[group];
					if (!captured || !indices) continue;
					[start, end] = indices;
					value = captured;
				}
				if (spans.length >= MAX_MATCHES) throw new Error("Redaction match budget exceeded");

				if (touchesBoundChar(text, start, end, rule.boundChars)) continue;
				if (value.startsWith("{{") && value.endsWith("}}")) continue;
				if (allowSet.has(value.toLowerCase())) continue;
				if (rule.validate && !rule.validate(value, text, start, end)) continue;

				spans.push({ start, end, kind: rule.kind, value, source: rule.customKey ?? rule.category });
			}
		}

		// User custom words (TERM)
		if (config.words.length > 0) {
			const flags = config.wordsAnyCase ? "gi" : "g";
			for (const word of config.words) {
				const trimmed = word.trim();
				if (trimmed.length < 2) continue;
				const re = new RegExp(escapeRegExp(trimmed), flags);
				for (const match of text.matchAll(re)) {
					if (match.index === undefined) continue;
					const start = match.index;
					const end = start + match[0].length;
					if (config.wordsWhole) {
						const prev = start > 0 ? (text[start - 1] ?? "") : "";
						const next = end < text.length ? (text[end] ?? "") : "";
						if ((prev && isWordBoundaryChar(prev)) || (next && isWordBoundaryChar(next))) {
							continue;
						}
					}
					if (allowSet.has(match[0].toLowerCase())) continue;
					if (spans.length >= MAX_MATCHES) throw new Error("Redaction match budget exceeded");
					spans.push({ start, end, kind: "TERM", value: match[0] });
				}
			}
		}

		// Remembered values may lack their original markers. Only reapply a still-active source,
		// not a different user rule or builtin that happens to have the same display kind.
		if (activeRules.length && this.byPlaceholder.size) {
			const activeSources = new Set(activeRules.map((rule) => rule.customKey ?? rule.category));
			for (const { value: knownValue, kind, source } of this.byPlaceholder.values()) {
				if (!source || !activeSources.has(source) || knownValue.length < MIN_KNOWN_LENGTH) continue;
				if (allowSet.has(knownValue.toLowerCase())) continue;
				let idx = text.indexOf(knownValue);
				while (idx !== -1) {
					if (spans.length >= MAX_MATCHES) throw new Error("Redaction match budget exceeded");
					spans.push({
						start: idx,
						end: idx + knownValue.length,
						kind,
						value: knownValue,
						source,
					});
					idx = text.indexOf(knownValue, idx + knownValue.length);
				}
			}
		}

		if (spans.length === 0) return { text, hits: [] };

		// Resolve overlapping spans: prefer earlier start, then longer match.
		spans.sort((a, b) => a.start - b.start || b.end - a.end);
		const chosen: MatchSpan[] = [];
		let cursor = 0;
		for (const span of spans) {
			if (span.start < cursor) continue;
			chosen.push(span);
			cursor = span.end;
		}

		const hits: RedactionHit[] = [];
		let out = "";
		let pos = 0;
		for (const span of chosen) {
			out += text.slice(pos, span.start);
			const placeholder = this.makePlaceholder(span.kind, span.value, span.source);
			out += placeholder;
			hits.push({
				kind: span.kind,
				placeholder,
				length: span.value.length,
				preview: buildPreview(span.value),
			});
			pos = span.end;
		}
		out += text.slice(pos);

		return { text: out, hits };
	}

	/** Recursively mask all string values inside a JSON-compatible payload (e.g., history / tool args). */
	maskValue<T>(
		value: T,
		config: RedactionSettings,
		protocol = false,
	): { value: T; hits: RedactionHit[] } {
		if (!config.enabled || value == null) return { value, hits: [] };
		const hits: RedactionHit[] = [];
		const masked = mapRedactionValue(
			value,
			(text) => {
				const result = this.maskText(text, config);
				if (hits.length + result.hits.length > MAX_MATCHES)
					throw new Error("Redaction match budget exceeded");
				hits.push(...result.hits);
				return result.text;
			},
			protocol,
		);
		// Never emit placeholders whose map was evicted while preparing this same request.
		if (hits.some((hit) => !this.byPlaceholder.has(hit.placeholder))) throw mappingBudgetExceeded();
		return { value: masked, hits };
	}

	/** A bounded copy; never log or persist this in-memory restoration material. */
	exportSnapshot(): RedactionSnapshot {
		return { key: new Uint8Array(this.secretKey), mappings: this.exportMappings() };
	}

	exportMappings(hits?: readonly RedactionHit[]): RedactionMapping[] {
		const requested = hits && new Set(hits.map((hit) => hit.placeholder));
		const mappings: RedactionMapping[] = [];
		for (const mapping of this.byPlaceholder.values()) {
			if (!requested || requested.has(mapping.placeholder)) mappings.push({ ...mapping });
		}
		return mappings;
	}

	/** Merge a completed task, rather than overwriting another task's remembered values. */
	importMappings(mappings: readonly RedactionMapping[]): void {
		if (mappings.length > REDACTION_LIMITS.maxKnownValues) throw mappingBudgetExceeded();
		for (const entry of mappings) {
			if (typeof entry.value !== "string" || !/^[A-Z][A-Z0-9_]{0,23}$/.test(entry.kind))
				throw new Error("Invalid redaction mapping");
			this.remember(entry.placeholder, entry.value, entry.kind, entry.source);
		}
	}
}

let sharedEngine: RedactionEngine | null = null;

export function getSharedRedactionEngine(): RedactionEngine {
	sharedEngine ??= new RedactionEngine();
	return sharedEngine;
}

export function resetSharedRedactionEngineForTests(): void {
	sharedEngine = null;
}

export function maskWithSharedEngine(
	text: string,
	config: RedactionSettings,
): { text: string; masked: string; restored: string; hits: RedactionHit[] } {
	const engine = new RedactionEngine();
	const { text: masked, hits } = engine.maskText(text, config);
	const { text: restored } = engine.restoreText(masked);
	return { text, masked, restored, hits };
}
