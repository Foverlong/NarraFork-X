import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	invalidatePluginSessionScopeCache,
	isPluginEnabledInSession,
	resolvePluginSessionScope,
	setPluginSessionScope,
} from "../../lib/plugin-session-scope";
import {
	clearPluginSessionScopeFor,
	describePluginSessionScopes,
	readPluginSessionScopeFor,
	sessionDisabledMessage,
	writePluginSessionScopeFor,
} from "../plugin-session-scope";

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
	previousHome = process.env.NARRAFORK_HOME;
	home = mkdtempSync(join(tmpdir(), "narrafork-plugin-scope-"));
	process.env.NARRAFORK_HOME = home;
	invalidatePluginSessionScopeCache();
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	invalidatePluginSessionScopeCache();
	rmSync(home, { recursive: true, force: true });
});

describe("plugin session scope store", () => {
	test("says nothing means enabled", () => {
		const resolved = resolvePluginSessionScope("com.example.a", "narrator-1");
		expect(resolved).toEqual({
			pluginId: "com.example.a",
			narratorId: "narrator-1",
			enabled: true,
			source: "implicit",
		});
	});

	test("a conversation decision wins over the default", () => {
		writePluginSessionScopeFor("com.example.a", { narratorId: null, enabled: false }, "test");
		expect(resolvePluginSessionScope("com.example.a", "narrator-1").source).toBe("default");
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(false);

		writePluginSessionScopeFor(
			"com.example.a",
			{ narratorId: "narrator-1", enabled: true },
			"test",
		);
		expect(resolvePluginSessionScope("com.example.a", "narrator-1")).toMatchObject({
			enabled: true,
			source: "session",
		});
		// A different conversation keeps the default.
		expect(resolvePluginSessionScope("com.example.a", "narrator-2")).toMatchObject({
			enabled: false,
			source: "default",
		});
	});

	test("one plugin's switch never touches another plugin", () => {
		writePluginSessionScopeFor(
			"com.example.a",
			{ narratorId: "narrator-1", enabled: false },
			"test",
		);
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(false);
		expect(isPluginEnabledInSession("com.example.b", "narrator-1")).toBe(true);
	});

	test("clearing falls back to the next layer", () => {
		writePluginSessionScopeFor("com.example.a", { narratorId: null, enabled: false }, "test");
		writePluginSessionScopeFor(
			"com.example.a",
			{ narratorId: "narrator-1", enabled: true },
			"test",
		);
		const cleared = clearPluginSessionScopeFor("com.example.a", { narratorId: "narrator-1" });
		expect(cleared.cleared).toBe(true);
		expect(cleared.scope).toMatchObject({ enabled: false, source: "default" });
		// Clearing again reports that there was nothing to clear.
		expect(clearPluginSessionScopeFor("com.example.a", { narratorId: "narrator-1" }).cleared).toBe(
			false,
		);
	});

	test("identity and shape are validated", () => {
		expect(() =>
			writePluginSessionScopeFor("not a plugin id", { narratorId: null, enabled: true }, "test"),
		).toThrow(/pluginId/);
		const read = readPluginSessionScopeFor("com.example.a", { narratorId: null });
		expect(read.file.endsWith("plugin-session-scope.json")).toBe(true);
	});

	test("describe lists explicit decisions only", () => {
		setPluginSessionScope("com.example.a", "narrator-1", false);
		setPluginSessionScope("com.example.b", null, true);
		const described = describePluginSessionScopes();
		expect(described.entries).toEqual([
			{ narratorId: "narrator-1", pluginId: "com.example.a", enabled: false },
		]);
		expect(described.defaults).toEqual({ "com.example.b": true });
		expect(described.limits.pluginsPerNarrator).toBeGreaterThan(0);
	});

	test("the refusal message names the plugin and the fix", () => {
		const message = sessionDisabledMessage("com.example.a", "narrator-1");
		expect(message).toContain("com.example.a");
		expect(message).toContain("narrator-1");
		expect(message).toContain("enabled=true");
	});
});
