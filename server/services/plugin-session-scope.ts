/**
 * Validation and reporting for {@link "../lib/plugin-session-scope"}.
 *
 * The store owns the file and the resolution rule; this module owns what a plugin is allowed to
 * write. A plugin may only touch its own id — the caller's principal supplies it — so the surface
 * cannot be used to switch another plugin off in a conversation.
 */

import { ValidationError } from "../lib/errors";
import {
	clearPluginSessionScope,
	describePluginSessionScope,
	isPluginEnabledInSession,
	MAX_PLUGIN_SESSION_SCOPE_NARRATORS,
	MAX_PLUGIN_SESSION_SCOPE_PLUGINS,
	PLUGIN_SESSION_SCOPE_ID_PATTERN,
	PLUGIN_SESSION_SCOPE_NARRATOR_ID_PATTERN,
	pluginSessionScopeFilePath,
	type ResolvedPluginSessionScope,
	resolvePluginSessionScope,
	setPluginSessionScope,
} from "../lib/plugin-session-scope";

export interface PluginSessionScopeInput {
	narratorId?: string | null;
	enabled?: boolean;
}

function requireId(value: string, label: "pluginId" | "narratorId"): string {
	const id = value.trim();
	const pattern =
		label === "narratorId"
			? PLUGIN_SESSION_SCOPE_NARRATOR_ID_PATTERN
			: PLUGIN_SESSION_SCOPE_ID_PATTERN;
	if (!pattern.test(id)) {
		throw new ValidationError(`${label} is not a valid identifier`, "PLUGIN_SESSION_SCOPE_INVALID");
	}
	return id;
}

export function readPluginSessionScopeFor(
	pluginId: string,
	input: PluginSessionScopeInput = {},
): ResolvedPluginSessionScope & { file: string } {
	const narratorId =
		typeof input.narratorId === "string" && input.narratorId.trim()
			? requireId(input.narratorId, "narratorId")
			: null;
	return {
		...resolvePluginSessionScope(requireId(pluginId, "pluginId"), narratorId),
		file: pluginSessionScopeFilePath(),
	};
}

export function writePluginSessionScopeFor(
	pluginId: string,
	input: PluginSessionScopeInput & { enabled: boolean },
	actor: string,
): ResolvedPluginSessionScope & { file: string; actor: string } {
	const id = requireId(pluginId, "pluginId");
	const narratorId =
		typeof input.narratorId === "string" && input.narratorId.trim()
			? requireId(input.narratorId, "narratorId")
			: null;
	return {
		...setPluginSessionScope(id, narratorId, input.enabled === true),
		file: pluginSessionScopeFilePath(),
		actor,
	};
}

export function clearPluginSessionScopeFor(
	pluginId: string,
	input: PluginSessionScopeInput = {},
): { cleared: boolean; scope: ResolvedPluginSessionScope; file: string } {
	const id = requireId(pluginId, "pluginId");
	const narratorId =
		typeof input.narratorId === "string" && input.narratorId.trim()
			? requireId(input.narratorId, "narratorId")
			: null;
	const result = clearPluginSessionScope(id, narratorId);
	return { cleared: result.cleared, scope: result.resolved, file: pluginSessionScopeFilePath() };
}

/**
 * The hot-path check used by the Agent tool bridge: no validation, no allocation beyond the read
 * (which is cached by mtime), and `true` when the file says nothing — an upgrade must not silently
 * take a working plugin away.
 */
export function pluginAnswersInSession(
	pluginId: string,
	narratorId: string | null | undefined,
): boolean {
	return isPluginEnabledInSession(pluginId, narratorId);
}

export function describePluginSessionScopes(): ReturnType<typeof describePluginSessionScope> & {
	limits: { narrators: number; pluginsPerNarrator: number };
} {
	return {
		...describePluginSessionScope(),
		limits: {
			narrators: MAX_PLUGIN_SESSION_SCOPE_NARRATORS,
			pluginsPerNarrator: MAX_PLUGIN_SESSION_SCOPE_PLUGINS,
		},
	};
}

/** Telling message for a tool call that a per-conversation switch refused. */
export function sessionDisabledMessage(pluginId: string, narratorId: string): string {
	return (
		`Plugin ${pluginId} is switched off in this conversation (${narratorId}). ` +
		"Turn it back on from the plugin's conversation panel, or call the plugin's session command with enabled=true."
	);
}
