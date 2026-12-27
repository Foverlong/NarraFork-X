/**
 * Core redaction rules ported from `yetone/magpie/internal/redact`:
 * - Secrets: PEM private keys, API keys (OpenAI/Anthropic/GitHub/Google/Slack/Stripe/AWS/HuggingFace/Cloudflare/etc.),
 *   JWT/tokens, URL user:password, env/config assignments, Authorization/Cookie headers, CJK password/key phrases.
 * - Personal data: email (excluding placeholder domains), Chinese mobile phone, Chinese 18-digit ID card (with checksum),
 *   bank card (with Luhn validation).
 */

import {
	compileRedactionRuleRegex,
	normalizeRedactionRuleKind,
	type PersonalRedactionKind,
	type RedactionRule,
} from "@shared/redaction";

export interface BuiltinRule {
	kind: string;
	category: "secret" | PersonalRedactionKind;
	pattern: RegExp;
	/** Custom rules need a distinct identity even if their display kind matches a builtin. */
	customKey?: string;
	/** A declared but unmatched or empty capture never falls back to the full match. */
	captureGroup?: number | "firstOrWhole";
	/** Optional boundary characters that must NOT touch the match on either side. */
	boundChars?: string;
	/** Optional predicate verifying whether the matched value is a real secret/PII. */
	validate?: (value: string, fullText: string, start: number, end: number) => boolean;
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_CH = `${ALNUM}_-`;
const EMAIL_BOUND = `${ALNUM}_%+-`;

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
	"example.com",
	"example.org",
	"example.net",
	"test.com",
	"localhost",
	"invalid",
]);

const VARIABLE_WORDS = new Set([
	"null",
	"none",
	"true",
	"false",
	"undefined",
	"changeme",
	"your_api_key",
	"your-api-key",
	"placeholder",
	"redacted",
	"dummy",
	"test",
	"sample",
	"example",
	"password",
	"secret",
	"token",
]);

function isLikelyVariableOrPlaceholder(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) return true;
	if (trimmed.startsWith("{{") && trimmed.endsWith("}}")) return true;
	if (trimmed.startsWith("${") && trimmed.endsWith("}")) return true;
	if (trimmed.startsWith("<") && trimmed.endsWith(">")) return true;
	if (/^[*xX._-]+$/.test(trimmed)) return true;
	if (VARIABLE_WORDS.has(trimmed.toLowerCase())) return true;
	return false;
}

function hasLetterAndDigitOrMixed(value: string): boolean {
	if (isLikelyVariableOrPlaceholder(value)) return false;
	if (/^(?:[A-Z_]+|[a-z_]+)$/.test(value)) return false;
	return value.length >= 8;
}

function notASlug(value: string): boolean {
	if (isLikelyVariableOrPlaceholder(value)) return false;
	return /[0-9]/.test(value) && /[A-Za-z]/.test(value);
}

function luhnCheck(raw: string): boolean {
	const digits = raw.replace(/\D/g, "");
	if (digits.length < 13 || digits.length > 19) return false;
	let sum = 0;
	let doubleNext = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let d = digits.charCodeAt(i) - 48;
		if (d < 0 || d > 9) return false;
		if (doubleNext) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
		doubleNext = !doubleNext;
	}
	return sum % 10 === 0;
}

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const ID_CHECK_CHARS = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"] as const;

function chineseIdCheck(id: string): boolean {
	if (id.length !== 18) return false;
	const month = Number.parseInt(id.slice(10, 12), 10);
	const day = Number.parseInt(id.slice(12, 14), 10);
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	let sum = 0;
	for (let i = 0; i < 17; i++) {
		const code = id.charCodeAt(i) - 48;
		if (code < 0 || code > 9) return false;
		sum += code * (ID_WEIGHTS[i] ?? 0);
	}
	const expected = ID_CHECK_CHARS[sum % 11];
	return id[17]?.toUpperCase() === expected;
}

function realEmailCheck(value: string): boolean {
	const atIdx = value.lastIndexOf("@");
	if (atIdx <= 0) return false;
	const domain = value.slice(atIdx + 1).toLowerCase();
	if (PLACEHOLDER_EMAIL_DOMAINS.has(domain)) return false;
	if (domain.endsWith(".example") || domain.endsWith(".invalid") || domain.endsWith(".test")) {
		return false;
	}
	return true;
}

function phoneContextCheck(_value: string, fullText: string, start: number): boolean {
	const prefix = fullText.slice(Math.max(0, start - 12), start).toLowerCase();
	// Avoid version numbers or timestamps like `v1.13800138000` or `id: 13800138000`
	if (/(?:version|v\d+\.|timestamp|ts)[:= ]*$/i.test(prefix)) return false;
	return true;
}

const SECRET_FIELD_NAMES =
	"password|passwd|pwd|secret|api_?key|access_?key|secret_?key|auth_?token|access_?token|refresh_?token|private_?key|client_?secret|signing_?key|encryption_?key|bearer_?token";
