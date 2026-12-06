import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	publishRebuild,
	rebuildAssets,
	rebuildPlan,
} from "../../scripts/lib/ci-release-windows-rebuild";
import type { GhRunner } from "../../scripts/lib/github-release";

const plan = rebuildPlan("0.9.20", "0123456789abcdef0123456789abcdef01234567", "example/fork");
const { tag, commit, repository } = plan;
const batch = "123-1";
const assets = [
	...plan.matrix.flatMap(({ binary }) => [binary, `${binary}.metadata.json`]),
	"SHA256SUMS",
].map((name, i) => ({ name, path: `/dist/${name}`, sha256: i.toString().repeat(64), size: i + 1 }));
const remote = assets.map(({ name, size, sha256 }) => ({
	name,
	size,
	state: "uploaded",
	digest: `sha256:${sha256}`,
}));
const body = `Windows rebuild of NarraFork ${plan.version} from ${repository}@${commit}.`;

function draft() {
	return {
		id: 12,
		tag_name: tag,
		draft: true,
		prerelease: true,
		body,
		assets: [] as typeof remote,
	};
}
function github(initial: ReturnType<typeof draft> | null, tagCommit: string | null = commit) {
	const writes: string[][] = [];
	const state = { release: initial, tagCommit, canonicalDraft: false, corruptUpload: false };
	const api = `repos/${repository}/`;
	const run: GhRunner = (args) => {
		const [command, route] = args;
		if (command === "api" && !args.includes("--method")) {
			if (route === `${api}environments/release`)
				return JSON.stringify({
					name: "release",
					protection_rules: [
						{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: 1 } }] },
					],
					deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
				});
			if (route.startsWith(`${api}environments/release/deployment-branch-policies`))
				return JSON.stringify({
					branch_policies: [{ name: "main", type: "branch" }],
					total_count: 1,
				});
			if (route === `${api}git/trees/${commit}`)
				return JSON.stringify({ truncated: false, tree: [] });
			if (route === `${api}releases/tags/v${plan.version}`)
				return JSON.stringify({
					...draft(),
					tag_name: `v${plan.version}`,
					draft: state.canonicalDraft,
				});
			if (route.startsWith(`${api}releases?`)) return "[]";
			if ([`${api}releases/tags/${tag}`, `${api}releases/12`].includes(route)) {
				if (!state.release) throw new Error("HTTP 404");
				return JSON.stringify(state.release);
			}
			if (route === `${api}git/ref/tags/${tag}`) {
				if (!state.tagCommit) throw new Error("HTTP 404");
				return JSON.stringify({ object: { type: "commit", sha: state.tagCommit } });
			}
		} else {
			writes.push(args);
			if (
				command === "api" &&
				route === `${api}git/refs` &&
				!state.tagCommit &&
				args.includes(`ref=refs/tags/${tag}`) &&
				args.includes(`sha=${commit}`) &&
				args.includes("POST")
			)
				state.tagCommit = commit;
			else if (
				command === "api" &&
				route === `${api}releases` &&
				!state.release &&
				[
					"POST",
					`tag_name=${tag}`,
					`name=${tag}`,
					`body=${body}`,
					"draft=true",
					"prerelease=true",
					"make_latest=false",
				].every((flag) => args.includes(flag))
			) {
				state.release = draft();
				return JSON.stringify(state.release);
			} else if (
				command === "api" &&
				route.startsWith(`https://uploads.github.com/${api}releases/12/assets?name=`) &&
				state.release?.draft
			) {
				const assetName = new URL(route).searchParams.get("name");
				const asset = remote.find(({ name }) => name === assetName);
				if (
					!asset ||
					!args.includes("POST") ||
					args.at(-1) !== `/dist/${asset.name}` ||
					!args.includes(`Content-Length: ${asset.size}`)
				)
					throw new Error("Unexpected upload");
				state.release.assets.push(state.corruptUpload ? { ...asset, digest: "bad" } : asset);
			} else if (
				command === "api" &&
				route === `${api}releases/12` &&
				state.release?.draft &&
				["PATCH", "draft=false", "prerelease=true", "make_latest=false"].every((flag) =>
					args.includes(flag),
				)
			)
				state.release.draft = false;
			else throw new Error(`Unexpected write: ${args}`);
			return "";
		}
		throw new Error(`Unexpected read: ${args}`);
	};
	return { run, writes, state };
}

