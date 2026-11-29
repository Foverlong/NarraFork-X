import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	clearGlobalInstructionBlock,
	GLOBAL_INSTRUCTION_BACKUP_SUFFIX,
	listInstructionBlockPlugins,
	MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS,
	readGlobalInstructionBlock,
	resolveGlobalInstructionPath,
	writeGlobalInstructionBlock,
} from "../global-instruction-block";

/**
 * The marker section is the only thing standing between a plugin and the user's own
 * instruction file, so these tests are about what is NOT modified as much as what is.
 *
 * Writable candidates all live under `$HOME`, and the resolution refuses anything else, so the
 * suite points `HOME`-derived candidates at a temp directory by driving the explicit `file`
 * argument with a path inside home. That keeps every write on a real candidate without touching
 * the developer's own `~/.agents/AGENTS.md`.
 */
const ORIGINAL_CODEX_HOME = process.env.CODEX_HOME;
const PLUGIN = "com.example.rules";
const OTHER = "com.example.other";

let sandbox: string;

/**
 * A real candidate path that the containment check accepts, in a directory this test owns.
 *
 * The suite runner gives every test its own `$HOME` (`narrafork-test-*`), so `~/.agents/AGENTS.md`
 * is both the highest-priority candidate and a path that cannot touch the developer's own file.
 * Writing the file therefore needs the directory created first — which is exactly what the module
 * must do for a fresh install anyway.
 */
function candidatePath(name = "AGENTS.md"): string {
	const path = join(homedir(), ".agents", name);
	mkdirSync(dirname(path), { recursive: true });
	return path;
}

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "narrafork-instructions-"));
});

afterEach(() => {
	if (ORIGINAL_CODEX_HOME === undefined) delete process.env.CODEX_HOME;
	else process.env.CODEX_HOME = ORIGINAL_CODEX_HOME;
	rmSync(sandbox, { recursive: true, force: true });
	for (const name of ["AGENTS.md", "AGENTS.override.md", "AGENT.md"]) {
		const path = join(homedir(), ".agents", name);
		rmSync(path, { force: true });
		rmSync(`${path}${GLOBAL_INSTRUCTION_BACKUP_SUFFIX}`, { force: true });
	}
});

describe("resolveGlobalInstructionPath", () => {
	test("accepts a path that is a global prompt candidate", () => {
		const path = candidatePath();
		expect(resolveGlobalInstructionPath(path).writable).toBe(true);
	});

	test("refuses a path the endpoint itself could not write", () => {
		// The point of the refusal is containment: `~/.ssh/authorized_keys` is inside home and is not
		// a candidate, so it must not become a plugin-writable instruction file.
		expect(() =>
			resolveGlobalInstructionPath(join(homedir(), ".ssh", "authorized_keys")),
		).toThrow();
		expect(() => resolveGlobalInstructionPath(join(sandbox, "AGENTS.md"))).toThrow();
	});
});

