import { z } from "zod";

// Check the raw envelope before Zod strips unknown fields. The resource runtime API
// is deliberately closed; even an explicitly null/undefined selector must not become
// a legacy standalone or narrator terminal. Other unknown client fields remain compatible.
export function rejectUnsupportedTerminalResourceSelector(input: unknown, ctx: z.RefinementCtx) {
	if (input && typeof input === "object" && Object.hasOwn(input, "worktreeResourceId")) {
		ctx.addIssue({
			code: "custom",
			path: ["worktreeResourceId"],
			message: "WORKTREE_RESOURCE_RUNTIME_DISABLED",
		});
	}
	return input;
}

export const createTerminalSchema = z.preprocess(
	rejectUnsupportedTerminalResourceSelector,
	z.object({
		narratorId: z.string().min(1).optional(),
		name: z.string().max(100).optional(),
		cols: z.number().int().min(10).max(500).optional(),
		rows: z.number().int().min(2).max(200).optional(),
		deviceId: z.string().min(1).optional(),
		/** Open an SSH session to a saved host instead of a local shell. */
		sshHostId: z.string().min(1).max(120).optional(),
	}),
);

// === Terminal Tabs: removed ===
//
// `createTerminalTabSchema` / `updateTerminalTabSchema` / `reorderTerminalTabsSchema` used
// to live here, validating the `/terminals/tabs` routes. Those routes, their service and
// the `terminal_tabs` table are gone — nothing ever called them. See `routes/terminals.ts`.

// === Terminal View State ===

export const updateTerminalViewStateSchema = z
	.object({
		narratorId: z.string().min(1).optional(),
		layout: z.enum(["single", "split-h", "split-v", "triple", "quad"]).optional(),
		activeTabId: z.string().nullable().optional(),
		panelAssignments: z
			.record(z.string(), z.union([z.string(), z.array(z.string())]))
			.nullable()
			.optional(),
	})
	.refine((d) => d.narratorId, {
		message: "narratorId is required",
	});
