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
 * file reads as empty and is preserved as `plugin-session-scope.json.corrupt-<ts>-<uuid>` before the next write
 * rather than being silently overwritten.
 */

import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	copyFileSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { ValidationError } from "./errors";
import { logger } from "./logger";
import { getNarraforkPath } from "./narrafork-home";

export const PLUGIN_SESSION_SCOPE_VERSION = 1;
/** New conversations are refused at this bound; existing decisions are never evicted. */
export const MAX_PLUGIN_SESSION_SCOPE_NARRATORS = 500;
/** Upper bound on plugins remembered per conversation. */
export const MAX_PLUGIN_SESSION_SCOPE_PLUGINS = 40;
export const PLUGIN_SESSION_SCOPE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
/** Nanoid can start with `-` or `_`; retain compatibility with existing narrator identifiers. */
export const PLUGIN_SESSION_SCOPE_NARRATOR_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$/u;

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
	return {
		version: PLUGIN_SESSION_SCOPE_VERSION,
		narrators: Object.create(null),
		defaults: Object.create(null),
	};
}

export function pluginSessionScopeFilePath(): string {
	return getNarraforkPath("plugin-session-scope.json");
}

let cache: {
	path: string;
	mtimeMs: number | null;
	size: number | null;
	file: PluginSessionScopeFile;
	status: "valid" | "missing" | "corrupt" | "unreadable";
	error?: unknown;
} | null = null;

export function invalidatePluginSessionScopeCache(): void {
	cache = null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBooleans(value: unknown, onMalformed: () => void): Record<string, boolean> {
	const out: Record<string, boolean> = Object.create(null);
	if (value === undefined) return out;
	if (!isRecord(value)) {
		onMalformed();
		return out;
	}
	for (const [key, entry] of Object.entries(value)) {
		if (!PLUGIN_SESSION_SCOPE_ID_PATTERN.test(key) || typeof entry !== "boolean") {
			onMalformed();
			continue;
		}
		out[key] = entry;
	}
	return out;
}

function parseFile(raw: string): { file: PluginSessionScopeFile; corrupt: boolean } {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) throw new Error("Expected a plugin session scope object");
	let corrupt = parsed.version !== undefined && parsed.version !== PLUGIN_SESSION_SCOPE_VERSION;
	const onMalformed = () => {
		corrupt = true;
	};
	const narrators: Record<string, Record<string, boolean>> = Object.create(null);
	if (isRecord(parsed.narrators)) {
		for (const [narratorId, plugins] of Object.entries(parsed.narrators)) {
			if (!PLUGIN_SESSION_SCOPE_NARRATOR_ID_PATTERN.test(narratorId)) {
				onMalformed();
				continue;
			}
			const cleaned = readBooleans(plugins, onMalformed);
			if (Object.keys(cleaned).length > 0) narrators[narratorId] = cleaned;
		}
	} else if (parsed.narrators !== undefined) {
		onMalformed();
	}
	const defaults = readBooleans(parsed.defaults, onMalformed);
	return {
		file: { version: PLUGIN_SESSION_SCOPE_VERSION, narrators, defaults },
		corrupt,
	};
}

export function readPluginSessionScope(): PluginSessionScopeFile {
	const path = pluginSessionScopeFilePath();
	let stat: { mtimeMs: number; size: number };
	try {
		const info = statSync(path);
		stat = { mtimeMs: info.mtimeMs, size: info.size };
	} catch (error) {
		cache = {
			path,
			mtimeMs: null,
			size: null,
			file: emptyPluginSessionScope(),
			status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
			error,
		};
		return cache.file;
	}
	if (
		cache?.path === path &&
		cache.mtimeMs === stat.mtimeMs &&
		cache.size === stat.size &&
		cache.status !== "unreadable"
	) {
		return cache.file;
	}
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		logger.warn(`plugin-session-scope: cannot read ${path}: ${String(error)}`);
		cache = { path, ...stat, file: emptyPluginSessionScope(), status: "unreadable", error };
		return cache.file;
	}
	try {
		const { file, corrupt } = parseFile(raw);
		cache = { path, ...stat, file, status: corrupt ? "corrupt" : "valid" };
	} catch (error) {
		logger.warn(`plugin-session-scope: cannot parse ${path}: ${String(error)}`);
		cache = { path, ...stat, file: emptyPluginSessionScope(), status: "corrupt" };
	}
	return cache.file;
}

