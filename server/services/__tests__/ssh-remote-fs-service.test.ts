import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import { createSshHost, type SshRunner } from "../ssh-host-service";
import {
	buildRemoteListCommand,
	listSshRemoteDirectory,
	parseRemoteListingLine,
	remoteParentPath,
} from "../ssh-remote-fs-service";

/**
 * The listing runs one `ssh` command, so the tests split in two: pure parsing/command building
 * (no transport) and one end-to-end pass with an injected runner that records the remote command.
 */

function keyHost(): string {
	return createSshHost({
		name: "build-box",
		host: "10.0.0.50",
		port: 22,
		username: "deploy",
		authType: "privateKey",
		privateKeyPath: "/keys/id_ed25519",
	}).id;
}

function fakeRunner(output: { stdout?: string; stderr?: string; code?: number }): {
	runner: SshRunner;
	calls: string[][];
} {
	const calls: string[][] = [];
	const runner: SshRunner = async (args) => {
		calls.push([...args]);
		return {
			code: output.code ?? 0,
			stdout: output.stdout ?? "",
			stderr: output.stderr ?? "",
			timedOut: false,
			missing: false,
		};
	};
	return { runner, calls };
}

beforeEach(() => {
	setSecretEncryption(true);
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
});

afterEach(() => {
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
});

describe("parseRemoteListingLine", () => {
	test("reads the ls -F type markers and strips them from the name", () => {
		expect(parseRemoteListingLine("src/")).toEqual({ name: "src", type: "dir" });
		expect(parseRemoteListingLine("README.md")).toEqual({ name: "README.md", type: "file" });
		expect(parseRemoteListingLine("current@")).toEqual({ name: "current", type: "link" });
		expect(parseRemoteListingLine("deploy.sh*")).toEqual({ name: "deploy.sh", type: "other" });
		expect(parseRemoteListingLine("build.log\r")).toEqual({ name: "build.log", type: "file" });
		expect(parseRemoteListingLine("")).toBeNull();
	});

	test("a directory whose name ends in a colon or bracket keeps its name", () => {
		expect(parseRemoteListingLine("a:b/")).toEqual({ name: "a:b", type: "dir" });
		expect(parseRemoteListingLine("weird]")).toEqual({ name: "weird]", type: "file" });
	});
});

describe("remoteParentPath", () => {
	test("walks up POSIX paths", () => {
		expect(remoteParentPath("/")).toBeNull();
		expect(remoteParentPath("")).toBeNull();
		expect(remoteParentPath("/srv")).toBe("/");
		expect(remoteParentPath("/srv/app")).toBe("/srv");
		expect(remoteParentPath("/srv/app/")).toBe("/srv");
		expect(remoteParentPath("relative")).toBeNull();
	});
});

describe("buildRemoteListCommand", () => {
	test("quotes the path so a directory name cannot inject a command", () => {
		const command = buildRemoteListCommand("/srv/it's here", 501);
		expect(command).toContain(`'/srv/it'\\''s here'`);
		expect(command).toContain("head -n 501");
	});

	test("a successful cd is what runs pwd and ls", () => {
		const command = buildRemoteListCommand("/srv", 10);
		expect(command.startsWith("{ cd -- ")).toBe(true);
		expect(command).toContain("__NARRAFORK_NOT_A_DIRECTORY__");
	});
});

describe("listSshRemoteDirectory", () => {
	test("sorts directories first and reports the resolved path plus its parent", async () => {
		const hostId = keyHost();
		const { runner, calls } = fakeRunner({
			stdout: "/home/deploy\nzeta.txt\nalpha/\nbeta.md\ncfg/\n",
		});
		const listing = await listSshRemoteDirectory(hostId, "~", { runner });

		expect(listing.path).toBe("/home/deploy");
		expect(listing.parent).toBe("/home");
		expect(listing.truncated).toBe(false);
		expect(listing.entries).toEqual([
			{ name: "alpha", type: "dir" },
			{ name: "cfg", type: "dir" },
			{ name: "beta.md", type: "file" },
			{ name: "zeta.txt", type: "file" },
		]);
		// The remote command is the last argument, after the destination.
		expect(calls).toHaveLength(1);
		expect(calls[0].at(-1)).toContain("cd -- '~'");
	});

	test("truncates at the entry limit instead of returning an unbounded list", async () => {
		const hostId = keyHost();
		const many = Array.from({ length: 520 }, (_, index) => `file-${index}.txt`).join("\n");
		const { runner } = fakeRunner({ stdout: `/srv\n${many}\n` });
		const listing = await listSshRemoteDirectory(hostId, "/srv", { runner });
		expect(listing.entries).toHaveLength(500);
		expect(listing.truncated).toBe(true);
	});

	test("a path that is not a directory is reported as such", async () => {
		const hostId = keyHost();
		const { runner } = fakeRunner({ stdout: "__NARRAFORK_NOT_A_DIRECTORY__\n" });
		await expect(listSshRemoteDirectory(hostId, "/etc/passwd", { runner })).rejects.toThrow(
			/Not a directory/,
		);
	});

	test("a password profile cannot list remotely", async () => {
		const hostId = createSshHost({
			name: "legacy",
			host: "10.0.0.9",
			port: 22,
			username: "root",
			authType: "password",
			password: "hunter2",
		}).id;
		const { runner, calls } = fakeRunner({ stdout: "/root\n" });
		await expect(listSshRemoteDirectory(hostId, "/", { runner })).rejects.toThrow(
			/private-key profile/,
		);
		expect(calls).toHaveLength(0);
	});
});
