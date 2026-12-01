import { spawn } from "node:child_process";
import { resolve } from "node:path";

export const WORKTREE_LIFECYCLE_TEST_FILES = Object.freeze([
	"server/lib/platform-path.test.ts",
	"server/lib/agent/execution/__tests__/path-semantics.test.ts",
	"server/services/tree-snapshot-paths.test.ts",
	"server/services/resource-protection-index.test.ts",
	"server/services/resource-protection-production.test.ts",
	"server/services/narrator-worktree-resources.test.ts",
	"server/services/worktree-lifecycle-guard.test.ts",
	"server/services/worktree-lifecycle-guard.integration.test.ts",
	"server/services/worktree-tree-snapshot.test.ts",
	"server/services/snapshot-revert-tree.test.ts",
	"server/services/snapshot-capture-receipts.test.ts",
	"server/services/narrator-tree-snapshot-hooks.test.ts",
	"server/services/__tests__/subagent-tree-snapshot-hooks.test.ts",
	"server/services/__tests__/tool-edit-preview.test.ts",
	"server/lib/spawn-stream.test.ts",
	"server/lib/spawn-kill.test.ts",
	"tests/scripts/worktree-protection-workflow.test.ts",
]);

// Leave room for installation and cancellation inside the workflow's 20-minute job.
export const WORKTREE_LIFECYCLE_BUDGET_MS = 18 * 60 * 1_000;
const KILL_GRACE_MS = 1_000;

type ExecutionOptions = { cwd: string; signal: AbortSignal };
type Execute = (command: readonly string[], options: ExecutionOptions) => Promise<number>;
type RunnerOptions = {
	cwd?: string;
	files?: readonly string[];
	execute?: Execute;
	signal?: AbortSignal;
	budgetMs?: number;
	log?: (message: string) => void;
};

/** Each file gets a fresh OS process; output streams straight to the CI log. */
export const executeLifecycleTest: Execute = (command, { cwd, signal }) => {
	signal.throwIfAborted();
	return new Promise((resolveExit, reject) => {
		const child = spawn(command[0], command.slice(1), { cwd, stdio: "inherit" });
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const stop = () => {
			if (child.exitCode !== null || child.signalCode !== null || killTimer) return;
			// Only this child is ours; never enumerate or kill unrelated Bun processes.
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
		};
		const cleanup = () => {
			clearTimeout(killTimer);
			signal.removeEventListener("abort", stop);
		};
		child.once("error", (error) => {
			cleanup();
			reject(error);
		});
		child.once("close", (code) => {
			cleanup();
			resolveExit(code ?? 1);
		});
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
	});
};

export async function runWorktreeLifecycleTests(options: RunnerOptions = {}): Promise<number> {
	const files = [...(options.files ?? WORKTREE_LIFECYCLE_TEST_FILES)];
	const budgetMs = options.budgetMs ?? WORKTREE_LIFECYCLE_BUDGET_MS;
	if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > WORKTREE_LIFECYCLE_BUDGET_MS) {
		throw new Error(`budgetMs must be between 1 and ${WORKTREE_LIFECYCLE_BUDGET_MS}`);
	}
	if (files.length === 0 || new Set(files).size !== files.length) {
		throw new Error("Test files must be nonempty and unique");
	}
	const cwd = options.cwd ?? process.cwd();
	const execute = options.execute ?? executeLifecycleTest;
	const log = options.log ?? console.log;
	const controller = new AbortController();
	const deadline = performance.now() + budgetMs;
	let timedOut = false;
	const cancel = () => controller.abort(options.signal?.reason);
	const expire = () => {
		timedOut = true;
		controller.abort(new Error("Lifecycle test budget exhausted"));
	};
	const stopped = () => {
		if (!controller.signal.aborted && performance.now() >= deadline) expire();
		return controller.signal.aborted;
	};
	options.signal?.addEventListener("abort", cancel, { once: true });
	if (options.signal?.aborted) cancel();
	const timer = setTimeout(expire, budgetMs);
	const failures: string[] = [];
	let completed = 0;
	try {
		for (const file of files) {
			if (stopped()) break;
			log(`[lifecycle] START ${completed + 1}/${files.length} ${file}`);
			try {
				// An absolute path selects exactly this file, never a Bun name/path filter.
				const code = await execute([process.execPath, "test", "--isolate", resolve(cwd, file)], {
					cwd,
					signal: controller.signal,
				});
				completed++;
				if (code !== 0) {
					failures.push(file);
					log(`[lifecycle] FAIL ${file} (exit ${code})`);
				} else {
					log(`[lifecycle] PASS ${file}`);
				}
			} catch (error) {
				completed++;
				failures.push(file);
				log(`[lifecycle] FAIL ${file}: ${String(error)}`);
			}
			if (stopped()) break;
		}
		log(`[lifecycle] Completed ${completed}/${files.length}; failed ${failures.length}`);
		for (const file of failures) log(`[lifecycle] Failed file: ${file}`);
		if (stopped()) {
			log(`[lifecycle] STOP ${timedOut ? "total budget exhausted" : "cancelled"}`);
			return timedOut ? 124 : 130;
		}
		return failures.length === 0 ? 0 : 1;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", cancel);
	}
}

if (import.meta.main) {
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	let code = 1;
	try {
		if (process.argv.length !== 2) throw new Error("This runner accepts no arguments");
		code = await runWorktreeLifecycleTests({ signal: controller.signal });
	} catch (error) {
		console.error(error);
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
	}
	process.exit(code);
}
