import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../../package.json";
import { isValidGitHubRepository } from "../../shared/github-repository";
import { isValidReleaseVersion } from "../../shared/release-version";
import { validateSmokeMetadata } from "../smoke-release-binary";
import { CI_METADATA_LIMIT, hashReleaseFile, readReleaseText } from "./ci-release-io";
import { assertReleaseEnvironment } from "./ci-release-plan";
import { ciReleaseTargets } from "./ci-release-types";
import {
	collectComponentReleaseEvidence,
	readTargetComponentDependencies,
} from "./component-release-inputs";
import {
	type GhRunner,
	getRelease,
	parseRemoteRelease,
	runGh,
	verifyRemoteTag,
} from "./github-release";

export function rebuildPlan(version: string, commit: string, repository: string) {
	if (
		!isValidReleaseVersion(version) ||
		!/^[a-f0-9]{40}$/.test(commit) ||
		!isValidGitHubRepository(repository)
	)
		throw new Error("Invalid Windows rebuild identity");
	const matrix = ciReleaseTargets({ platformScope: "windows" }).map((target) => ({
		...target,
		binary: `narrafork-${version}-${target.suffix}`,
	}));
	return {
		version,
		commit,
		repository,
		tag: `windows-rebuild-${version}-${commit.slice(0, 12)}`,
		matrix,
	};
}
type Plan = ReturnType<typeof rebuildPlan>;
type Release = NonNullable<Awaited<ReturnType<typeof getRelease>>>;
interface Asset {
	name: string;
	path: string;
	size: number;
	sha256: string;
}

async function requireCanonical(plan: Plan, run: GhRunner) {
	const tag = `v${plan.version}`;
	const canonical = await getRelease(run, plan.repository, tag);
	if (!canonical || canonical.draft) throw new Error(`Public canonical release ${tag} required`);
}

async function requireEntries(directory: string, names: string[]) {
	const actual = (await readdir(directory)).sort();
	names.sort();
	if (actual.length !== names.length || actual.some((name, i) => name !== names[i]))
		throw new Error(`Unexpected or missing files in ${directory}`);
}

/** Download each immutable, native-tested artifact into its own directory; never merge colliding names. */
export async function rebuildAssets(plan: Plan, root: string, batch: string) {
	if (!/^[1-9]\d*-[1-9]\d*$/.test(batch)) throw new Error("Invalid artifact batch");
	const prefix = `rebuild-${batch}-`;
	await requireEntries(
		root,
		plan.matrix.map(({ target }) => prefix + target),
	);
	const assets: Asset[] = [];
	for (const { target, binary } of plan.matrix) {
		const dir = join(root, prefix + target);
		const sidecar = `${binary}.metadata.json`;
		await requireEntries(dir, [binary, sidecar]);
		const path = join(dir, binary);
		const metadata = join(dir, sidecar);
		const hash = await hashReleaseFile(path);
		validateSmokeMetadata(
			JSON.parse(await readReleaseText(metadata, CI_METADATA_LIMIT)),
			{
				...plan,
				target,
				binary: path,
				metadata,
				output: "",
			},
			hash,
		);
		assets.push(
			{ name: binary, path, ...hash },
			{
				name: sidecar,
				path: metadata,
				...(await hashReleaseFile(metadata, CI_METADATA_LIMIT)),
			},
		);
	}
	assets.sort((a, b) => a.name.localeCompare(b.name));
	const path = join(root, "SHA256SUMS");
	await writeFile(path, assets.map(({ sha256, name }) => `${sha256}  ${name}\n`).join(""), {
		flag: "wx",
	});
	assets.push({ name: "SHA256SUMS", path, ...(await hashReleaseFile(path, CI_METADATA_LIMIT)) });
	return assets;
}

function missingAssets(release: Release, assets: Asset[], body: string) {
	if (release.body !== body || !release.prerelease)
		throw new Error("Rebuild release identity mismatch");
	const missing = new Map(assets.map((asset) => [asset.name, asset]));
	for (const remote of release.assets) {
		const asset = missing.get(remote.name);
		if (
			!asset ||
			remote.state !== "uploaded" ||
			remote.size !== asset.size ||
			remote.digest !== `sha256:${asset.sha256}`
		)
			throw new Error(`Unexpected, duplicate or mismatched release asset: ${remote.name}`);
		missing.delete(remote.name);
	}
	if (!release.draft && missing.size) throw new Error("Published rebuild is missing assets");
	return [...missing.values()];
}