describe("writeGlobalInstructionBlock", () => {
	test("appends a marked section and keeps the user's text byte for byte", () => {
		const path = candidatePath();
		writeFileSync(path, "# 我的全局提示\n\n不要删我。\n", "utf8");

		const result = writeGlobalInstructionBlock(PLUGIN, "## 规程\n第一条。", path);
		const text = readFileSync(path, "utf8");

		expect(result.createdFile).toBe(false);
		expect(result.replaced).toBe(false);
		expect(text).toContain("不要删我。");
		expect(text).toContain(`<!-- narrafork:block plugin="${PLUGIN}" -->`);
		expect(text).toContain("<!-- narrafork:block-end -->");
		expect(text).toContain("第一条。");
	});

	test("leaves a backup of the pre-plugin content and never replaces it", () => {
		const path = candidatePath();
		writeFileSync(path, "original\n", "utf8");
		const first = writeGlobalInstructionBlock(PLUGIN, "one", path);
		expect(first.backupPath).toBe(`${path}${GLOBAL_INSTRUCTION_BACKUP_SUFFIX}`);
		expect(readFileSync(first.backupPath ?? "", "utf8")).toBe("original\n");

		writeGlobalInstructionBlock(PLUGIN, "two", path);
		expect(readFileSync(`${path}${GLOBAL_INSTRUCTION_BACKUP_SUFFIX}`, "utf8")).toBe("original\n");
	});

	test("replaces its own section in place and keeps a second plugin's section intact", () => {
		const path = candidatePath();
		writeFileSync(path, "user text\n", "utf8");
		writeGlobalInstructionBlock(OTHER, "other rules", path);
		writeGlobalInstructionBlock(PLUGIN, "first", path);
		writeGlobalInstructionBlock(PLUGIN, "second", path);

		const text = readFileSync(path, "utf8");
		expect(text.split(`plugin="${PLUGIN}"`).length - 1).toBe(1);
		expect(text).toContain("second");
		expect(text).not.toContain("first");
		expect(text).toContain("other rules");
		expect(text).toContain("user text");
		expect(listInstructionBlockPlugins(text)).toEqual([OTHER, PLUGIN]);
	});

	test("creates the file and its directory when the candidate does not exist yet", () => {
		const path = candidatePath();
		rmSync(path, { force: true });
		const result = writeGlobalInstructionBlock(PLUGIN, "only block", path);
		expect(result.createdFile).toBe(true);
		expect(existsSync(path)).toBe(true);
	});

	test("refuses an empty section and one past the character ceiling", () => {
		const path = candidatePath();
		expect(() => writeGlobalInstructionBlock(PLUGIN, "   ", path)).toThrow();
		const tooLong = "x".repeat(MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS + 1);
		expect(() => writeGlobalInstructionBlock(PLUGIN, tooLong, path)).toThrow();
	});
});

describe("readGlobalInstructionBlock", () => {
	test("reports the section without modifying the file", () => {
		const path = candidatePath();
		writeFileSync(path, "before\n", "utf8");
		writeGlobalInstructionBlock(PLUGIN, "rules here", path);
		const before = readFileSync(path, "utf8");

		const state = readGlobalInstructionBlock(PLUGIN, path);
		expect(state.hasBlock).toBe(true);
		expect(state.blockText).toContain("rules here");
		expect(state.blockChars).toBeGreaterThan(0);
		expect(state.fileChars).toBeGreaterThan(state.blockChars);
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	test("reports a missing file as absent rather than throwing", () => {
		const path = candidatePath("AGENTS.override.md");
		rmSync(path, { force: true });
		const state = readGlobalInstructionBlock(PLUGIN, path);
		expect(state.exists).toBe(false);
		expect(state.hasBlock).toBe(false);
		expect(state.blockText).toBeNull();
	});
});

describe("clearGlobalInstructionBlock", () => {
	test("removes only its own section", () => {
		const path = candidatePath();
		writeFileSync(path, "user text\n", "utf8");
		writeGlobalInstructionBlock(OTHER, "other rules", path);
		writeGlobalInstructionBlock(PLUGIN, "mine", path);

		const cleared = clearGlobalInstructionBlock(PLUGIN, path);
		const text = readFileSync(path, "utf8");

		expect(cleared.changed).toBe(true);
		expect(cleared.deletedFile).toBe(false);
		expect(text).not.toContain("mine");
		expect(text).toContain("other rules");
		expect(text).toContain("user text");
	});

	test("deletes a file the plugin created once its section is the only content", () => {
		const path = candidatePath();
		rmSync(path, { force: true });
		writeGlobalInstructionBlock(PLUGIN, "only mine", path);
		const cleared = clearGlobalInstructionBlock(PLUGIN, path);
		expect(cleared.deletedFile).toBe(true);
		expect(existsSync(path)).toBe(false);
	});

	test("keeps a user-owned file that only held the section", () => {
		const path = candidatePath();
		writeFileSync(path, "", "utf8");
		writeGlobalInstructionBlock(PLUGIN, "only mine", path);
		const cleared = clearGlobalInstructionBlock(PLUGIN, path);
		expect(cleared.changed).toBe(true);
		expect(cleared.deletedFile).toBe(false);
		expect(existsSync(path)).toBe(true);
	});

	test("is a no-op when there is nothing to clear", () => {
		const path = candidatePath();
		rmSync(path, { force: true });
		expect(clearGlobalInstructionBlock(PLUGIN, path).reason).toBe("no-file");
		writeFileSync(path, "user text\n", "utf8");
		expect(clearGlobalInstructionBlock(PLUGIN, path).reason).toBe("no-block");
	});
});
