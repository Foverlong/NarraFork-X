import { describe, expect, test } from "bun:test";
import { existsSync, watch } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	executeLifecycleTest,
	runWorktreeLifecycleTests,
	WORKTREE_LIFECYCLE_BUDGET_MS,
	WORKTREE_LIFECYCLE_TEST_FILES,
} from "../../scripts/run-worktree-lifecycle-tests";

const runnerUrl = pathToFileURL(
	resolve(import.meta.dir, "../../scripts/run-worktree-lifecycle-tests.ts"),
).href;

async function withFixture(run: (cwd: string) => Promise<void>) {
	const cwd = await mkdtemp(join(tmpdir(), "worktree-lifecycle-runner-"));
	try {
		await run(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

describe("worktree lifecycle process runner", () => {
	test("runs the fixed 17 files sequentially exactly once with unchanged Bun test arguments", async () => {
		const calls: string[][] = [];
		let active = 0;
		const cwd = resolve("fixture workspace");
		const code = await runWorktreeLifecycleTests({
			cwd,
			log: () => {},
			execute: async (command, options) => {
				expect(active++).toBe(0);
				expect(options.cwd).toBe(cwd);
				expect(options.signal.aborted).toBe(false);
				calls.push([...command]);
				await Promise.resolve();
				active--;
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(calls).toEqual(
			WORKTREE_LIFECYCLE_TEST_FILES.map((file) => [
				process.execPath,
				"test",
				"--isolate",
				resolve(cwd, file),
			]),
		);
		expect(calls).toHaveLength(17);
		expect(new Set(calls.map((command) => command[3])).size).toBe(17);
	});

	test("records failures and launch errors, continues every remaining file, and returns nonzero", async () => {
		const calls: string[] = [];
		const messages: string[] = [];
		const code = await runWorktreeLifecycleTests({
			log: (message) => messages.push(message),
			execute: async (command) => {
				calls.push(command[3]);
				if (calls.length === 1) return 7;
				if (calls.length === 2) throw new Error("fixture launch failure");
				return 0;
			},
		});
		expect(code).toBe(1);
		expect(calls).toEqual(WORKTREE_LIFECYCLE_TEST_FILES.map((file) => resolve(file)));
		expect(messages).toContain(`[lifecycle] FAIL ${WORKTREE_LIFECYCLE_TEST_FILES[0]} (exit 7)`);
		expect(messages.join("\n")).toContain("fixture launch failure");
		expect(messages).toContain("[lifecycle] Completed 17/17; failed 2");
	});

	test("does not start a file when already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();
		let calls = 0;
		const code = await runWorktreeLifecycleTests({
			signal: controller.signal,
			log: () => {},
			execute: async () => {
				calls++;
				return 0;
			},
		});
		expect(code).toBe(130);
		expect(calls).toBe(0);
	});

	test("cancellation prevents the next file even if the current executor returns success", async () => {
		const controller = new AbortController();
		let calls = 0;
		const code = await runWorktreeLifecycleTests({
			signal: controller.signal,
			log: () => {},
			execute: async () => {
				calls++;
				controller.abort();
				return 0;
			},
		});
		expect(code).toBe(130);
		expect(calls).toBe(1);
	});

	test("the total budget aborts the current execution and prevents subsequent files", async () => {
		let calls = 0;
		const messages: string[] = [];
		const code = await runWorktreeLifecycleTests({
			budgetMs: 10,
			log: (message) => messages.push(message),
			execute: async (_command, { signal }) => {
				calls++;
				await new Promise<void>((done) => {
					if (signal.aborted) done();
					else signal.addEventListener("abort", () => done(), { once: true });
				});
				return 0;
			},
		});
		expect(code).toBe(124);
		expect(calls).toBe(1);
		expect(messages).toContain("[lifecycle] STOP total budget exhausted");
	});

	test("rejects duplicate files and budgets outside the job allowance", async () => {
		await expect(runWorktreeLifecycleTests({ files: ["a.test.ts", "a.test.ts"] })).rejects.toThrow(
			"unique",
		);
		for (const budgetMs of [
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			WORKTREE_LIFECYCLE_BUDGET_MS + 1,
		]) {
			await expect(runWorktreeLifecycleTests({ budgetMs })).rejects.toThrow("budgetMs");
		}
	});

	test("real failing Bun test exits nonzero while every fixture runs once in a separate process", async () => {
		await withFixture(async (cwd) => {
			const files = ["first.test.ts", "failure.test.ts", "last.test.ts"];
			for (const [index, file] of files.entries()) {
				await writeFile(
					join(cwd, file),
					`import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
test("fixture ${index}", () => {
  appendFileSync("calls.jsonl", JSON.stringify({ file: ${JSON.stringify(file)}, pid: process.pid }) + "\\n");
  expect(${index === 1 ? 1 : 0}).toBe(0);
});`,
				);
			}
			const entry = join(cwd, "run.ts");
			await writeFile(
				entry,
				`import { runWorktreeLifecycleTests } from ${JSON.stringify(runnerUrl)};
process.exit(await runWorktreeLifecycleTests({ cwd: import.meta.dir, files: ${JSON.stringify(files)} }));`,
			);
			const code = await executeLifecycleTest([process.execPath, entry], {
				cwd,
				signal: AbortSignal.timeout(4_000),
			});
			expect(code).toBe(1);
			const calls = (await readFile(join(cwd, "calls.jsonl"), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { file: string; pid: number });
			expect(calls.map((call) => call.file)).toEqual(files);
			expect(new Set(calls.map((call) => call.pid)).size).toBe(3);
		});
	});

	test("cancelling a running real child waits for its exit and never launches the next file", async () => {
		await withFixture(async (cwd) => {
			await writeFile(
				join(cwd, "waiting.test.ts"),
				`import { test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
test("wait for cancellation", async () => {
  writeFileSync("ready.tmp", String(process.pid));
  renameSync("ready.tmp", "ready");
  await new Promise(() => {});
});`,
			);
			await writeFile(
				join(cwd, "later.test.ts"),
				`import { writeFileSync } from "node:fs"; writeFileSync("unexpected", "ran");`,
			);
			const controller = new AbortController();
			const watcher = watch(cwd, (_event, filename) => {
				if (filename === "ready") controller.abort();
			});
			// Bound fixture setup failure too; no fixed delay determines cancellation.
			const timer = setTimeout(() => controller.abort(), 2_000);
			try {
				const code = await runWorktreeLifecycleTests({
					cwd,
					files: ["waiting.test.ts", "later.test.ts"],
					signal: controller.signal,
					log: () => {},
				});
				expect(code).toBe(130);
				const pid = Number(await readFile(join(cwd, "ready"), "utf8"));
				expect(pid).toBeGreaterThan(0);
				expect(() => process.kill(pid, 0)).toThrow();
				expect(existsSync(join(cwd, "unexpected"))).toBe(false);
			} finally {
				clearTimeout(timer);
				watcher.close();
			}
		});
	});
});
