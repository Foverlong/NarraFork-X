/**
 * Privacy redaction test & inspection routes (`/api/redaction`).
 * Admin-only: allows testing custom redaction rules/words before saving settings.
 */

import {
	normalizeRedactionSettings,
	REDACTION_LIMITS,
	type RedactionSettings,
} from "@shared/redaction";
import { Hono } from "hono";
import { AppError, ValidationError } from "../lib/errors";
import { RedactionEngine } from "../lib/redaction/redact";
import { settings } from "../lib/settings";
import { requireAdmin, requireSessionAuth } from "../middleware/auth";

export const redactionRoutes = new Hono();

redactionRoutes.use("*", requireSessionAuth, requireAdmin);

redactionRoutes.post("/test", async (c) => {
	const body: unknown = await c.req.json().catch(() => null);
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new ValidationError("Request body must be a JSON object");
	}
	const input = body as { text?: unknown; config?: unknown };
	if (typeof input.text !== "string") {
		throw new ValidationError("text must be a string");
	}
	if (input.text.length > REDACTION_LIMITS.maxTestTextLength) {
		throw new ValidationError(`text exceeds ${REDACTION_LIMITS.maxTestTextLength} characters`);
	}

	let config: RedactionSettings;
	try {
		config = normalizeRedactionSettings(
			input.config && typeof input.config === "object" && !Array.isArray(input.config)
				? (input.config as Partial<RedactionSettings>)
				: settings.redaction,
		);
	} catch (err) {
		throw new ValidationError(
			err instanceof Error ? err.message : "Invalid redaction configuration",
		);
	}

	// For the preview tool, run with `enabled: true` unless the caller explicitly passed `enabled: false`
	const effectiveConfig: RedactionSettings =
		input.config && typeof input.config === "object" && "enabled" in input.config
			? config
			: { ...config, enabled: true };

	const engine = new RedactionEngine();
	const { maskValueWithWorker } = await import("../lib/redaction/worker-client");
	const { value: masked, hits } = await maskValueWithWorker(engine, input.text, effectiveConfig, {
		signal: c.req.raw.signal,
	}).catch((error: unknown) => {
		c.req.raw.signal.throwIfAborted();
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "REDACTION_INVALID_CONFIG"
		) {
			throw new ValidationError(
				error instanceof Error ? error.message : "Invalid redaction configuration",
			);
		}
		throw new AppError(
			"Redaction could not complete; no preview was produced",
			503,
			"REDACTION_UNAVAILABLE",
		);
	});
	const { text: restored } = engine.restoreText(masked);

	return c.json({
		masked,
		restored,
		roundtripOk: restored === input.text,
		hits,
	});
});
