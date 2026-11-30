import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/**
 * Give one test file its own NarraFork data directory.
 *
 * `bun test` runs files concurrently and the preload installs a single `NARRAFORK_HOME` per
 * process, so two files that both rewrite `ssh_known_hosts` (or `ssh-hosts.json`) wipe each
 * other's fixtures mid-test — a failure that looks like a host-key bug and moves between runs.
 * `getNarraforkHome()` reads the variable on every call, so swapping it per file is enough.
 */
export function createIsolatedSshHome(label: string): { restore(): void } {
	const directory = resolve(tmpdir(), `narrafork-ssh-${label}-${process.pid}`);
	mkdirSync(directory, { recursive: true });
	const previous = process.env.NARRAFORK_HOME;
	process.env.NARRAFORK_HOME = directory;
	return {
		restore() {
			if (previous === undefined) delete process.env.NARRAFORK_HOME;
			else process.env.NARRAFORK_HOME = previous;
			try {
				rmSync(directory, { recursive: true, force: true });
			} catch {
				// A handle Bun still holds is not a test failure; the temp dir is disposable.
			}
		},
	};
}
