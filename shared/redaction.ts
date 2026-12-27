/**
 * Shared types, constants, and validation for the Magpie-style privacy redaction subsystem.
 */

export const PERSONAL_REDACTION_KINDS = ["EMAIL", "PHONE", "ID_CARD", "BANK_CARD"] as const;
export type PersonalRedactionKind = (typeof PERSONAL_REDACTION_KINDS)[number];

export const REDACTION_LIMITS = {
	maxRules: 32,
	maxKindLength: 24,
	minPrefixLength: 3,
	maxPrefixLength: 64,
	maxRegexLength: 300,
	maxWords: 200,
	maxWordLength: 128,
	maxAllow: 200,
	maxAllowLength: 256,
	maxKnownValues: 10_000,
	maxMappingChars: 4 * 1024 * 1024,
	maxTestTextLength: 64_000,
} as const;

export interface RedactionRule {
	kind: string;
	prefix?: string;
	/** Mask capture 1 when declared (skip absent/empty captures), otherwise the whole match. */
	regex?: string;
}

export interface RedactionSettings {
	enabled: boolean;
	secrets: boolean;
	personal: boolean;
	personalKinds: Record<PersonalRedactionKind, boolean>;
	words: string[];
	wordsAnyCase: boolean;
	wordsWhole: boolean;
	rules: RedactionRule[];
	allow: string[];
}

export interface RedactionHit {
	kind: string;
	placeholder: string;
	length: number;
	preview: string;
}

export const DEFAULT_REDACTION_SETTINGS: RedactionSettings = {
	enabled: false,
	secrets: true,
	personal: false,
	personalKinds: {
		EMAIL: true,
		PHONE: true,
		ID_CARD: true,
		BANK_CARD: true,
	},
	words: [],
	wordsAnyCase: false,
	wordsWhole: true,
	rules: [],
	allow: [],
};

/** Normalize a custom rule kind into `[A-Z][A-Z0-9_]*` (at most 24 chars), matching Magpie's `RuleKind`. */
export function normalizeRedactionRuleKind(kind: string): string {
	let cleaned = "";
	for (const ch of kind.trim().toUpperCase()) {
		if ((ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_") {
			cleaned += ch;
		} else if (ch === " " || ch === "-" || ch === ".") {
			cleaned += "_";
		}
	}
	cleaned = cleaned.replace(/^_+|_+$/g, "");
	if (!cleaned) return "CUSTOM";
	if (cleaned[0] < "A" || cleaned[0] > "Z") {
		cleaned = `CUSTOM_${cleaned}`;
	}
	if (cleaned.length > REDACTION_LIMITS.maxKindLength) {
		cleaned = cleaned.slice(0, REDACTION_LIMITS.maxKindLength).replace(/_+$/g, "");
	}
	return cleaned || "CUSTOM";
}

const PREFIX_TAIL_REGEX = "[A-Za-z0-9_\\-]{8,}";

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileRedactionRuleRegex(rule: RedactionRule): RegExp {
	const prefix = rule.prefix?.trim() ?? "";
	const regex = rule.regex?.trim() ?? "";
	if (prefix) {
		return new RegExp(`${escapeRegExp(prefix)}${PREFIX_TAIL_REGEX}`, "g");
	}
	return new RegExp(regex, "g");
}

/** Validate and normalize custom redaction rules (throws descriptive Error on invalid pattern). */
export function validateRedactionRules(input: readonly RedactionRule[]): RedactionRule[] {
	const out: RedactionRule[] = [];
	const seen = new Set<string>();
	for (const raw of input) {
		const prefix = (raw.prefix ?? "").trim();
		const regex = (raw.regex ?? "").trim();
		if (!prefix && !regex) continue;
		const kind = normalizeRedactionRuleKind(raw.kind ?? "");
		if (prefix && regex) {
			throw new Error(`Redaction rule ${kind} cannot specify both prefix and regex`);
		}
		if (
			prefix &&
			(prefix.length < REDACTION_LIMITS.minPrefixLength ||
				prefix.length > REDACTION_LIMITS.maxPrefixLength)
		) {
			throw new Error(
				`Redaction rule ${kind} prefix must be ${REDACTION_LIMITS.minPrefixLength}-${REDACTION_LIMITS.maxPrefixLength} characters`,
			);
		}
		if (regex.length > REDACTION_LIMITS.maxRegexLength) {
			throw new Error(
				`Redaction rule ${kind} regex must be at most ${REDACTION_LIMITS.maxRegexLength} characters`,
			);
		}
		try {
			// Syntax only. Executing a user regex (even on an empty string) belongs in a worker.
			compileRedactionRuleRegex({ kind, prefix, regex });
		} catch (err) {
			throw new Error(
				`Redaction rule ${kind} has invalid regex: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		const normalized: RedactionRule = prefix ? { kind, prefix } : { kind, regex };
		const dedupeKey = `${normalized.kind}\0${normalized.prefix ?? ""}\0${normalized.regex ?? ""}`;
		if (!seen.has(dedupeKey)) {
			seen.add(dedupeKey);
			out.push(normalized);
		}
	}
	if (out.length > REDACTION_LIMITS.maxRules) {
		throw new Error(`At most ${REDACTION_LIMITS.maxRules} redaction rules are allowed`);
	}
	return out;
}

export function normalizeRedactionStringList(
	values: readonly string[],
	maxCount: number,
	maxLength: number,
	label: string,
): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of values) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		if (trimmed.length > maxLength) {
			throw new Error(`${label} entry exceeds ${maxLength} characters`);
		}
		seen.add(key);
		out.push(trimmed);
	}
	if (out.length > maxCount) {
		throw new Error(`At most ${maxCount} ${label} entries are allowed`);
	}
	return out;
}

export function normalizeRedactionSettings(
	input: Partial<RedactionSettings> | undefined,
): RedactionSettings {
	const base = DEFAULT_REDACTION_SETTINGS;
	if (!input) {
		return {
			...base,
			personalKinds: { ...base.personalKinds },
			words: [],
			rules: [],
			allow: [],
		};
	}
	const personalKinds: Record<PersonalRedactionKind, boolean> = { ...base.personalKinds };
	if (input.personalKinds && typeof input.personalKinds === "object") {
		for (const kind of PERSONAL_REDACTION_KINDS) {
			if (typeof input.personalKinds[kind] === "boolean") {
				personalKinds[kind] = input.personalKinds[kind];
			}
		}
	}
	return {
		enabled: typeof input.enabled === "boolean" ? input.enabled : base.enabled,
		secrets: typeof input.secrets === "boolean" ? input.secrets : base.secrets,
		personal: typeof input.personal === "boolean" ? input.personal : base.personal,
		personalKinds,
		words: Array.isArray(input.words)
			? normalizeRedactionStringList(
					input.words.filter((v): v is string => typeof v === "string"),
					REDACTION_LIMITS.maxWords,
					REDACTION_LIMITS.maxWordLength,
					"words",
				)
			: [],
		wordsAnyCase: typeof input.wordsAnyCase === "boolean" ? input.wordsAnyCase : base.wordsAnyCase,
		wordsWhole: typeof input.wordsWhole === "boolean" ? input.wordsWhole : base.wordsWhole,
		rules: Array.isArray(input.rules) ? validateRedactionRules(input.rules) : [],
		allow: Array.isArray(input.allow)
			? normalizeRedactionStringList(
					input.allow.filter((v): v is string => typeof v === "string"),
					REDACTION_LIMITS.maxAllow,
					REDACTION_LIMITS.maxAllowLength,
					"allow",
				)
			: [],
	};
}
