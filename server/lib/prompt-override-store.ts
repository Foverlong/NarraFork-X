/**
 * System-prompt overrides that a plugin may manage: replace / prepend / append, plus section
 * suppression.
 *
 * ## Why this exists
 *
 * A plugin's only prompt channels used to be *additive*: `behavior_rules_set` appends one block to
 * a single narrator's behaviour page, and the global instruction file is appended as
 * `## Global Instructions` to every prompt. Neither can take a baseline section away, and neither
 * can replace the prompt body. That gap is what the dsh-purge-style "takeover" plugins need, and it
 * is why this store exists.
 *
 * ## Shape
 *
 * One record per scope:
 *
 *   - `session` — `target` is a narrator id; highest precedence;
 *   - `model` — `target` is a model id; applies to every narrator running that model;
 *   - `global` — one record, no target; lowest precedence.
 *
 * Exactly one record takes effect (they do not stack): the most specific one that matches. That
 * keeps "what prompt is in force" answerable, which stacking three parts would not.
 *
 * ## Storage
 *
 * `<NARRAFORK_HOME>/prompt-overrides.json`, written atomically (same-directory temp + rename) so a
 * crash can never leave a truncated file behind. The file is deliberately text rather than a table:
 * it is small, it must survive a `db:generate` cycle untouched, an operator can edit it by hand,
 * and a broken file is recoverable with the backup this module leaves next to it.
 *
 * A malformed file is treated as empty for reading and preserved as `prompt-overrides.corrupt-<ts>`
 * before the next write, so the bad bytes stay available for inspection instead of being silently
 * overwritten.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "./logger";
import { getNarraforkPath } from "./narrafork-home";

export const PROMPT_OVERRIDE_SCOPES = ["session", "model", "global"] as const;
export const PROMPT_OVERRIDE_MODES = ["replace", "prepend", "append"] as const;

/**
 * Prompt parts a plugin may suppress, using the keys `buildEffectiveSystemPrompt` appends under.
 *
 * `contract` covers the host's own behavioural contract sections (host context updates, file
 * references, tool-use rules). It is in the list because the whole point of the takeover surface is
 * that a complete ruleset can replace the baseline, but it is the most dangerous entry: suppressing
 * it removes the instructions that explain the tool protocol to the model.
 */
export const PROMPT_OVERRIDE_SUPPRESS_KEYS = [
	"workspace",
	"devices",
	"instructions.project",
	"instructions.global",
	"language",
	"mode",
	"skills",
	"models",
	"runtime",
	"contract",
] as const;

/** Same ceiling the global instruction file uses; far below the 200 KB read cap. */
export const MAX_PROMPT_OVERRIDE_CHARS = 60_000;

export type PromptOverrideScope = (typeof PROMPT_OVERRIDE_SCOPES)[number];
export type PromptOverrideMode = (typeof PROMPT_OVERRIDE_MODES)[number];
export type PromptOverrideSuppressKey = (typeof PROMPT_OVERRIDE_SUPPRESS_KEYS)[number];

export interface PromptOverrideRecord {
	scope: PromptOverrideScope;
	/** Narrator id for `session`, model id for `model`, `null` for `global`. */
	target: string | null;
	mode: PromptOverrideMode;
	text: string;
	suppress: PromptOverrideSuppressKey[];
	updatedAt: string;
	/** Who wrote it: a plugin id, an admin user id, or `"manual"` for hand edits. */
	updatedBy: string;
}

export interface ResolvedPromptOverride {
	record: PromptOverrideRecord;
	/** Which scope won, so callers can report it without re-deriving the precedence. */
	source: PromptOverrideScope;
}

interface StoreFile {
	version: 1;
	overrides: PromptOverrideRecord[];
}

const STORE_VERSION = 1;

let cachedSignature: string | null = null;
let cachedRecords: PromptOverrideRecord[] = [];

export function promptOverrideFilePath(): string {
	return getNarraforkPath("prompt-overrides.json");
}

function signatureOf(path: string): string {
	try {
		const stats = statSync(path);
		return `${stats.mtimeMs}:${stats.size}`;
	} catch {
		return "missing";
	}
}

