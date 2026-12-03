import { afterAll, describe, expect, test } from "bun:test";
import { db } from "@server/db";
import { narrators, users } from "@server/db/schema";
import { shutdownDbWorkerPool } from "@server/lib/db-worker/pool";
import type { PermissionScope } from "@server/lib/plugins/permissions";
import type { JsonValue } from "@server/lib/plugins/protocol";
import { integrationAuthorityService } from "@server/services/integration-authority-service";
import { CapabilityBroker, type HostCallContext } from "@server/services/plugin-capability-broker";
import { pluginInstallationAuthorityId } from "@server/services/plugin-integration-authority-service";
import {
	createCommandRequest,
	PluginPublicApi,
	type PluginPublicApiAuditEntry,
} from "@server/services/plugin-public-api";
import {
	readPluginSessionScopeFor,
	writePluginSessionScopeFor,
} from "@server/services/plugin-session-scope";
import { describePromptOverrides, savePromptOverride } from "@server/services/prompt-overrides";
import type { ResourceScope } from "@shared/integrations/resources";
import { eq } from "drizzle-orm";

// The shared preload isolates settings, files and the real kernel/ACL database in one test home.
afterAll(() => shutdownDbWorkerPool());
let sequence = 0;

async function setup(
	grantType: "global" | "narrator" | "user" | "project" = "global",
	includeGlobalGrant = false,
) {
	const id = ++sequence;
	const userId = `configuration-user-${id}`;
	const otherUserId = `configuration-other-user-${id}`;
	const narratorId = `configuration-narrator-${id}`;
	const outsideId = `configuration-outside-${id}`;
	const privateId = `configuration-private-${id}`;
	const now = new Date().toISOString();
	await db.insert(users).values(
		[userId, otherUserId].map((user) => ({
			id: user,
			username: user,
			passwordHash: "unused-test-hash",
			createdAt: now,
		})),
	);
	await db.insert(narrators).values(
		[narratorId, outsideId, privateId].map((narrator) => ({
			id: narrator,
			type: "primary" as const,
			inheritMode: "fresh" as const,
			status: "idle" as const,
			substatus: "[]",
			ownerUserId: narrator === privateId ? otherUserId : userId,
			visibility: "private" as const,
			writeAudience: "owner" as const,
			createdAt: now,
			updatedAt: now,
		})),
	);
	const plugin = {
		pluginId: `com.example.configuration${id}`,
		packageVersion: "1.0.0",
		runtimeId: `configuration-runtime-${id}`,
		runtimeGeneration: 1,
		installationId: `configuration-installation-${id}`,
	};
	const grantScope: PermissionScope =
		grantType === "global"
			? { type: "global" }
			: {
					type: grantType,
					id:
						grantType === "narrator"
							? narratorId
							: grantType === "user"
								? userId
								: `configuration-project-${id}`,
				};
	const grantScopes: PermissionScope[] = includeGlobalGrant
		? [grantScope, { type: "global" }]
		: [grantScope];
	const capabilities = ["command.plugin.session_scope", "command.prompt.override"] as const;
	await integrationAuthorityService.create({
		id: pluginInstallationAuthorityId(plugin.pluginId, plugin.installationId),
		kind: "plugin_installation",
		integrationType: "plugin",
		integrationId: plugin.pluginId,
		metadataJson: { installationId: plugin.installationId },
		grants: (["plugin.session_scope", "prompt.override"] as const).flatMap((capabilityId) =>
			grantScopes.map((scope) => ({
				capabilityId,
				scope: scope as ResourceScope,
				createdBy: { type: "system" as const },
			})),
		),
	});
	const broker = new CapabilityBroker({
		kernelEnforcement: true,
		bindings: [
			{
				plugin,
				desiredState: "enabled",
				compatibilityState: "compatible",
				runtimeState: "active",
				manifestRequested: capabilities,
				installationGrants: capabilities.flatMap((capability) =>
					grantScopes.map((scope) => ({ capability, scope })),
				),
				hostPolicy: capabilities,
				currentUserAuthority: capabilities,
				contributionPolicy: capabilities,
				runnerEnforcement: capabilities,
				grantRevision: 1,
			},
		],
	});
	const audit: PluginPublicApiAuditEntry[] = [];
	const api = new PluginPublicApi({
		capabilityBroker: broker,
		cursorSecret: "configuration-test-cursor-secret-32-bytes",
		auditSink: { write: (entry) => void audit.push(entry) },
	});
	const context: HostCallContext = {
		requestId: `configuration-request-${id}`,
		correlationId: `configuration-correlation-${id}`,
		deadlineAt: "2099-01-01T00:00:00.000Z",
		plugin,
		invocation: { kind: "user", userId, userRole: "user", source: "command" },
		scope:
			grantType === "narrator"
				? { narratorId }
				: grantType === "user"
					? { userId }
					: grantType === "project"
						? { projectId: grantScope.id }
						: {},
	};
	const call = (command: string, input: JsonValue, idempotencyKey?: string) =>
		api.command(context, createCommandRequest(context, command, input, { idempotencyKey }));
	return { api, call, context, audit, narratorId, outsideId, privateId, otherUserId };
}