const SECRET_CH = "[A-Za-z0-9_\\-/+=.~!@#$%^&*]";
const QUOTE = "[\"']?";

export const BUILTIN_REDACTION_RULES: readonly BuiltinRule[] = [
	{
		kind: "PRIVATE_KEY",
		category: "secret",
		pattern:
			/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g,
		boundChars: TOKEN_CH,
		validate: notASlug,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}/g,
		boundChars: TOKEN_CH,
		validate: hasLetterAndDigitOrMixed,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /ark-[A-Za-z0-9][A-Za-z0-9_-]{15,}/g,
		boundChars: TOKEN_CH,
		validate: hasLetterAndDigitOrMixed,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern:
			/(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /AIza[0-9A-Za-z_-]{35}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /xox[abposr]-[0-9A-Za-z-]{10,}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /(?:sk|rk)_live_[0-9A-Za-z]{20,}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
		boundChars: ALNUM,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern:
			/(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /cf(?:ut|at|k|oat)_[A-Za-z0-9_-]{40,}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "API_KEY",
		category: "secret",
		pattern: /v1\.0-[A-Za-z0-9]{16,}-[A-Za-z0-9]{40,}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "TOKEN",
		category: "secret",
		pattern: /eyJhIjoi[A-Za-z0-9+/_-]{40,}={0,2}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "TOKEN",
		category: "secret",
		pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
		boundChars: TOKEN_CH,
	},
	{
		kind: "SECRET",
		category: "secret",
		pattern: /x-auth-(?:user-service-)?key["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9._-]{16,})/gi,
		captureGroup: 1,
		validate: (v) => !isLikelyVariableOrPlaceholder(v),
	},
	{
		kind: "PASSWORD",
		category: "secret",
		pattern: /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:([^\s/?#"'<>]{3,})@/g,
		captureGroup: 1,
		validate: (v) => !isLikelyVariableOrPlaceholder(v),
	},
	{
		kind: "SECRET",
		category: "secret",
		pattern: new RegExp(
			`[A-Za-z0-9_.-]*(?:${SECRET_FIELD_NAMES})[A-Za-z0-9_.-]*${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}(${SECRET_CH}{8,})`,
			"gi",
		),
		captureGroup: 1,
		validate: hasLetterAndDigitOrMixed,
	},
	{
		kind: "SECRET",
		category: "secret",
		pattern: new RegExp(
			`(?:^|[^A-Za-z0-9_.-])[A-Za-z0-9_.-]*_(?:KEY|PASS)${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}(${SECRET_CH}{8,})`,
			"g",
		),
		captureGroup: 1,
		validate: hasLetterAndDigitOrMixed,
	},
	{
		kind: "SECRET",
		category: "secret",
		pattern: /^[ \t]*(?:authorization|cookie)[ \t]*:[ \t]*(\S[^\r\n]{7,})/gim,
		captureGroup: 1,
		validate: (v) => !isLikelyVariableOrPlaceholder(v),
	},
	{
		kind: "PASSWORD",
		category: "secret",
		pattern:
			/(?:密码|口令|登录密码|支付密码|PIN码)[ \t]*(?:是|为|[:：=])[ \t]*["'“”]?([^\s"'“”，。；！？\r\n]{4,})/g,
		captureGroup: 1,
		validate: (v) => !isLikelyVariableOrPlaceholder(v),
	},
	{
		kind: "SECRET",
		category: "secret",
		pattern:
			/(?:密钥|秘钥|私钥|令牌|API密钥|访问密钥)[ \t]*(?:是|为|[:：=])[ \t]*["'“”]?([A-Za-z0-9_\-/+=.!@#$%^&*]{6,})/g,
		captureGroup: 1,
		validate: (v) => !isLikelyVariableOrPlaceholder(v),
	},
	{
		kind: "EMAIL",
		category: "EMAIL",
		pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
		boundChars: EMAIL_BOUND,
		validate: realEmailCheck,
	},
	{
		kind: "ID_CARD",
		category: "ID_CARD",
		pattern: /[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]/g,
		boundChars: ALNUM,
		validate: chineseIdCheck,
	},
	{
		kind: "PHONE",
		category: "PHONE",
		pattern: /(?:\+?86[- ]?)?1[3-9]\d{9}/g,
		boundChars: ALNUM,
		validate: phoneContextCheck,
	},
	{
		kind: "BANK_CARD",
		category: "BANK_CARD",
		pattern: /[3-6]\d{3}(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,3})?/g,
		boundChars: ALNUM,
		validate: luhnCheck,
	},
];

export function compileCustomRule(rule: RedactionRule): BuiltinRule | null {
	try {
		const pattern = compileRedactionRuleRegex(rule);
		if (pattern.test("")) return null;
		const kind = normalizeRedactionRuleKind(rule.kind);
		return {
			kind,
			category: "secret",
			customKey: `${kind}:${rule.prefix ? "prefix" : "regex"}:${pattern.source}`,
			pattern,
			captureGroup: rule.regex ? "firstOrWhole" : undefined,
		};
	} catch {
		return null;
	}
}
