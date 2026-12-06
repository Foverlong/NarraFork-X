import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";
import { redactionRoutes } from "../redaction";

const TOKEN = `nfs_${"r".repeat(43)}`;
const app = new Hono()
	.route("/api/redaction", redactionRoutes)
	.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal" }, 500));

let role: "admin" | "user" = "admin";

beforeEach(() => {
	role = "admin";
	const store: AuthSessionStore = {
		...authSessionStore,
		async findSessionByTokenHash() {
			const now = Math.floor(Date.now() / 1000);
			return {
				id: "redaction-test-session",
				userId: "redaction-test-user",
				role,
				userTokenVersion: 0,
				sessionTokenVersion: 0,
				sessionStart: now,
				createdAt: now,
				expiresAt: now + 3600,
				revokedAt: null,
			};
		},
	};
	setAuthStores({ session: store, mfa: authMfaStore });
});

afterEach(() => {
	setAuthStores(undefined);
});

function postTest(body: unknown, auth = true) {
	return app.request("/api/redaction/test", {
		method: "POST",
		headers: {
			...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

describe("POST /api/redaction/test", () => {
	test("requires authenticated administrator", async () => {
		expect((await postTest({ text: "hello" }, false)).status).toBe(401);
		role = "user";
		expect((await postTest({ text: "hello" })).status).toBe(403);
	});

	test("masks secrets/PII and verifies roundtrip restoration", async () => {
		const secret = "sk-proj-testkey1234567890abcdef";
		const res = await postTest({
			text: `key=${secret}, phone=13800138000`,
			config: { secrets: true, personal: true },
		});
		expect(res.status).toBe(200);
		const data = (await res.json()) as {
			masked: string;
			restored: string;
			roundtripOk: boolean;
			hits: Array<{ kind: string; placeholder: string }>;
		};
		expect(data.masked).not.toContain(secret);
		expect(data.masked).not.toContain("13800138000");
		expect(data.roundtripOk).toBe(true);
		expect(data.hits.length).toBe(2);
	});

	test("rejects invalid custom regex rules with 400", async () => {
		const res = await postTest({
			text: "hello",
			config: { rules: [{ kind: "BAD", regex: "a*" }] },
		});
		expect(res.status).toBe(400);
	});
});