const sessionCommands = [
	["narrafork.plugin.session_scope.state", false],
	["narrafork.plugin.session_scope.set", true],
	["narrafork.plugin.session_scope.clear", false],
] as const;
const promptCommands = [
	["narrafork.prompt.override.state", false],
	["narrafork.prompt.override", true],
	["narrafork.prompt.override.clear", false],
] as const;

function promptInput(scope: "session" | "global" | "model", target: string, write: boolean) {
	return { scope, target, ...(write ? { mode: "append", text: "test override" } : {}) };
}

async function expectDefaultsDenied(testCase: Awaited<ReturnType<typeof setup>>) {
	const { call, context } = testCase;
	const before = readPluginSessionScopeFor(context.plugin.pluginId);
	const promptsBefore = describePromptOverrides();
	for (const narrator of [undefined, null]) {
		for (const [command, write] of sessionCommands) {
			const result = await call(command, {
				...(narrator === undefined ? {} : { narratorId: narrator }),
				...(write ? { enabled: false } : {}),
			});
			expect(result).toMatchObject({ status: "failed", error: { code: "PERMISSION_DENIED" } });
		}
	}
	for (const scope of ["global", "model"] as const) {
		for (const [command, write] of promptCommands) {
			const result = await call(command, promptInput(scope, "model-test", write));
			expect(result).toMatchObject({ status: "failed", error: { code: "PERMISSION_DENIED" } });
		}
	}
	expect(await call("narrafork.prompt.override.state", {})).toMatchObject({
		status: "failed",
		error: { code: "PERMISSION_DENIED" },
	});
	expect(readPluginSessionScopeFor(context.plugin.pluginId)).toEqual(before);
	expect(describePromptOverrides()).toEqual(promptsBefore);
}

