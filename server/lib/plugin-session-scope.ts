/**
 * Per-narrator plugin enablement.
 *
 * ## The gap
 *
 * A plugin's switch used to be global: `desiredState` in the plugin state store decides whether the
 * runtime starts, and every narrator therefore sees the same tools and prompt channels. That is
 * wrong for plugins whose effect is conversational — a rules injector, a takeover panel, a redteam
 * persona — where the reasonable unit of consent is one conversation.
 *
 * This module adds that unit without touching the plugin lifecycle: a plugin stays installed and
 * running, and a narrator-scoped bit decides whether its Agent tools answer and whether the host
 * reports it as enabled for that narrator.
 *
 * ## Resolution
 *
 *   - `narrators[narratorId][pluginId]` — an explicit decision for that conversation;
 *   - `defaults[pluginId]` — what a new conversation starts with;
 *   - neither → enabled (an upgrade must not silently take a working plugin away).
 *
 * ## Storage
 *
 * `<NARRAFORK_HOME>/plugin-session-scope.json`, written atomically (same-directory temp + rename),
 * hand-editable, and independent of the database so `db:generate` cannot rewrite it. A malformed
 * file reads as empty and is preserved as `plugin-session-scope.corrupt-<ts>` before the next write
 * rather than being silently overwritten.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "./logger";
import { getNarraforkPath } from "./narrafork-home";

export const PLUGIN_SESSION_SCOPE_VERSION = 1;
/** Upper bound on remembered conversations; beyond it the oldest entries are dropped. */
export const MAX_PLUGIN_SESSION_SCOPE_NARRATORS = 500;
/** Upper bound on plugins remembered per conversation. */
export const MAX_PLUGIN_SESSION_SCOPE_PLUGINS = 40;
export const PLUGIN_SESSION_SCOPE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export interface PluginSessionScopeFile {
	version: number;
	/** `narrators[narratorId][pluginId] = enabled` — explicit per-conversation decisions. */
	narrators: Record<string, Record<string, boolean>>;
	/** `defaults[pluginId] = enabled` — the value a newly created conversation starts with. */
	defaults: Record<string, boolean>;
}

export type PluginSessionScopeSource = "session" | "default" | "implicit";

export interface ResolvedPluginSessionScope {
	pluginId: string;
	narratorId: string | null;
	enabled: boolean;
	source: PluginSessionScopeSource;
}

export function emptyPluginSessionScope(): PluginSessionScopeFile {
	return { version: PLUGIN_SESSION_SCOPE_VERSION, narrators: {}, defaults: {} };
}

export function pluginSessionScopeFilePath(): string {
	return getNarraforkPath("plugin-session-scope.json");
}

let cache: { mtimeMs: number; size: number; file: PluginSessionScopeFile } | null = null;

export function invalidatePluginSessionScopeCache(): void {
	cache = null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBooleans(value: unknown): Record<string, boolean> {
	if (!isRecord(value)) return {};
	const out: Record<string, boolean> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!PLUGIN_SESSION_SCOPE_ID_PATTERN.test(key)) continue;
		if (typeof entry === "boolean") out[key] = entry;
	}
	return out;
}

function parseFile(raw: string): PluginSessionScopeFile {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) return emptyPluginSessionScope();
	const narrators: Record<string, Record<string, boolean>> = {};
	if (isRecord(parsed.narrators)) {
		for (const [narratorId, plugins] of Object.entries(parsed.narrators)) {
			if (!PLUGIN_SESSION_SCOPE_ID_PATTERN.test(narratorId)) continue;
			const cleaned = readBooleans(plugins);
			if (Object.keys(cleaned).length > 0) narrators[narratorId] = cleaned;
		}
	}
	return {
		version: PLUGIN_SESSION_SCOPE_VERSION,
		narrators,
		defaults: readBooleans(parsed.defaults),
	};
}

