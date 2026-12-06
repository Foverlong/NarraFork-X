import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import type { SessionPayload } from "../../lib/auth";
import type { OAuthAuthContext } from "../../middleware/auth";

const reload = mock(async () => ({}));
const select = mock(() => ({ from: () => Promise.resolve([]) }));
const remove = mock(() => ({ where: () => Promise.resolve() }));
const lookup = mock(async (id: string) => ({
	id,
	role: id === "admin" ? "admin" : "user",
	tokenVersion: 0,
}));
mock.module("../../db", () => ({ db: { select, delete: remove } }));
mock.module("../../db/worker-read", () => ({
	readQuery: async <T>(query: PromiseLike<T>): Promise<T> => query,
	readQueryFirst: async () => undefined,
}));
mock.module("../../gateway/gateway", () => ({
	gateway: { reload, getStatus: () => ({ running: true }) },
	resolveGatewayAppUserId: async () => undefined,
}));
mock.module("../../gateway/config", () => ({
	loadGatewayConfig: async () => ({
		platforms: [{ platform: "webhook", enabled: true, secret: "unit-test-secret" }],
	}),
}));
mock.module("../../lib/auth", () => ({
	extendSessionToken: async () => {},
	verifyToken: async () => {
		throw new Error("unexpected authentication");
	},
}));
mock.module("../../lib/oauth-provider", () => ({ validateAccessToken: async () => null }));
mock.module("../../services/auth/store", () => ({
	authSessionStore: { findSessionState: lookup },
}));
mock.module("../../lib/settings", () => ({
	settings: { agent: {} },
	FOLLOW_DEFAULT_MODEL: "default",
}));
mock.module("../../services/narrator-session", () => ({
	sendMessage: async () => {
		throw new Error("unexpected dispatch");
	},
}));
mock.module("../../services/task-source", () => ({
	defaultTaskBackendForNewSession: () => "default",
}));
mock.module("../../services/teams/team-membership", () => ({ teamIdOfNarrator: () => null }));
const { AppError } = await import("../../lib/errors");
const { gatewayRoutes, handleWebhookRequest } = await import("../gateway");

function appFor(user?: SessionPayload, oauth?: OAuthAuthContext) {
	const app = new Hono();
	app.post("/webhook", handleWebhookRequest);
	app.use("*", async (c, next) => {
		if (user) c.set("user", user);
		if (oauth) c.set("oauth", oauth);
		await next();
	});
	app.onError((error, c) =>
		error instanceof AppError
			? c.json({ code: error.code }, error.statusCode as 401 | 403)
			: c.json({ error: String(error) }, 500),
	);
	app.route("/gateway", gatewayRoutes);
	return app;
}
const token = (sub: string): SessionPayload => ({ sub, role: "admin", iat: 0, exp: 9_999_999_999 });
const oauth: OAuthAuthContext = {
	tokenId: "token",
	clientId: "client",
	oauthClientId: "client",
	grantId: "grant",
	refreshFamilyId: null,
	expiresAt: "2099-01-01",
	scopes: [],
};

beforeEach(() => {
	reload.mockClear();
	select.mockClear();
	remove.mockClear();
});
afterAll(() => mock.restore());

for (const [method, path] of [
	["POST", "/reload"],
	["GET", "/sessions"],
	["DELETE", "/sessions/session"],
] as const) {
	test(`${method} ${path} rejects anonymous, ordinary and OAuth principals before side effects`, async () => {
		for (const [app, status] of [
			[appFor(), 401],
			[appFor(token("ordinary")), 403],
			[appFor(token("admin"), oauth), 403],
		] as const) {
			const response = await app.request(`/gateway${path}`, { method });
			expect(response.status).toBe(status);
		}
		expect(reload).not.toHaveBeenCalled();
		expect(select).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});
	test(`${method} ${path} accepts the live administrator`, async () => {
		const response = await appFor(token("admin")).request(`/gateway${path}`, { method });
		expect(response.status).toBe(200);
		expect(method === "POST" ? reload : method === "GET" ? select : remove).toHaveBeenCalledTimes(
			1,
		);
	});
}

test("the public webhook still uses HMAC without a session", async () => {
	const app = appFor();
	const body = "{}";
	const bad = await app.request("/webhook", { method: "POST", body });
	expect(bad.status).toBe(401);
	expect(await bad.json()).toEqual({ error: "Invalid signature" });
	const signature = createHmac("sha256", "unit-test-secret").update(body).digest("hex");
	const valid = await app.request("/webhook", {
		method: "POST",
		body,
		headers: { "x-hub-signature-256": `sha256=${signature}` },
	});
	expect(valid.status).toBe(400);
	expect(await valid.json()).toEqual({ error: "Missing required field: text" });
});