function normalizeRecord(raw: unknown): PromptOverrideRecord | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const value = raw as Record<string, unknown>;
	const scope = value.scope;
	if (typeof scope !== "string" || !(PROMPT_OVERRIDE_SCOPES as readonly string[]).includes(scope))
		return null;
	const mode = value.mode;
	if (typeof mode !== "string" || !(PROMPT_OVERRIDE_MODES as readonly string[]).includes(mode))
		return null;
	if (typeof value.text !== "string" || value.text.length === 0) return null;
	if (value.text.length > MAX_PROMPT_OVERRIDE_CHARS) return null;
	const target = typeof value.target === "string" && value.target.length > 0 ? value.target : null;
	if (scope !== "global" && target === null) return null;
	const suppress = Array.isArray(value.suppress)
		? value.suppress.filter(
				(entry): entry is PromptOverrideSuppressKey =>
					typeof entry === "string" &&
					(PROMPT_OVERRIDE_SUPPRESS_KEYS as readonly string[]).includes(entry),
			)
		: [];
	return {
		scope: scope as PromptOverrideScope,
		target: scope === "global" ? null : target,
		mode: mode as PromptOverrideMode,
		text: value.text,
		suppress: [...new Set(suppress)],
		updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString(),
		updatedBy: typeof value.updatedBy === "string" && value.updatedBy ? value.updatedBy : "unknown",
	};
}

/** Every record, with a broken file reported once per change and treated as empty. */
export function readPromptOverrides(): PromptOverrideRecord[] {
	const path = promptOverrideFilePath();
	const signature = signatureOf(path);
	if (signature === cachedSignature) return cachedRecords;
	cachedSignature = signature;
	if (!existsSync(path)) {
		cachedRecords = [];
		return cachedRecords;
	}
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const rawOverrides =
			parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Partial<StoreFile>).overrides
				: null;
		const records = Array.isArray(rawOverrides)
			? rawOverrides
					.map(normalizeRecord)
					.filter((record): record is PromptOverrideRecord => !!record)
			: [];
		cachedRecords = records;
		if (records.length !== (Array.isArray(rawOverrides) ? rawOverrides.length : 0))
			logger.warn(`prompt-overrides: ignored malformed records in ${path}`, {
				code: "prompt_overrides_malformed",
			});
	} catch (error) {
		cachedRecords = [];
		logger.warn(
			`prompt-overrides: cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`,
			{ code: "prompt_overrides_unreadable" },
		);
	}
	return cachedRecords;
}

function writeStore(records: PromptOverrideRecord[]): void {
	const path = promptOverrideFilePath();
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) {
		try {
			JSON.parse(readFileSync(path, "utf8"));
		} catch {
			// Preserve the unreadable bytes instead of overwriting the only copy.
			const backup = `${path}.corrupt-${Date.now()}`;
			renameSync(path, backup);
			logger.warn(`prompt-overrides: kept malformed file as ${backup}`, {
				code: "prompt_overrides_quarantined",
			});
		}
	}
	const payload: StoreFile = { version: STORE_VERSION, overrides: records };
	const temp = `${path}.${process.pid}-${Date.now()}.tmp`;
	writeFileSync(temp, `${JSON.stringify(payload, null, "\t")}\n`, "utf8");
	renameSync(temp, path);
	cachedSignature = signatureOf(path);
	cachedRecords = records;
}

/** Insert or replace the record for this scope/target; `global` replaces the single global record. */
export function setPromptOverride(record: PromptOverrideRecord): PromptOverrideRecord {
	const key = record.scope === "global" ? "global" : `${record.scope}:${record.target}`;
	const next = readPromptOverrides().filter(
		(existing) =>
			(existing.scope === "global" ? "global" : `${existing.scope}:${existing.target}`) !== key,
	);
	next.push(record);
	writeStore(next);
	return record;
}

/** Remove one scope/target record; returns whether anything was removed. */
export function clearPromptOverride(scope: PromptOverrideScope, target: string | null): boolean {
	const key = scope === "global" ? "global" : `${scope}:${target}`;
	const records = readPromptOverrides();
	const next = records.filter(
		(existing) =>
			(existing.scope === "global" ? "global" : `${existing.scope}:${existing.target}`) !== key,
	);
	if (next.length === records.length) return false;
	writeStore(next);
	return true;
}

/**
 * The record in force for one narrator, most specific first: session → model → global.
 *
 * `null` means "the host's own prompt is untouched", which is also what a caller must pass to
 * `buildEffectiveSystemPrompt` to keep the previous behaviour exactly.
 */
export function resolvePromptOverride(input: {
	narratorId?: string | null;
	modelId?: string | null;
}): ResolvedPromptOverride | null {
	const records = readPromptOverrides();
	if (records.length === 0) return null;
	const matching = (scope: PromptOverrideScope, target: string | null | undefined) =>
		target
			? records.find((record) => record.scope === scope && record.target === target)
			: undefined;
	const session = matching("session", input.narratorId);
	if (session) return { record: session, source: "session" };
	const model = matching("model", input.modelId);
	if (model) return { record: model, source: "model" };
	const global = records.find((record) => record.scope === "global");
	if (global) return { record: global, source: "global" };
	return null;
}

/** Test hook: drop the mtime cache so a rewritten file is observed immediately. */
export function invalidatePromptOverrideCache(): void {
	cachedSignature = null;
	cachedRecords = [];
}
