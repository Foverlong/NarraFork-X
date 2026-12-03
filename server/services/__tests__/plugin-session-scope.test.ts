import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	invalidatePluginSessionScopeCache,
	isPluginEnabledInSession,
	MAX_PLUGIN_SESSION_SCOPE_NARRATORS,
	MAX_PLUGIN_SESSION_SCOPE_PLUGINS,
	pluginSessionScopeFilePath,
	readPluginSessionScope,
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

	test.each([
		"-JVodg3UVm3-35UNbTsX0",
		"_JVodg3UVm3_35UNbTsX0",
		"__proto__",
		"constructor",
		"toString",
	])("round-trips and clears narrator id %s without inherited keys", (narratorId) => {
		writePluginSessionScopeFor(
			"com.example.a",
			{ narratorId: ` ${narratorId} `, enabled: false },
			"test",
		);
		invalidatePluginSessionScopeCache();
		expect(readPluginSessionScopeFor("com.example.a", { narratorId })).toMatchObject({
			narratorId,
			enabled: false,
			source: "session",
		});
		const stored = readPluginSessionScope();
		expect(Object.hasOwn(stored.narrators, narratorId)).toBe(true);
		expect(Object.getPrototypeOf(stored.narrators)).toBeNull();
		expect(Object.hasOwn(Object.prototype, "com.example.a")).toBe(false);
		expect(isPluginEnabledInSession("com.example.a", "other-narrator")).toBe(true);
		expect(clearPluginSessionScopeFor("constructor", { narratorId }).cleared).toBe(false);
		expect(clearPluginSessionScopeFor("toString").cleared).toBe(false);
		expect(clearPluginSessionScopeFor("com.example.a", { narratorId }).cleared).toBe(true);
		invalidatePluginSessionScopeCache();
		expect(readPluginSessionScopeFor("com.example.a", { narratorId }).source).toBe("implicit");
		expect(describePluginSessionScopes().narrators).toBe(0);
	});

	test("plugin ids remain restricted and invalid narrator ids are rejected", () => {
		for (const pluginId of ["-plugin", "_plugin", "__proto__", "../plugin", "bad plugin"]) {
			expect(() => writePluginSessionScopeFor(pluginId, { enabled: false }, "test")).toThrow(
				/pluginId/,
			);
		}
		for (const narratorId of [".narrator", "../narrator", "bad narrator", "a".repeat(129)]) {
			expect(() => readPluginSessionScopeFor("com.example.a", { narratorId })).toThrow(
				/narratorId/,
			);
		}
	});

	test("inherited decisions never participate in lookup, update, or clear", () => {
		setPluginSessionScope("com.example.a", "narrator-1", false);
		const file = readPluginSessionScope();
		Object.setPrototypeOf(file.narrators, { inherited: { "com.example.b": false } });
		Object.setPrototypeOf(file.defaults, { "com.example.b": false });
		Object.setPrototypeOf(file.narrators["narrator-1"], { "com.example.b": false });
		expect(isPluginEnabledInSession("com.example.b", "inherited")).toBe(true);
		expect(isPluginEnabledInSession("com.example.b", "narrator-1")).toBe(true);
		expect(clearPluginSessionScopeFor("com.example.b", { narratorId: "inherited" }).cleared).toBe(
			false,
		);
		expect(clearPluginSessionScopeFor("com.example.b", { narratorId: "narrator-1" }).cleared).toBe(
			false,
		);
		expect(clearPluginSessionScopeFor("com.example.b").cleared).toBe(false);
		setPluginSessionScope("com.example.c", "inherited", false);
		expect(readPluginSessionScope().narrators.inherited).toEqual({ "com.example.c": false });
	});

	test("a full conversation store refuses additions without evicting disabled decisions", () => {
		const narrators = Object.fromEntries(
			Array.from({ length: MAX_PLUGIN_SESSION_SCOPE_NARRATORS }, (_, index) => [
				`narrator-${index}`,
				{ "com.example.a": false },
			]),
		);
		const path = pluginSessionScopeFilePath();
		fs.writeFileSync(path, JSON.stringify({ version: 1, narrators, defaults: {} }));
		const original = fs.readFileSync(path);
		expect(() =>
			writePluginSessionScopeFor(
				"com.example.a",
				{ narratorId: "overflow", enabled: false },
				"test",
			),
		).toThrow(/500 conversations/);
		expect(fs.readFileSync(path)).toEqual(original);
		expect(readPluginSessionScope().narrators).toEqual(narrators);
		expect(isPluginEnabledInSession("com.example.a", "narrator-0")).toBe(false);

		setPluginSessionScope("com.example.a", "narrator-1", true);
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(true);
		expect(isPluginEnabledInSession("com.example.a", "narrator-0")).toBe(false);
		expect(describePluginSessionScopes().narrators).toBe(MAX_PLUGIN_SESSION_SCOPE_NARRATORS);
		clearPluginSessionScopeFor("com.example.a", { narratorId: "narrator-0" });
		setPluginSessionScope("com.example.a", "overflow", false);
		expect(isPluginEnabledInSession("com.example.a", "overflow")).toBe(false);
		expect(describePluginSessionScopes().narrators).toBe(MAX_PLUGIN_SESSION_SCOPE_NARRATORS);
	});

	test("a full conversation refuses new plugins but accepts updates and cleared slots", () => {
		const plugins = Object.fromEntries(
			Array.from({ length: MAX_PLUGIN_SESSION_SCOPE_PLUGINS }, (_, index) => [
				`com.example.p${index}`,
				false,
			]),
		);
		const path = pluginSessionScopeFilePath();
		fs.writeFileSync(
			path,
			JSON.stringify({ version: 1, narrators: { "narrator-1": plugins }, defaults: {} }),
		);
		const original = fs.readFileSync(path);
		expect(() =>
			writePluginSessionScopeFor(
				"com.example.overflow",
				{ narratorId: "narrator-1", enabled: false },
				"test",
			),
		).toThrow(/40 plugins/);
		expect(fs.readFileSync(path)).toEqual(original);
		expect(readPluginSessionScope().narrators["narrator-1"]).toEqual(plugins);
		expect(isPluginEnabledInSession("com.example.p0", "narrator-1")).toBe(false);

		setPluginSessionScope("com.example.p1", "narrator-1", true);
		expect(isPluginEnabledInSession("com.example.p1", "narrator-1")).toBe(true);
		expect(isPluginEnabledInSession("com.example.p0", "narrator-1")).toBe(false);
		clearPluginSessionScopeFor("com.example.p0", { narratorId: "narrator-1" });
		setPluginSessionScope("com.example.overflow", "narrator-1", false);
		expect(isPluginEnabledInSession("com.example.overflow", "narrator-1")).toBe(false);
		expect(describePluginSessionScopes().plugins).toBe(MAX_PLUGIN_SESSION_SCOPE_PLUGINS);
	});

	test("updates preserve hand-edited decisions that already exceed the bounds", () => {
		const plugins = Object.fromEntries(
			Array.from({ length: MAX_PLUGIN_SESSION_SCOPE_PLUGINS + 1 }, (_, index) => [
				`com.example.p${index}`,
				false,
			]),
		);
		const narrators = Object.fromEntries(
			Array.from({ length: MAX_PLUGIN_SESSION_SCOPE_NARRATORS + 1 }, (_, index) => [
				`narrator-${index}`,
				index === 0 ? plugins : { "com.example.a": false },
			]),
		);
		fs.writeFileSync(
			pluginSessionScopeFilePath(),
			JSON.stringify({ version: 1, narrators, defaults: {} }),
		);
		setPluginSessionScope("com.example.p0", "narrator-0", true);
		expect(readPluginSessionScope().narrators).toEqual({
			...narrators,
			"narrator-0": { ...plugins, "com.example.p0": true },
		});
	});

	test("a missing file stays implicit and does not produce a corrupt backup", () => {
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(true);
		expect(fs.existsSync(pluginSessionScopeFilePath())).toBe(false);
		setPluginSessionScope("com.example.a", null, false);
		expect(fs.readdirSync(home)).toEqual(["plugin-session-scope.json"]);
	});

	test("cached malformed bytes are preserved exactly before the next write", () => {
		const path = pluginSessionScopeFilePath();
		const raw = Buffer.from([0x7b, 0x00, 0xff, 0xfe, 0x0a]);
		fs.writeFileSync(path, raw);
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(true);
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(true);
		expect(fs.readdirSync(home)).toEqual(["plugin-session-scope.json"]);
		setPluginSessionScope("com.example.a", "narrator-1", false);
		const backups = fs.readdirSync(home).filter((name) => name.includes(".corrupt-"));
		expect(backups).toHaveLength(1);
		expect(backups.map((name) => fs.readFileSync(join(home, name)))).toEqual([raw]);
		expect(isPluginEnabledInSession("com.example.a", "narrator-1")).toBe(false);
	});

	test.each([
		"null",
		"[]",
		'{"narrators":[],"defaults":null}',
		'{"narrators":{"narrator-1":{"com.example.bad":"false"}},"defaults":{"com.example.a":false}}',
	])("preserves malformed shapes while retaining valid decisions: %s", (raw) => {
		fs.writeFileSync(pluginSessionScopeFilePath(), raw);
		const initial = readPluginSessionScope();
		setPluginSessionScope("com.example.b", "narrator-2", false);
		const backups = fs.readdirSync(home).filter((name) => name.includes(".corrupt-"));
		expect(backups).toHaveLength(1);
		expect(backups.map((name) => fs.readFileSync(join(home, name), "utf8"))).toEqual([raw]);
		expect(readPluginSessionScope().defaults).toEqual(initial.defaults);
	});

	test("corrupt backups remain unique even within the same millisecond", () => {
		const now = spyOn(Date, "now").mockReturnValue(123456789);
		try {
			for (const raw of ["first malformed file", "second malformed file"]) {
				fs.writeFileSync(pluginSessionScopeFilePath(), raw);
				invalidatePluginSessionScopeCache();
				setPluginSessionScope("com.example.a", null, false);
			}
		} finally {
			now.mockRestore();
		}
		const backups = fs.readdirSync(home).filter((name) => name.includes(".corrupt-"));
		expect(backups).toHaveLength(2);
		expect(backups.map((name) => fs.readFileSync(join(home, name), "utf8")).sort()).toEqual([
			"first malformed file",
			"second malformed file",
		]);
	});

	test("backup failure refuses replacement and a later retry preserves the original", () => {
		const path = pluginSessionScopeFilePath();
		const raw = "unparseable original";
		fs.writeFileSync(path, raw);
		readPluginSessionScope();
		const failure = new Error("injected backup failure");
		const copy = spyOn(fs, "copyFileSync").mockImplementation(() => {
			throw failure;
		});
		try {
			expect(() => setPluginSessionScope("com.example.a", null, false)).toThrow(failure);
		} finally {
			copy.mockRestore();
		}
		expect(fs.readFileSync(path, "utf8")).toBe(raw);
		expect(fs.readdirSync(home)).toEqual(["plugin-session-scope.json"]);
		setPluginSessionScope("com.example.a", null, false);
		const backups = fs.readdirSync(home).filter((name) => name.includes(".corrupt-"));
		expect(backups).toHaveLength(1);
		expect(backups.map((name) => fs.readFileSync(join(home, name), "utf8"))).toEqual([raw]);
	});

	test.each([
		"readFileSync",
		"statSync",
	] as const)("%s IO errors never allow replacing unreadable decisions", (operation) => {
		const path = pluginSessionScopeFilePath();
		setPluginSessionScope("com.example.a", null, false);
		const raw = fs.readFileSync(path);
		invalidatePluginSessionScopeCache();
		const failure = Object.assign(new Error("injected read failure"), { code: "EACCES" });
		const read = spyOn(fs, operation).mockImplementation(() => {
			throw failure;
		});
		try {
			expect(isPluginEnabledInSession("com.example.a", null)).toBe(true);
			expect(() => setPluginSessionScope("com.example.b", null, false)).toThrow(failure);
		} finally {
			read.mockRestore();
		}
		expect(fs.readFileSync(path)).toEqual(raw);
		expect(isPluginEnabledInSession("com.example.a", null)).toBe(false);
	});

	test.each([
		"readFileSync",
		"statSync",
	] as const)("a transient %s error aborts mutation before constructing an empty replacement", (operation) => {
		const path = pluginSessionScopeFilePath();
		setPluginSessionScope("com.example.a", null, false);
		const raw = fs.readFileSync(path);
		for (const mutate of [
			() => setPluginSessionScope("com.example.b", null, false),
			() => clearPluginSessionScopeFor("com.example.a"),
		]) {
			invalidatePluginSessionScopeCache();
			const failure = Object.assign(new Error("transient read failure"), { code: "EACCES" });
			const read = spyOn(fs, operation).mockImplementationOnce(() => {
				throw failure;
			});
			try {
				expect(mutate).toThrow(failure);
			} finally {
				read.mockRestore();
			}
			expect(fs.readFileSync(path)).toEqual(raw);
			expect(isPluginEnabledInSession("com.example.a", null)).toBe(false);
		}
	});

	test.each([
		false,
		true,
	])("rename failure cleans only its own temp and retains the source (corrupt=%s)", (corrupt) => {
		const path = pluginSessionScopeFilePath();
		if (corrupt) fs.writeFileSync(path, "original corrupt file");
		else setPluginSessionScope("com.example.a", null, false);
		const raw = fs.readFileSync(path);
		const unrelatedTemp = `${path}.other-writer.tmp`;
		fs.writeFileSync(unrelatedTemp, "other writer");
		const failure = new Error("injected rename failure");
		const rename = spyOn(fs, "renameSync").mockImplementation(() => {
			throw failure;
		});
		try {
			expect(() => setPluginSessionScope("com.example.a", null, true)).toThrow(failure);
		} finally {
			rename.mockRestore();
		}
		expect(fs.readFileSync(path)).toEqual(raw);
		expect(fs.readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([
			"plugin-session-scope.json.other-writer.tmp",
		]);
		expect(fs.readFileSync(unrelatedTemp, "utf8")).toBe("other writer");
		if (corrupt) {
			const backups = fs.readdirSync(home).filter((name) => name.includes(".corrupt-"));
			expect(backups).toHaveLength(1);
			expect(backups.map((name) => fs.readFileSync(join(home, name)))).toEqual([raw]);
		}
		setPluginSessionScope("com.example.a", null, true);
		expect(isPluginEnabledInSession("com.example.a", null)).toBe(true);
	});

	test("failed temp writes close and remove the owned file", () => {
		const path = pluginSessionScopeFilePath();
		setPluginSessionScope("com.example.a", null, false);
		const raw = fs.readFileSync(path);
		const failure = new Error("injected temp write failure");
		const write = spyOn(fs, "writeFileSync").mockImplementation(() => {
			throw failure;
		});
		try {
			expect(() => setPluginSessionScope("com.example.a", null, true)).toThrow(failure);
		} finally {
			write.mockRestore();
		}
		expect(fs.readFileSync(path)).toEqual(raw);
		expect(fs.readdirSync(home)).toEqual(["plugin-session-scope.json"]);
	});

	test("HOME switches never reuse a same-size same-mtime cache from another path", () => {
		const first = join(home, "first");
		const second = join(home, "second");
		fs.mkdirSync(first);
		fs.mkdirSync(second);
		const firstPath = join(first, "plugin-session-scope.json");
		const secondPath = join(second, "plugin-session-scope.json");
		const firstRaw = JSON.stringify({
			version: 1,
			narrators: {},
			defaults: { "com.example.a": false },
		});
		const secondRaw = JSON.stringify({
			version: 1,
			narrators: {},
			defaults: { "com.example.b": false },
		});
		fs.writeFileSync(firstPath, firstRaw);
		fs.writeFileSync(secondPath, secondRaw);
		const time = new Date("2025-01-01T00:00:00.000Z");
		fs.utimesSync(firstPath, time, time);
		fs.utimesSync(secondPath, time, time);
		expect(fs.statSync(firstPath).size).toBe(fs.statSync(secondPath).size);
		expect(fs.statSync(firstPath).mtimeMs).toBe(fs.statSync(secondPath).mtimeMs);
		process.env.NARRAFORK_HOME = first;
		expect(isPluginEnabledInSession("com.example.a", null)).toBe(false);
		process.env.NARRAFORK_HOME = second;
		expect(isPluginEnabledInSession("com.example.a", null)).toBe(true);
		expect(isPluginEnabledInSession("com.example.b", null)).toBe(false);
		setPluginSessionScope("com.example.c", null, false);
		expect(fs.readFileSync(firstPath, "utf8")).toBe(firstRaw);
		expect(readPluginSessionScope().defaults).toEqual({
			"com.example.b": false,
			"com.example.c": false,
		});
	});

	test("the refusal message names the plugin and the fix", () => {
		const message = sessionDisabledMessage("com.example.a", "narrator-1");
		expect(message).toContain("com.example.a");
		expect(message).toContain("narrator-1");
		expect(message).toContain("enabled=true");
	});
});