export async function publishRebuild(plan: Plan, assets: Asset[], run: GhRunner = runGh) {
	const { repository, commit, tag, matrix } = rebuildPlan(
		plan.version,
		plan.commit,
		plan.repository,
	);
	const names = new Set([
		"SHA256SUMS",
		...matrix.flatMap(({ binary }) => [binary, `${binary}.metadata.json`]),
	]);
	if (assets.length !== names.size || assets.some(({ name }) => !names.delete(name)))
		throw new Error("Invalid Windows rebuild asset set");
	const body = `Windows rebuild of NarraFork ${plan.version} from ${repository}@${commit}.`;
	await requireCanonical(plan, run);
	await assertReleaseEnvironment(run, repository, "main");
	const componentOptions = { repository, targetCommit: commit, run };
	const dependencies = await readTargetComponentDependencies(componentOptions);
	if (dependencies) {
		const evidence = await collectComponentReleaseEvidence({ ...componentOptions, dependencies });
		if (!evidence) throw new Error("Windows rebuild requires published component evidence");
	}
	let release = await getRelease(run, repository, tag);
	if (!release) {
		try {
			await verifyRemoteTag(run, repository, tag, commit);
		} catch (error) {
			if (!(error instanceof Error) || !/\bHTTP 404\b/.test(error.message)) throw error;
			// Create-only: even a concurrent conflicting tag cannot be moved.
			await run([
				"api",
				`repos/${repository}/git/refs`,
				"--method",
				"POST",
				"-f",
				`ref=refs/tags/${tag}`,
				"-f",
				`sha=${commit}`,
			]);
		}
		await verifyRemoteTag(run, repository, tag, commit);
		// GitHub returns the draft ID before it is discoverable by tag or listing.
		release = parseRemoteRelease(
			await run([
				"api",
				`repos/${repository}/releases`,
				"--method",
				"POST",
				"-f",
				`tag_name=${tag}`,
				"-f",
				`name=${tag}`,
				"-f",
				`body=${body}`,
				"-F",
				"draft=true",
				"-F",
				"prerelease=true",
				"-f",
				"make_latest=false",
			]),
			tag,
		);
		if (!release.draft) throw new Error("Expected the newly created rebuild draft");
	}
	await verifyRemoteTag(run, repository, tag, commit);
	const missing = missingAssets(release, assets, body);
	if (!release.draft) return; // Complete, identical public prerelease: read-only success.
	const uploadUrl = `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets`;
	for (const asset of missing) {
		await run([
			"api",
			`${uploadUrl}?name=${encodeURIComponent(asset.name)}`,
			"--method",
			"POST",
			"--header",
			"Content-Type: application/octet-stream",
			"--header",
			`Content-Length: ${asset.size}`,
			"--input",
			asset.path,
		]);
	}
	const verified = await getRelease(run, repository, tag, release.id);
	if (!verified?.draft || missingAssets(verified, assets, body).length)
		throw new Error("Incomplete rebuild draft");
	await verifyRemoteTag(run, repository, tag, commit);
	// Promote only the verified release ID, keeping its body, tag, and assets intact.
	await run([
		"api",
		`repos/${repository}/releases/${release.id}`,
		"--method",
		"PATCH",
		"-F",
		"draft=false",
		"-F",
		"prerelease=true",
		"-f",
		"make_latest=false",
	]);
	const published = await getRelease(run, repository, tag, release.id);
	if (!published || published.draft || missingAssets(published, assets, body).length)
		throw new Error("Unconfirmed Windows prerelease");
	await verifyRemoteTag(run, repository, tag, commit);
}

if (import.meta.main) {
	const plan = rebuildPlan(
		pkg.version,
		process.env.GITHUB_SHA ?? "",
		process.env.GITHUB_REPOSITORY ?? "",
	);
	switch (process.argv[2]) {
		case "plan":
			await requireCanonical(plan, runGh);
			console.log(`version=${plan.version}\nmatrix=${JSON.stringify({ include: plan.matrix })}`);
			break;
		case "publish":
			await publishRebuild(
				plan,
				await rebuildAssets(plan, ".ci-release/windows", process.env.BUILD_BATCH ?? ""),
			);
			console.log(`Verified ${plan.repository} prerelease ${plan.tag}`);
			break;
		default:
			throw new Error("Expected plan or publish");
	}
}