export function readPluginSessionScope(): PluginSessionScopeFile {
	const path = pluginSessionScopeFilePath();
	let stat: { mtimeMs: number; size: number };
	try {
		const info = statSync(path);
		stat = { mtimeMs: info.mtimeMs, size: info.size };
	} catch {
		cache = null;
		return emptyPluginSessionScope();
	}
	if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.file;
	let file: PluginSessionScopeFile;
	try {
		const raw = readFileSync(path, "utf8");
		file = parseFile(raw);
	} catch (error) {
		logger.warn(
			`plugin-session-scope: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
		file = emptyPluginSessionScope();
	}
	cache = { ...stat, file };
	return file;
}

function quarantine(path: string): void {
	try {
		if (!existsSync(path)) return;
		renameSync(path, `${path}.corrupt-${Date.now()}`);
		logger.warn(`plugin-session-scope: kept malformed file as ${path}.corrupt-<ts>`);
	} catch {
		// Nothing to do: the write below still replaces the file.
	}
}

function writeFile(next: PluginSessionScopeFile): void {
	const path = pluginSessionScopeFilePath();
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) {
		try {
			readPluginSessionScope();
		} catch {
			// Unreachable: reads never throw. Kept so a future change cannot skip the quarantine.
		}
	}
	// A file we could not parse earlier is quarantined now, before it is replaced.
	if (existsSync(path) && cache === null) quarantine(path);
	const body = JSON.stringify(next, null, "\t");
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(temp, body, "utf8");
	renameSync(temp, path);
	invalidatePluginSessionScopeCache();
}

/** Drops the least recently touched conversations once the cap is exceeded. */
function bounded(file: PluginSessionScopeFile): PluginSessionScopeFile {
	const ids = Object.keys(file.narrators);
	if (ids.length <= MAX_PLUGIN_SESSION_SCOPE_NARRATORS) return file;
	const keep = new Set(ids.slice(-MAX_PLUGIN_SESSION_SCOPE_NARRATORS));
	const narrators: Record<string, Record<string, boolean>> = {};
	for (const id of ids) if (keep.has(id)) narrators[id] = file.narrators[id] ?? {};
	return { ...file, narrators };
}

export function resolvePluginSessionScope(
	pluginId: string,
	narratorId: string | null | undefined,
): ResolvedPluginSessionScope {
	const file = readPluginSessionScope();
	const id = typeof narratorId === "string" && narratorId.trim() ? narratorId.trim() : null;
	if (id) {
		const scoped = file.narrators[id]?.[pluginId];
		if (typeof scoped === "boolean") {
			return { pluginId, narratorId: id, enabled: scoped, source: "session" };
		}
	}
	const fallback = file.defaults[pluginId];
	if (typeof fallback === "boolean") {
		return { pluginId, narratorId: id, enabled: fallback, source: "default" };
	}
	return { pluginId, narratorId: id, enabled: true, source: "implicit" };
}

/** Whether a plugin's Agent tools and prompt channels answer for this conversation. */
export function isPluginEnabledInSession(
	pluginId: string,
	narratorId: string | null | undefined,
): boolean {
	return resolvePluginSessionScope(pluginId, narratorId).enabled;
}

export function setPluginSessionScope(
	pluginId: string,
	narratorId: string | null,
	enabled: boolean,
): ResolvedPluginSessionScope {
	const file = readPluginSessionScope();
	if (narratorId) {
		const existing = file.narrators[narratorId] ?? {};
		const plugins: Record<string, boolean> = { ...existing, [pluginId]: enabled };
		const keys = Object.keys(plugins);
		const trimmed =
			keys.length > MAX_PLUGIN_SESSION_SCOPE_PLUGINS
				? Object.fromEntries(
						keys
							.slice(-MAX_PLUGIN_SESSION_SCOPE_PLUGINS)
							.map((key) => [key, plugins[key] ?? false]),
					)
				: plugins;
		// Re-insert so the conversation counts as recently touched for the cap above.
		const narrators: Record<string, Record<string, boolean>> = {};
		for (const [id, value] of Object.entries(file.narrators)) {
			if (id !== narratorId) narrators[id] = value;
		}
		narrators[narratorId] = trimmed;
		writeFile(bounded({ ...file, narrators }));
	} else {
		writeFile({ ...file, defaults: { ...file.defaults, [pluginId]: enabled } });
	}
	return resolvePluginSessionScope(pluginId, narratorId);
}

export function clearPluginSessionScope(
	pluginId: string,
	narratorId: string | null,
): { cleared: boolean; resolved: ResolvedPluginSessionScope } {
	const file = readPluginSessionScope();
	if (narratorId) {
		const existing = file.narrators[narratorId];
		if (!existing || !(pluginId in existing)) {
			return { cleared: false, resolved: resolvePluginSessionScope(pluginId, narratorId) };
		}
		const plugins = { ...existing };
		delete plugins[pluginId];
		const narrators = { ...file.narrators };
		if (Object.keys(plugins).length === 0) delete narrators[narratorId];
		else narrators[narratorId] = plugins;
		writeFile({ ...file, narrators });
		return { cleared: true, resolved: resolvePluginSessionScope(pluginId, narratorId) };
	}
	if (!(pluginId in file.defaults)) {
		return { cleared: false, resolved: resolvePluginSessionScope(pluginId, null) };
	}
	const defaults = { ...file.defaults };
	delete defaults[pluginId];
	writeFile({ ...file, defaults });
	return { cleared: true, resolved: resolvePluginSessionScope(pluginId, null) };
}

/** Every explicit decision, for the admin route and diagnostics. */
export function describePluginSessionScope(): {
	file: string;
	narrators: number;
	plugins: number;
	defaults: Record<string, boolean>;
	entries: Array<{ narratorId: string; pluginId: string; enabled: boolean }>;
} {
	const file = readPluginSessionScope();
	const entries: Array<{ narratorId: string; pluginId: string; enabled: boolean }> = [];
	for (const [narratorId, plugins] of Object.entries(file.narrators)) {
		for (const [pluginId, enabled] of Object.entries(plugins)) {
			entries.push({ narratorId, pluginId, enabled });
		}
	}
	return {
		file: pluginSessionScopeFilePath(),
		narrators: Object.keys(file.narrators).length,
		plugins: entries.length,
		defaults: { ...file.defaults },
		entries,
	};
}