function readWritablePluginSessionScope(): PluginSessionScopeFile {
	const file = readPluginSessionScope();
	// Do not construct a replacement from an empty fallback after an IO failure.
	if (cache?.status === "unreadable") throw cache.error;
	return file;
}

function quarantine(path: string): void {
	const backup = `${path}.corrupt-${Date.now()}-${randomUUID()}`;
	// Copy bytes exclusively before replacement. A backup failure must leave the source untouched.
	copyFileSync(path, backup, constants.COPYFILE_EXCL);
	logger.warn(`plugin-session-scope: kept malformed file as ${backup}`);
}

function writeFile(next: PluginSessionScopeFile): void {
	const path = pluginSessionScopeFilePath();
	mkdirSync(dirname(path), { recursive: true });
	readWritablePluginSessionScope();
	if (cache?.status === "corrupt") quarantine(path);
	const body = JSON.stringify(next, null, "\t");
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	// Exclusive creation lets cleanup remove only the temporary file owned by this write.
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, body, "utf8");
		} finally {
			closeSync(fd);
		}
		renameSync(temp, path);
	} finally {
		invalidatePluginSessionScopeCache();
		rmSync(temp, { force: true });
	}
}

export function resolvePluginSessionScope(
	pluginId: string,
	narratorId: string | null | undefined,
): ResolvedPluginSessionScope {
	const file = readPluginSessionScope();
	const id = typeof narratorId === "string" && narratorId.trim() ? narratorId.trim() : null;
	if (id && Object.hasOwn(file.narrators, id)) {
		const plugins = file.narrators[id];
		const scoped = plugins && Object.hasOwn(plugins, pluginId) ? plugins[pluginId] : undefined;
		if (typeof scoped === "boolean") {
			return { pluginId, narratorId: id, enabled: scoped, source: "session" };
		}
	}
	const fallback = Object.hasOwn(file.defaults, pluginId) ? file.defaults[pluginId] : undefined;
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
	const file = readWritablePluginSessionScope();
	if (narratorId) {
		const hasNarrator = Object.hasOwn(file.narrators, narratorId);
		if (!hasNarrator && Object.keys(file.narrators).length >= MAX_PLUGIN_SESSION_SCOPE_NARRATORS) {
			throw new ValidationError(
				`Plugin session scope is limited to ${MAX_PLUGIN_SESSION_SCOPE_NARRATORS} conversations; clear an existing decision before adding another conversation`,
				"PLUGIN_SESSION_SCOPE_LIMIT_EXCEEDED",
			);
		}
		const existing = hasNarrator
			? (file.narrators[narratorId] ?? Object.create(null))
			: Object.create(null);
		if (
			!Object.hasOwn(existing, pluginId) &&
			Object.keys(existing).length >= MAX_PLUGIN_SESSION_SCOPE_PLUGINS
		) {
			throw new ValidationError(
				`Plugin session scope is limited to ${MAX_PLUGIN_SESSION_SCOPE_PLUGINS} plugins per conversation; clear an existing decision before adding another plugin`,
				"PLUGIN_SESSION_SCOPE_LIMIT_EXCEEDED",
			);
		}
		const plugins: Record<string, boolean> = { ...existing, [pluginId]: enabled };
		const narrators = { ...file.narrators, [narratorId]: plugins };
		writeFile({ ...file, narrators });
	} else {
		writeFile({ ...file, defaults: { ...file.defaults, [pluginId]: enabled } });
	}
	return resolvePluginSessionScope(pluginId, narratorId);
}

export function clearPluginSessionScope(
	pluginId: string,
	narratorId: string | null,
): { cleared: boolean; resolved: ResolvedPluginSessionScope } {
	const file = readWritablePluginSessionScope();
	if (narratorId) {
		const existing = Object.hasOwn(file.narrators, narratorId)
			? file.narrators[narratorId]
			: undefined;
		if (!existing || !Object.hasOwn(existing, pluginId)) {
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
	if (!Object.hasOwn(file.defaults, pluginId)) {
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
