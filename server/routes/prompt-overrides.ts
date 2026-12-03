/**
 * Operator view of the prompt-override store.
 *
 * Plugins write overrides through `narrafork.prompt.override` (capability
 * `command.prompt.override`), which is the path the Purge panel uses. This route exists for the
 * cases a command cannot serve: an admin checking what is currently in force without installing a
 * plugin, and an admin clearing a record a plugin left behind after being uninstalled.
 *
 * Admin-only, because a global override changes the system prompt of every session on the host.
 */

import { Hono } from "hono";
import { requireAdmin, requireSessionAuth } from "../middleware/auth";
import { describePromptOverrides, removePromptOverride } from "../services/prompt-overrides";

const promptOverrideRoutes = new Hono();

promptOverrideRoutes.use("*", requireSessionAuth, requireAdmin);

promptOverrideRoutes.get("/", (c) => c.json(describePromptOverrides()));

promptOverrideRoutes.delete("/", (c) => {
	const scope = c.req.query("scope");
	const target = c.req.query("target") ?? undefined;
	return c.json(removePromptOverride(scope, target));
});

export default promptOverrideRoutes;
