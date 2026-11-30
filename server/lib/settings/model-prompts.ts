import { settings } from "./index";
import { resolveEffectiveModel } from "./provider";
import type { ModelSystemPromptOverride } from "./types";

/**
 * Model-scoped system prompts.
 *
 * The chain is: a narrator's own prompt, then the entry naming the model it actually runs on,
 * then the instance-wide default. Resolution reads settings on every call because a prompt
 * change has to reach the next turn of a running session, not just the next restart.
 */

/**
 * The first enabled entry naming `model`, or null.
 *
 * Matching is exact after trimming and case folding: a prompt written for `anthropic:claude-x`
 * must not leak onto `anthropic:claude-x-mini` through a prefix rule, and an entry that matches
 * nothing is better than one that matches almost everything. An empty prompt means "no
 * override", so a half-filled row in the UI changes nothing.
 */
export function pickModelSystemPrompt(
	overrides: readonly ModelSystemPromptOverride[] | undefined,
	model: string | null | undefined,
): string | null {
	const wanted = model?.trim().toLowerCase();
	if (!wanted) return null;
	for (const override of overrides ?? []) {
		if (override.enabled === false) continue;
		if (override.model.trim().toLowerCase() !== wanted) continue;
		return override.prompt.trim() ? override.prompt : null;
	}
	return null;
}

/** The override for a model, read from the current settings. */
export function modelSystemPromptFor(model: string | null | undefined): string | null {
	return pickModelSystemPrompt(settings.agent.modelSystemPrompts, model);
}

/**
 * What a narrator with no prompt of its own should run on: its model's entry if there is one,
 * otherwise the instance default.
 */
export function defaultPromptForModel(model: string | null | undefined): string | null {
	return modelSystemPromptFor(model) ?? settings.agent.defaultSystemPrompt ?? null;
}

/**
 * The model a narrator row actually runs on, or null when it cannot be known here.
 *
 * `FOLLOW_PARENT_MODEL` throws outside a subagent context, and a prompt lookup is not a good
 * place to discover that: the override simply does not apply and the default holds.
 */
export function safeEffectiveModel(
	model: string | null | undefined,
	provider?: string | null,
): string | null {
	try {
		return resolveEffectiveModel(model, provider ?? undefined) || null;
	} catch {
		return null;
	}
}
