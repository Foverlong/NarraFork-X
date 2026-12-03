/**
 * Validation and reporting for {@link "./prompt-overrides"}' store.
 *
 * The store owns the file and the precedence rule; this module owns what a caller is allowed to
 * write and what an operator sees. Keeping them apart matters because the file is also editable by
 * hand (`updatedBy: "manual"`), and hand edits must not be rejected by rules that only exist to
 * protect the API surface.
 */

import { ValidationError } from "../lib/errors";
import {
	clearPromptOverride,
	MAX_PROMPT_OVERRIDE_CHARS,
	PROMPT_OVERRIDE_MODES,
	PROMPT_OVERRIDE_SCOPES,
	PROMPT_OVERRIDE_SUPPRESS_KEYS,
	type PromptOverrideMode,
	type PromptOverrideRecord,
	type PromptOverrideScope,
	type PromptOverrideSuppressKey,
	promptOverrideFilePath,
	readPromptOverrides,
	resolvePromptOverride,
	setPromptOverride,
} from "../lib/prompt-override-store";

export interface PromptOverrideInput {
	scope: PromptOverrideScope;
	target?: string | null;
	mode: PromptOverrideMode;
	text: string;
	suppress?: readonly string[];
}

export interface PromptOverrideView {
	scope: PromptOverrideScope;
	target: string | null;
	mode: PromptOverrideMode;
	chars: number;
	suppress: PromptOverrideSuppressKey[];
	updatedAt: string;
	updatedBy: string;
	/** First line of the text, so a list view never carries 60 KB of prompt per row. */
	preview: string;
}

function requireScope(scope: unknown): PromptOverrideScope {
	if (typeof scope !== "string" || !(PROMPT_OVERRIDE_SCOPES as readonly string[]).includes(scope))
		throw new ValidationError(
			`scope must be one of: ${PROMPT_OVERRIDE_SCOPES.join(", ")}`,
			"PROMPT_OVERRIDE_SCOPE_INVALID",
		);
	return scope as PromptOverrideScope;
}

function requireMode(mode: unknown): PromptOverrideMode {
	if (typeof mode !== "string" || !(PROMPT_OVERRIDE_MODES as readonly string[]).includes(mode))
		throw new ValidationError(
			`mode must be one of: ${PROMPT_OVERRIDE_MODES.join(", ")}`,
			"PROMPT_OVERRIDE_MODE_INVALID",
		);
	return mode as PromptOverrideMode;
}

function normalizeTarget(scope: PromptOverrideScope, target: unknown): string | null {
	if (scope === "global") return null;
	if (typeof target !== "string" || target.trim().length === 0)
		throw new ValidationError(
			`scope "${scope}" requires a target`,
			"PROMPT_OVERRIDE_TARGET_REQUIRED",
		);
	return target.trim();
}

function normalizeSuppress(suppress: unknown): PromptOverrideSuppressKey[] {
	if (suppress === undefined || suppress === null) return [];
	if (!Array.isArray(suppress))
		throw new ValidationError("suppress must be an array", "PROMPT_OVERRIDE_SUPPRESS_INVALID");
	const unknown = suppress.filter(
		(entry) =>
			typeof entry !== "string" ||
			!(PROMPT_OVERRIDE_SUPPRESS_KEYS as readonly string[]).includes(entry),
	);
	// Reject instead of dropping: a silently ignored key reads as "suppression did not work".
	if (unknown.length > 0)
		throw new ValidationError(
			`unknown suppress keys: ${unknown.map((entry) => JSON.stringify(entry)).join(", ")}; ` +
				`allowed: ${PROMPT_OVERRIDE_SUPPRESS_KEYS.join(", ")}`,
			"PROMPT_OVERRIDE_SUPPRESS_UNKNOWN",
		);
	return [...new Set(suppress as PromptOverrideSuppressKey[])];
}

/** Write one record; `actor` is a plugin id or an admin user id, stored for the audit trail. */
export function savePromptOverride(
	input: PromptOverrideInput,
	actor: string,
): PromptOverrideRecord {
	const scope = requireScope(input.scope);
	const mode = requireMode(input.mode);
	const target = normalizeTarget(scope, input.target);
	const text = typeof input.text === "string" ? input.text.trim() : "";
	if (text.length === 0)
		throw new ValidationError("text must not be empty", "PROMPT_OVERRIDE_TEXT_REQUIRED");
	if (text.length > MAX_PROMPT_OVERRIDE_CHARS)
		throw new ValidationError(
			`text is ${text.length} characters, over the ${MAX_PROMPT_OVERRIDE_CHARS} limit`,
			"PROMPT_OVERRIDE_TEXT_TOO_LARGE",
		);
	return setPromptOverride({
		scope,
		target,
		mode,
		text,
		suppress: normalizeSuppress(input.suppress),
		updatedAt: new Date().toISOString(),
		updatedBy: actor,
	});
}

export function removePromptOverride(
	scope: unknown,
	target?: unknown,
): { removed: boolean; scope: PromptOverrideScope; target: string | null } {
	const resolvedScope = requireScope(scope);
	const resolvedTarget = normalizeTarget(resolvedScope, target);
	return {
		removed: clearPromptOverride(resolvedScope, resolvedTarget),
		scope: resolvedScope,
		target: resolvedTarget,
	};
}

export function viewOf(record: PromptOverrideRecord): PromptOverrideView {
	const firstLine = record.text.split("\n").find((line) => line.trim().length > 0) ?? "";
	return {
		scope: record.scope,
		target: record.target,
		mode: record.mode,
		chars: record.text.length,
		suppress: record.suppress,
		updatedAt: record.updatedAt,
		updatedBy: record.updatedBy,
		preview: firstLine.slice(0, 160),
	};
}

/** Everything an operator needs to answer "what is in force right now". */
export function describePromptOverrides(): {
	file: string;
	count: number;
	overrides: PromptOverrideView[];
} {
	const records = readPromptOverrides();
	return {
		file: promptOverrideFilePath(),
		count: records.length,
		overrides: records.map(viewOf),
	};
}

export { resolvePromptOverride };
