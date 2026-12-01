import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	WORKTREE_LIFECYCLE_BUDGET_MS,
	WORKTREE_LIFECYCLE_TEST_FILES,
} from "../../scripts/run-worktree-lifecycle-tests";

type Step = {
	uses?: string;
	run?: string;
	if?: string;
	"continue-on-error"?: boolean;
	with?: Record<string, string>;
};
type Workflow = {
	on: { push: { paths: string[] }; pull_request: { paths: string[] } };
	permissions: { contents: string };
	jobs: Record<
		string,
		{
			"runs-on": string;
			"timeout-minutes": number;
			"continue-on-error"?: boolean;
			strategy: { "fail-fast": boolean; matrix: { os: string[] } };
			steps: Step[];
		}
	>;
};
const root = resolve(import.meta.dir, "../..");
const workflowPath = ".github/workflows/worktree-protection-lifecycle.yml";
const workflow = Bun.YAML.parse(readFileSync(join(root, workflowPath), "utf8")) as Workflow;
const lane = workflow.jobs.lifecycle;
const relatedTests = [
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
];

describe("worktree protection lifecycle CI", () => {
	test("runs the same strict native regression on Linux, macOS, and Windows", () => {
		expect(lane.strategy.matrix.os).toEqual(["ubuntu-latest", "macos-latest", "windows-latest"]);
		expect(lane.strategy["fail-fast"]).toBe(false);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JS.
		expect(lane["runs-on"]).toBe("${{ matrix.os }}");
		expect(lane["timeout-minutes"]).toBe(20);
		expect(lane["continue-on-error"]).toBeUndefined();
		expect(workflow.permissions.contents).toBe("read");
	});

	test("keeps every related isolated test without retries or error suppression", () => {
		const steps = lane.steps.filter((entry) =>
			entry.run?.includes("scripts/run-worktree-lifecycle-tests.ts"),
		);
		expect(steps).toHaveLength(1);
		const step = steps[0];
		expect(step.if).toBeUndefined();
		expect(step["continue-on-error"]).toBeUndefined();
		expect(step.run?.trim().split(/\s+/)).toEqual([
			"bun",
			"scripts/run-worktree-lifecycle-tests.ts",
		]);
		expect(WORKTREE_LIFECYCLE_TEST_FILES).toEqual(relatedTests);
		expect(WORKTREE_LIFECYCLE_TEST_FILES).toHaveLength(17);
		expect(new Set(WORKTREE_LIFECYCLE_TEST_FILES).size).toBe(17);
		expect(WORKTREE_LIFECYCLE_BUDGET_MS).toBe(18 * 60 * 1_000);
		expect(WORKTREE_LIFECYCLE_BUDGET_MS).toBeLessThan(lane["timeout-minutes"] * 60 * 1_000);
		for (const path of relatedTests) expect(existsSync(join(root, path)), path).toBe(true);
	});

	test("every changed implementation and consuming test triggers its native lane", () => {
		for (const event of ["push", "pull_request"] as const) {
			for (const path of [
				workflowPath,
				"scripts/run-worktree-lifecycle-tests.ts",
				"tests/scripts/worktree-lifecycle-runner.test.ts",
				"server/db/resource-protection-index.ts",
				"server/lib/agent/execution/path-semantics.ts",
				"server/lib/agent/execution/local-backend.ts",
				"server/lib/platform-path.ts",
				"server/lib/spawn.ts",
				"server/services/resource-protection-index.ts",
				"server/services/tree-snapshot-paths.ts",
				"server/services/worktree-lifecycle-guard.ts",
				"server/services/worktree-tree-snapshot.ts",
				"server/services/tool-edit-preview.ts",
				...relatedTests,
			]) {
				expect(
					workflow.on[event].paths.some((pattern) => new Bun.Glob(pattern).match(path)),
					`${event}: ${path}`,
				).toBe(true);
			}
		}
	});

	test("uses the repository Bun version and frozen dependency installation", () => {
		const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		const setup = lane.steps.find((step) => step.uses === "oven-sh/setup-bun@v2");
		expect(setup?.with?.["bun-version"]).toBe(pkg.packageManager.replace(/^bun@/, ""));
		expect(setup?.with?.["bun-version"]).toBe("1.4.3");
		const installIndex = lane.steps.findIndex(
			(step) => step.run === "bun install --frozen-lockfile",
		);
		const testIndex = lane.steps.findIndex(
			(step) => step.run === "bun scripts/run-worktree-lifecycle-tests.ts",
		);
		expect(installIndex).toBeGreaterThanOrEqual(0);
		expect(testIndex).toBeGreaterThan(installIndex);
		for (const step of lane.steps) {
			expect(step["continue-on-error"]).toBeUndefined();
			expect(step.if).toBeUndefined();
			expect(step.run ?? "").not.toMatch(
				/\|\|\s*(?:true|:)|exit\s+0|--retry|--test-name|--timeout|--skip|--bail/,
			);
		}
	});
});
