/**
 * Operator view of the per-conversation plugin switches.
 *
 * Plugins write these through `narrafork.plugin.session_scope.*` (capability
 * `command.plugin.session_scope`): a plugin may only switch itself. This route exists for the cases
 * a command cannot serve — an admin checking which conversations deviate from the default, and an
 * admin clearing a decision left behind after a plugin was uninstalled.
 *
 * Admin-only: a default switch changes what every new conversation starts with.
 */

import { Hono } from "hono";
import { requireAdmin, requireSessionAuth } from "../middleware/auth";
import {
	clearPluginSessionScopeFor,
	describePluginSessionScopes,
	writePluginSessionScopeFor,
} from "../services/plugin-session-scope";

const pluginSessionScopeRoutes = new Hono();

pluginSessionScopeRoutes.use("*", requireSessionAuth, requireAdmin);

pluginSessionScopeRoutes.get("/", (c) => c.json(describePluginSessionScopes()));

pluginSessionScopeRoutes.put("/", async (c) => {
	const body: unknown = await c.req.json().catch(() => null);
	if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
	const input = body as {
		pluginId?: unknown;
		narratorId?: unknown;
		enabled?: unknown;
	};
	if (typeof input.pluginId !== "string" || typeof input.enabled !== "boolean") {
		return c.json({ error: "pluginId (string) and enabled (boolean) are required" }, 400);
	}
	if (
		input.narratorId !== undefined &&
		input.narratorId !== null &&
		(typeof input.narratorId !== "string" || !input.narratorId.trim())
	) {
		return c.json({ error: "narratorId must be a nonempty string or null" }, 400);
	}
	const result = writePluginSessionScopeFor(
		input.pluginId,
		{
			narratorId: typeof input.narratorId === "string" ? input.narratorId : null,
			enabled: input.enabled,
		},
		"admin",
	);
	return c.json(result);
});

pluginSessionScopeRoutes.delete("/", (c) => {
	const pluginId = c.req.query("pluginId");
	if (!pluginId) return c.json({ error: "pluginId is required" }, 400);
	const narratorId = c.req.query("narratorId") ?? null;
	if (narratorId !== null && !narratorId.trim()) {
		return c.json({ error: "narratorId must be a nonempty string when provided" }, 400);
	}
	return c.json(clearPluginSessionScopeFor(pluginId, { narratorId }));
});

export default pluginSessionScopeRoutes;
