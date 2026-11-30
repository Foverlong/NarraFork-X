import type { BuildConfig } from "bun";

/** Keep local and release builds on the same minified, embedded-asset recipe. */
export const COMPILED_BUILD_OPTIONS = {
	target: "bun",
	minify: true,
	naming: { asset: "[dir]/[name].[ext]" },
	// `electron` is only present in the VS Code extension build. `cpu-features` is the
	// optional native speedup ssh2 loads inside a try/catch: its prebuilt `.node` binary is
	// fetched by an install script we do not run, so bundling it turns into an unresolvable
	// `../build/Release/cpufeatures.node` at build time. Keeping it external leaves ssh2 on
	// its pure-JS path, which is the same behaviour as a runtime that lacked the binary.
	external: ["electron", "cpu-features"],
} satisfies Partial<BuildConfig>;

export function runtimeBuildDefines(buildId: string, local: boolean): Record<string, string> {
	return {
		__NARRAFORK_RUNTIME_BUILD_ID__: JSON.stringify(buildId),
		__NARRAFORK_LOCAL_RUNTIME__: JSON.stringify(local),
	};
}

export function compiledBuildArguments(): string[] {
	return [
		"--compile",
		"--minify",
		`--asset-naming=${COMPILED_BUILD_OPTIONS.naming.asset}`,
		...COMPILED_BUILD_OPTIONS.external.map((name) => `--external=${name}`),
		"--no-compile-autoload-bunfig",
		"--no-compile-autoload-tsconfig",
		"--no-compile-autoload-package-json",
	];
}