test("only the default-main dispatch may publish the exact CI and native-smoked commit", async () => {
	const workflow = Bun.YAML.parse(
		await readFile(join(import.meta.dir, "../../.github/workflows/windows-rebuild.yml"), "utf8"),
	) as {
		on: { workflow_dispatch: { inputs: { publish: { default: boolean } } } };
		permissions: Record<string, string>;
		jobs: Record<
			string,
			{
				environment?: string;
				permissions?: Record<string, string>;
				if?: string;
				needs?: string[];
				uses?: string;
				with?: Record<string, string>;
				steps?: { uses?: string; run?: string; with?: Record<string, string | boolean> }[];
			}
		>;
	};
	const jobs = workflow.jobs;
	expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
	expect(workflow.on.workflow_dispatch.inputs.publish.default).toBe(false);
	expect(workflow.permissions).toEqual({ contents: "read" });
	expect(
		Object.entries(jobs)
			.filter(([, job]) => job.environment || job.permissions)
			.map(([key]) => key),
	).toEqual(["publish"]);
	expect(jobs.publish.environment).toBe("release");
	expect(jobs.publish.permissions).toEqual({ contents: "write" });
	expect(jobs.publish.if).toContain(
		"inputs.publish && github.ref == 'refs/heads/main' && github.event.repository.default_branch == 'main'",
	);
	expect(jobs.verify.uses).toBe("./.github/workflows/ci.yml");
	expect(jobs.verify.with?.["checkout-ref"]).toBe(`\${{ github.sha }}`);
	expect(jobs.build.needs).toContain("verify");
	expect(jobs.smoke.needs).toContain("build");
	expect(jobs.publish.needs).toContain("smoke");
	for (const job of Object.values(jobs)) {
		for (const step of job.steps ?? []) {
			if (step.uses) expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
			if (step.uses?.startsWith("actions/checkout@"))
				expect(step.with).toEqual({ ref: `\${{ github.sha }}`, "persist-credentials": false });
			if (step.uses?.startsWith("actions/download-artifact@"))
				expect(step.with?.["digest-mismatch"]).toBe("error");
		}
	}
});

test("freezes the exact Windows targets and native runners, rejecting invalid identity", () => {
	expect(tag).toBe("windows-rebuild-0.9.20-0123456789ab");
	expect(plan.matrix.map(({ target, smokeRunner }) => [target, smokeRunner])).toEqual([
		["windows-x64", "windows-2022"],
		["windows-x64-baseline", "windows-2022"],
		["windows-arm64", "windows-11-arm"],
	]);
	expect(() => rebuildPlan("v0.9.20", commit, repository)).toThrow();
	expect(() => rebuildPlan("0.9.20", "main", repository)).toThrow();
});