describe("plugin configuration commands through the production capability kernel", () => {
	test("allows scoped session operations and only changes the calling plugin", async () => {
		const { call, context, narratorId, audit } = await setup("narrator");
		const otherPlugin = `${context.plugin.pluginId}.other`;
		writePluginSessionScopeFor(otherPlugin, { narratorId, enabled: false }, "test");
		expect(
			await call("narrafork.plugin.session_scope.set", { narratorId, enabled: false }),
		).toMatchObject({
			status: "succeeded",
			data: { pluginId: context.plugin.pluginId, narratorId, enabled: false, source: "session" },
		});
		expect(await call("narrafork.plugin.session_scope.state", { narratorId })).toMatchObject({
			status: "succeeded",
			data: { enabled: false, source: "session" },
		});
		expect(await call("narrafork.plugin.session_scope.clear", { narratorId })).toMatchObject({
			status: "succeeded",
			data: { cleared: true, scope: { enabled: true, source: "implicit" } },
		});
		expect(readPluginSessionScopeFor(otherPlugin, { narratorId }).enabled).toBe(false);
		for (const entry of audit) expect(entry.resource).toEqual({ type: "narrator", id: narratorId });
		for (const [command, write] of sessionCommands) {
			expect(
				await call(command, {
					narratorId,
					pluginId: otherPlugin,
					...(write ? { enabled: true } : {}),
				}),
			).toMatchObject({
				status: "failed",
				error: { code: "INVALID_PARAMS" },
			});
		}
	});

	test("allows scoped prompt writes, reads and clears through the real kernel", async () => {
		const { call, narratorId } = await setup("narrator");
		expect(
			await call("narrafork.prompt.override", promptInput("session", narratorId, true)),
		).toMatchObject({ status: "succeeded" });
		expect(
			await call("narrafork.prompt.override.state", promptInput("session", narratorId, false)),
		).toMatchObject({
			status: "succeeded",
			data: { override: { scope: "session", target: narratorId } },
		});
		expect(
			await call("narrafork.prompt.override.clear", promptInput("session", narratorId, false)),
		).toMatchObject({
			status: "succeeded",
			data: { removed: true },
		});
	});

	test.each([
		"global",
		"narrator",
	] as const)("rejects sessions outside invocation scope with %s grants", async (grantType) => {
		const { call, context, narratorId, outsideId } = await setup(grantType);
		context.scope = { narratorId };
		writePluginSessionScopeFor(
			context.plugin.pluginId,
			{ narratorId: outsideId, enabled: false },
			"test",
		);
		savePromptOverride(
			{ scope: "session", target: outsideId, mode: "append", text: "outside" },
			"test",
		);
		for (const [command, write] of sessionCommands) {
			expect(
				await call(command, { narratorId: outsideId, ...(write ? { enabled: true } : {}) }),
			).toMatchObject({
				status: "failed",
				error: { code: "NOT_FOUND_OR_DENIED" },
			});
		}
		for (const [command, write] of promptCommands) {
			expect(await call(command, promptInput("session", outsideId, write))).toMatchObject({
				status: "failed",
				error: { code: "NOT_FOUND_OR_DENIED" },
			});
		}
		expect(
			readPluginSessionScopeFor(context.plugin.pluginId, { narratorId: outsideId }).enabled,
		).toBe(false);
		expect(
			describePromptOverrides().overrides.find((entry) => entry.target === outsideId)?.preview,
		).toBe("outside");
	});

	test("enforces current user ACL even with an unbound global plugin grant", async () => {
		const { call, privateId } = await setup();
		for (const narratorId of [privateId, "configuration-missing"]) {
			for (const [command, write] of sessionCommands) {
				expect(
					await call(command, { narratorId, ...(write ? { enabled: false } : {}) }),
				).toMatchObject({
					status: "failed",
					error: { code: "NOT_FOUND_OR_DENIED" },
				});
			}
			for (const [command, write] of promptCommands) {
				expect(await call(command, promptInput("session", narratorId, write))).toMatchObject({
					status: "failed",
					error: { code: "NOT_FOUND_OR_DENIED" },
				});
			}
		}
	});

	test.each([
		"narrator",
		"user",
		"project",
	] as const)("does not promote %s grants into default authority", async (grantType) => {
		const testCase = await setup(grantType);
		testCase.context.invocation.userRole = "admin";
		await expectDefaultsDenied(testCase);
		// Removing the invocation binding cannot manufacture a global grant either.
		testCase.context.scope = {};
		await expectDefaultsDenied(testCase);
	});

	test("a global grant does not escape a host-bound invocation", async () => {
		const testCase = await setup();
		testCase.context.invocation.userRole = "admin";
		testCase.context.scope = { narratorId: testCase.narratorId };
		await expectDefaultsDenied(testCase);
	});

	test.each([
		"user",
		"plugin_background",
		"system",
	] as const)("permits explicit global authority for %s default initialization", async (kind) => {
		const { call, context } = await setup();
		context.invocation =
			kind === "user" ? { ...context.invocation, userRole: "admin" } : { kind, source: "internal" };
		// Real UI invocations always bind their authenticated user, including global views.
		context.scope = kind === "user" ? { userId: context.invocation.userId } : {};
		expect(await call("narrafork.plugin.session_scope.set", { enabled: false })).toMatchObject({
			status: "succeeded",
			data: { enabled: false, source: "default" },
		});
		expect(await call("narrafork.plugin.session_scope.state", { narratorId: null })).toMatchObject({
			status: "succeeded",
			data: { enabled: false },
		});
		expect(await call("narrafork.plugin.session_scope.clear", {})).toMatchObject({
			status: "succeeded",
			data: { cleared: true },
		});
		for (const scope of ["global", "model"] as const) {
			expect(
				await call("narrafork.prompt.override", promptInput(scope, "model-test", true)),
			).toMatchObject({ status: "succeeded" });
			expect(
				await call("narrafork.prompt.override.state", promptInput(scope, "model-test", false)),
			).toMatchObject({ status: "succeeded" });
			expect(await call("narrafork.prompt.override.state", {})).toMatchObject({
				status: "succeeded",
			});
			expect(
				await call("narrafork.prompt.override.clear", promptInput(scope, "model-test", false)),
			).toMatchObject({ status: "succeeded", data: { removed: true } });
		}
	});

	test("selects an explicit global grant even when a UI user grant comes first", async () => {
		const { call, context } = await setup("user", true);
		context.invocation.userRole = "admin";
		expect(await call("narrafork.plugin.session_scope.set", { enabled: false })).toMatchObject({
			status: "succeeded",
			data: { source: "default", enabled: false },
		});
		expect(
			await call("narrafork.prompt.override", promptInput("global", "ignored", true)),
		).toMatchObject({ status: "succeeded" });
		expect(await call("narrafork.prompt.override.clear", { scope: "global" })).toMatchObject({
			status: "succeeded",
		});
	});

	test("ordinary users cannot write defaults even with a global plugin grant", async () => {
		const { call, context } = await setup();
		for (const narratorId of [undefined, null]) {
			for (const command of [
				"narrafork.plugin.session_scope.set",
				"narrafork.plugin.session_scope.clear",
			]) {
				expect(
					await call(command, {
						...(narratorId === undefined ? {} : { narratorId }),
						...(command.endsWith(".set") ? { enabled: false } : {}),
					}),
				).toMatchObject({ status: "failed", error: { code: "PERMISSION_DENIED" } });
			}
		}
		for (const scope of ["global", "model"] as const) {
			for (const [command, write] of promptCommands.filter(
				([command]) => !command.endsWith(".state"),
			)) {
				expect(await call(command, promptInput(scope, "model-test", write))).toMatchObject({
					status: "failed",
					error: { code: "PERMISSION_DENIED" },
				});
			}
		}
		expect(readPluginSessionScopeFor(context.plugin.pluginId).source).toBe("implicit");
	});

	test("global UI identity cannot read all session prompt previews or spoof another user", async () => {
		const { call, context, privateId } = await setup();
		context.scope = { userId: context.invocation.userId };
		savePromptOverride(
			{ scope: "session", target: privateId, mode: "append", text: "private preview" },
			"test",
		);
		expect(await call("narrafork.prompt.override.state", {})).toMatchObject({
			status: "failed",
			error: { code: "PERMISSION_DENIED" },
		});
		// Reading this plugin's own default is still valid with a global grant.
		expect(await call("narrafork.plugin.session_scope.state", {})).toMatchObject({
			status: "succeeded",
		});
		context.invocation.userRole = "admin";
		context.scope = { userId: "not-the-invoking-user" };
		expect(await call("narrafork.plugin.session_scope.set", { enabled: false })).toMatchObject({
			status: "failed",
			error: { code: "PERMISSION_DENIED" },
		});
	});

	test.each([
		"plugin_background",
		"system",
	] as const)("%s cannot initialize defaults using a session grant", async (kind) => {
		const testCase = await setup("narrator");
		testCase.context.invocation = { kind, source: "internal" };
		await expectDefaultsDenied(testCase);
	});

	test("rechecks narrator ACL before returning an idempotent response", async () => {
		const { call, narratorId, otherUserId } = await setup("narrator");
		const input = { narratorId, enabled: false };
		expect(await call("narrafork.plugin.session_scope.set", input, "session-replay")).toMatchObject(
			{ status: "succeeded" },
		);
		await db
			.update(narrators)
			.set({ ownerUserId: otherUserId })
			.where(eq(narrators.id, narratorId));
		expect(await call("narrafork.plugin.session_scope.set", input, "session-replay")).toMatchObject(
			{ status: "failed", error: { code: "NOT_FOUND_OR_DENIED" } },
		);
	});

	test("rechecks administrator authority before replaying a default write", async () => {
		const { call, context } = await setup();
		context.invocation.userRole = "admin";
		expect(
			await call("narrafork.plugin.session_scope.set", { enabled: false }, "default-replay"),
		).toMatchObject({ status: "succeeded" });
		context.invocation.userRole = "user";
		expect(
			await call("narrafork.plugin.session_scope.set", { enabled: false }, "default-replay"),
		).toMatchObject({ status: "failed", error: { code: "PERMISSION_DENIED" } });
	});

	test("requires a concrete target for session/model state and clear", async () => {
		const { call, context } = await setup();
		context.invocation.userRole = "admin";
		for (const scope of ["session", "model"] as const) {
			for (const command of [
				"narrafork.prompt.override.state",
				"narrafork.prompt.override.clear",
			]) {
				expect(await call(command, { scope })).toMatchObject({
					status: "failed",
					error: { code: "INVALID_PARAMS" },
				});
			}
		}
	});
});
