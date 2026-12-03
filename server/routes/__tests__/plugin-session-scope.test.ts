import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import {
	invalidatePluginSessionScopeCache,
	resolvePluginSessionScope,
} from "../../lib/plugin-session-scope";
import { invalidatePromptOverrideCache } from "../../lib/prompt-override-store";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";
import { savePromptOverride } from "../../services/prompt-overrides";
import pluginSessionScopeRoutes from "../plugin-session-scope";
import promptOverrideRoutes from "../prompt-overrides";

const TOKEN = `nfs_${"p".repeat(43)}`;
const pluginId = "com.example.scope";
const app = new Hono();
// These routers must authenticate even when mounted before the app-wide auth middleware.
app.route("/api/plugin-session-scope", pluginSessionScopeRoutes);
app.route("/api/prompt-overrides", promptOverrideRoutes);
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal" }, 500));

let home: string;
let previousHome: string | undefined;
let role: "admin" | "user";
let sessionReads: number;

beforeEach(() => {
	previousHome = process.env.NARRAFORK_HOME;
	home = mkdtempSync(join(tmpdir(), "narrafork-scope-routes-"));
	process.env.NARRAFORK_HOME = home;
	invalidatePluginSessionScopeCache();
	invalidatePromptOverrideCache();
	role = "admin";
	sessionReads = 0;
	const store: AuthSessionStore = {
		...authSessionStore,
		async findSessionByTokenHash() {
			sessionReads += 1;
			const now = Math.floor(Date.now() / 1000);
			return {
				id: "scope-test-session",
				userId: "scope-test-user",
				role,
				userTokenVersion: 0,
				sessionTokenVersion: 0,
				sessionStart: now,
				createdAt: now,
				expiresAt: now + 7 * 24 * 3600,
				revokedAt: null,
			};
		},
	};
	setAuthStores({ session: store, mfa: authMfaStore });
});

afterEach(() => {
	setAuthStores(undefined);
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	invalidatePluginSessionScopeCache();
	invalidatePromptOverrideCache();
	rmSync(home, { recursive: true, force: true });
});

function request(
	method: string,
	path = "/api/plugin-session-scope",
	body?: unknown,
	authenticated = true,
) {
	return app.request(path, {
		method,
		headers: {
			...(authenticated ? { Authorization: `Bearer ${TOKEN}` } : {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

describe("plugin session scope administration", () => {
	test("an authenticated administrator can set, inspect and clear a Nano ID conversation", async () => {
		const put = await request("PUT", undefined, {
			pluginId,
			narratorId: "_chat123",
			enabled: false,
		});
		expect(put.status).toBe(200);
		expect(await put.json()).toMatchObject({
			narratorId: "_chat123",
			enabled: false,
			source: "session",
		});
		const get = await request("GET");
		expect(get.status).toBe(200);
		expect(await get.json()).toMatchObject({
			entries: [{ pluginId, narratorId: "_chat123", enabled: false }],
		});
		const remove = await request(
			"DELETE",
			`/api/plugin-session-scope?pluginId=${pluginId}&narratorId=_chat123`,
		);
		expect(remove.status).toBe(200);
		expect(await remove.json()).toMatchObject({
			cleared: true,
			scope: { enabled: true, source: "implicit" },
		});
		expect(sessionReads).toBe(3);
	});

	test("anonymous and ordinary user requests cannot inspect or change the store", async () => {
		const operations = [
			["GET", "/api/plugin-session-scope", undefined],
			["PUT", "/api/plugin-session-scope", { pluginId, enabled: false }],
			["DELETE", `/api/plugin-session-scope?pluginId=${pluginId}`, undefined],
		] as const;
		for (const [method, path, body] of operations) {
			expect((await request(method, path, body, false)).status).toBe(401);
		}
		expect(sessionReads).toBe(0);
		role = "user";
		for (const [method, path, body] of operations) {
			expect((await request(method, path, body)).status).toBe(403);
		}
		expect(resolvePluginSessionScope(pluginId, null)).toMatchObject({
			enabled: true,
			source: "implicit",
		});
	});

	test("a malformed narrator ID does not accidentally write or clear a global default", async () => {
		for (const narratorId of [false, 123, {}, "", "  "]) {
			const response = await request("PUT", undefined, { pluginId, narratorId, enabled: false });
			expect(response.status).toBe(400);
		}
		expect(resolvePluginSessionScope(pluginId, null)).toMatchObject({
			enabled: true,
			source: "implicit",
		});
	});

	test("an empty DELETE target leaves the global default untouched", async () => {
		expect(
			(await request("PUT", undefined, { pluginId, narratorId: null, enabled: false })).status,
		).toBe(200);
		const response = await request(
			"DELETE",
			`/api/plugin-session-scope?pluginId=${pluginId}&narratorId=`,
		);
		expect(response.status).toBe(400);
		expect(resolvePluginSessionScope(pluginId, null)).toMatchObject({
			enabled: false,
			source: "default",
		});
	});

	test("prompt override administration authenticates before checking the admin role too", async () => {
		savePromptOverride({ scope: "global", mode: "append", text: "fixture" }, "test");
		expect((await request("GET", "/api/prompt-overrides", undefined, false)).status).toBe(401);
		role = "user";
		expect((await request("DELETE", "/api/prompt-overrides?scope=global")).status).toBe(403);
		role = "admin";
		const get = await request("GET", "/api/prompt-overrides");
		expect(get.status).toBe(200);
		expect(await get.json()).toMatchObject({ overrides: [{ scope: "global" }] });
		const remove = await request("DELETE", "/api/prompt-overrides?scope=global");
		expect(remove.status).toBe(200);
		expect(await remove.json()).toMatchObject({ removed: true });
	});
});