test("verifies all six actual files including sidecars, and seals their hashes in the seventh", async () => {
	const root = await mkdtemp(join(tmpdir(), "nf-windows-rebuild-"));
	try {
		for (const { binary, platform, target } of plan.matrix) {
			const dir = join(root, `rebuild-${batch}-${target}`);
			await mkdir(dir);
			await writeFile(join(dir, binary), target);
			await writeFile(
				join(dir, `${binary}.metadata.json`),
				JSON.stringify({
					name: binary,
					platform,
					target: `bun-${target}`,
					version: plan.version,
					commit: commit.slice(0, 8),
					repository,
					size: target.length,
					sha256: createHash("sha256").update(target).digest("hex"),
					sha512: createHash("sha512").update(target).digest("base64"),
				}),
			);
		}
		const files = await rebuildAssets(plan, root, batch);
		expect(files.map(({ name }) => name).sort()).toEqual(assets.map(({ name }) => name).sort());
		const sums = await readFile(join(root, "SHA256SUMS"), "utf8");
		for (const file of files.filter(({ name }) => name !== "SHA256SUMS"))
			expect(sums).toContain(
				`${createHash("sha256")
					.update(await readFile(file.path))
					.digest("hex")}  ${file.name}\n`,
			);
		await expect(rebuildAssets(plan, root, batch)).rejects.toThrow("Unexpected or missing");
		await rm(join(root, "SHA256SUMS"));
		const { target, binary } = plan.matrix[0];
		await writeFile(join(root, `rebuild-${batch}-${target}`, binary), "tampered");
		await expect(rebuildAssets(plan, root, batch)).rejects.toThrow("Release metadata");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("creates a new tag and draft, publishes verified assets and repeats without writing", async () => {
	const gh = github(null, null);
	// During initial publication GitHub can return 404 for the tag and omit the draft from lists.
	await publishRebuild(plan, assets, (args) => {
		if (gh.state.release?.draft && args[1] === `repos/${repository}/releases/tags/${tag}`)
			throw new Error("HTTP 404");
		return gh.run(args);
	});
	expect(gh.state.release?.draft).toBe(false);
	expect(gh.state.release?.assets).toHaveLength(7);
	expect(gh.writes).toHaveLength(10);
	gh.writes.length = 0;
	await publishRebuild(plan, assets, gh.run);
	expect(gh.writes).toHaveLength(0);
});

test("resumes only matching draft assets and rechecks them before promotion", async () => {
	const matching = github({ ...draft(), assets: remote.slice(0, 4) });
	await publishRebuild(plan, assets, matching.run);
	expect(matching.state.release?.draft).toBe(false);
	expect(
		matching.writes
			.filter((args) => args[1].startsWith("https://uploads.github.com/"))
			.map((args) => args.at(-1)),
	).toEqual(assets.slice(4).map(({ path }) => path));
	const gh = github({ ...draft(), assets: remote.slice(0, 4) });
	gh.state.corruptUpload = true;
	await expect(publishRebuild(plan, assets, gh.run)).rejects.toThrow("mismatched");
	expect(gh.writes.map((args) => args.at(-1))).toEqual(assets.slice(4).map(({ path }) => path));
	expect(gh.state.release?.draft).toBe(true);
});

test("rejects tag collisions, unexpected or duplicate names, missing digests, altered notes and incomplete public releases before writing", async () => {
	for (const gh of [
		github(null, "b".repeat(40)),
		github({ ...draft(), assets: [remote[0], remote[0]] }),
		github({ ...draft(), assets: [{ ...remote[0], digest: "" }] }),
		github({ ...draft(), assets: [{ ...remote[0], name: "latest.yml" }] }),
		github({ ...draft(), prerelease: false }),
		github({ ...draft(), body: "unrelated" }),
		github({ ...draft(), draft: false }),
	]) {
		await expect(publishRebuild(plan, assets, gh.run)).rejects.toThrow();
		expect(gh.writes).toHaveLength(0);
	}
	const gh = github(null, null);
	gh.state.canonicalDraft = true;
	await expect(publishRebuild(plan, assets, gh.run)).rejects.toThrow("canonical release");
	expect(gh.writes).toHaveLength(0);
});

test("unprotected release environment refuses a Windows publish before any write", async () => {
	const fixture = github(null, null);
	const run: GhRunner = (args, options) =>
		args[1] === `repos/${repository}/environments/release`
			? JSON.stringify({
					name: "release",
					protection_rules: [],
					deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
				})
			: fixture.run(args, options);
	await expect(publishRebuild(plan, assets, run)).rejects.toThrow(/required reviewers/);
	expect(fixture.writes).toHaveLength(0);
});

test("unavailable target component evidence refuses a Windows publish before any write", async () => {
	const fixture = github(null, null);
	const run: GhRunner = (args, options) => {
		if (args[1] === `repos/${repository}/git/trees/${commit}`)
			throw new Error("component source unavailable");
		return fixture.run(args, options);
	};
	await expect(publishRebuild(plan, assets, run)).rejects.toThrow(/component source unavailable/);
	expect(fixture.writes).toHaveLength(0);
});
