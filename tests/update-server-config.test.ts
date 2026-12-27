import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addToken,
	findTokenByPlain,
	getConfig,
	initConfig,
	removeToken,
} from "../update-server/lib/config";

let directory: string;
let path: string;
let admin: string;

beforeEach(async () => {
	directory = fs.mkdtempSync(join(tmpdir(), "nf-update-config-"));
	path = join(directory, "config.json");
	const { adminToken } = await initConfig(path);
	if (!adminToken) throw new Error("Expected a fresh private config");
	admin = adminToken;
});

afterEach(() => {
	fs.rmSync(directory, { recursive: true, force: true });
});

describe("atomic update server config", () => {
	test("add and revoke publish matching disk and token lookup snapshots across reloads", async () => {
		const { id, token } = await addToken("fixture", "upload");
		const saved = fs.readFileSync(path, "utf8");
		expect(saved).not.toContain(token);
		expect(JSON.parse(saved)).toEqual(getConfig());
		expect(await findTokenByPlain(token)).toMatchObject({ id, role: "upload" });
		await initConfig(path);
		expect(await findTokenByPlain(token)).toMatchObject({ id });
		expect(removeToken(id)).toBe(true);
		expect(removeToken(id)).toBe(false);
		expect(await findTokenByPlain(token)).toBeNull();
		await initConfig(path);
		expect(await findTokenByPlain(token)).toBeNull();
		expect(await findTokenByPlain(admin)).toMatchObject({ role: "admin" });
		expect(fs.readdirSync(directory)).toEqual(["config.json"]);
	});

	test.each([
		"write",
		"rename",
	])("failed %s leaves old bytes, tokens and lookup intact", async (stage) => {
		const { id, token } = await addToken("fixture", "upload");
		const previous = getConfig();
		const bytes = fs.readFileSync(path, "utf8");
		const failure = new Error(`injected ${stage} failure`);
		const operation =
			stage === "write"
				? spyOn(fs, "writeFileSync").mockImplementation((fd) => {
						if (typeof fd !== "number") throw new Error("Expected an exclusive temporary file");
						fs.writeSync(fd, '{"tokens":[');
						throw failure;
					})
				: spyOn(fs, "renameSync").mockImplementation(() => {
						throw failure;
					});
		try {
			await expect(addToken("rejected", "upload")).rejects.toThrow(failure);
			expect(() => removeToken(id)).toThrow(failure);
			await expect(initConfig(join(directory, "second.json"))).rejects.toThrow(failure);
		} finally {
			operation.mockRestore();
		}
		expect(getConfig()).toBe(previous);
		expect(getConfig()).toEqual(JSON.parse(bytes));
		expect(await findTokenByPlain(admin)).toMatchObject({ role: "admin" });
		expect(await findTokenByPlain(token)).toMatchObject({ id });
		expect(fs.readFileSync(path, "utf8")).toBe(bytes);
		expect(fs.readdirSync(directory)).toEqual(["config.json"]);
		await initConfig(path);
		expect(await findTokenByPlain(token)).toMatchObject({ id });
		expect(removeToken(id)).toBe(true);
		expect(await findTokenByPlain(token)).toBeNull();
	});
});
