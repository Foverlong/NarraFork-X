import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import type { SshDirectoryEntry, SshSession } from "../../lib/ssh-transport";
import { createSshHostSchema } from "../../lib/validators/ssh-hosts";
import { createSshHost, setSshHostTransportForTests } from "../ssh-host-service";
import { listSshRemoteDirectory, remoteParentPath } from "../ssh-remote-fs-service";

const TREE: Record<string, SshDirectoryEntry[]> = {
	"/srv": [
		{ name: "zeta.log", type: "file" },
		{ name: "app", type: "dir" },
		{ name: "current", type: "link" },
		{ name: "run.sh", type: "file" },
		{ name: "socket", type: "other" },
		{ name: ".", type: "dir" },
		{ name: "..", type: "dir" },
	],
};

function profile() {
	return createSshHost({
		...createSshHostSchema.parse({
			name: "listing-host",
			host: "10.0.0.11",
			port: 22,
			username: "deploy",
			authType: "password",
			password: "pw",
		}),
	});
}

function sessionWith(readdir: (path: string) => Promise<SshDirectoryEntry[]>): SshSession {
	return {
		hostKeyFingerprint: "SHA256:fixture",
		closed: new Promise<never>(() => {}),
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		readdir,
		openShell: async () => {
			throw new Error("not used");
		},
		forwardOut: async () => {
			throw new Error("not used");
		},
		close: () => {},
	};
}

let sshHome: { restore(): void } | null = null;

beforeEach(() => {
	// Each SSH test file owns its data directory, so a concurrent file cannot wipe this one's
	// trust file mid-test.
	sshHome = createIsolatedSshHome("remote-fs");
	setSecretEncryption(true);
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
});

afterEach(() => {
	setSshHostTransportForTests();
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	sshHome?.restore();
	sshHome = null;
});

describe("remote parent paths", () => {
	test("walks up one segment and stops at the root", () => {
		expect(remoteParentPath("/srv/app")).toBe("/srv");
		expect(remoteParentPath("/srv/app/")).toBe("/srv");
		expect(remoteParentPath("/srv")).toBe("/");
		expect(remoteParentPath("/")).toBeNull();
		expect(remoteParentPath("")).toBeNull();
		expect(remoteParentPath("relative")).toBe(".");
		expect(remoteParentPath("relative/")).toBe(".");
		expect(remoteParentPath(".")).toBeNull();
		expect(remoteParentPath("..")).toBeNull();
		expect(remoteParentPath("../src")).toBe("..");
		expect(remoteParentPath("///")).toBeNull();
	});
});

describe("listing a remote directory", () => {
	test("returns typed entries with directories first, without . and ..", async () => {
		const host = profile();
		const listing = await listSshRemoteDirectory(host.id, "/srv", {
			session: sessionWith(async (path) => TREE[path] ?? []),
		});
		expect(listing.entries.map((entry) => entry.name)).toEqual([
			"app",
			"current",
			"run.sh",
			"socket",
			"zeta.log",
		]);
		expect(listing.entries.find((entry) => entry.name === "app")?.type).toBe("dir");
		expect(listing.entries.find((entry) => entry.name === "current")?.type).toBe("link");
		expect(listing.entries.find((entry) => entry.name === "run.sh")?.type).toBe("file");
		expect(listing.parent).toBe("/");
		expect(listing.truncated).toBe(false);
	});

	test("caps a huge directory and says so instead of streaming it all", async () => {
		const host = profile();
		const many = Array.from({ length: 640 }, (_, index) => ({
			name: `file-${index}.txt`,
			type: "file" as const,
		}));
		const listing = await listSshRemoteDirectory(host.id, "/big", {
			session: sessionWith(async () => many),
		});
		expect(listing.entries).toHaveLength(500);
		expect(listing.truncated).toBe(true);
	});

	test("an empty path lists the login directory", async () => {
		const host = profile();
		let asked: string | null = null;
		// Written inside the fake session's readdir; a direct read would be narrowed to `null`.
		const askedPath = () => asked;
		const listing = await listSshRemoteDirectory(host.id, "   ", {
			session: sessionWith(async (path) => {
				asked = path;
				return [];
			}),
		});
		expect(askedPath()).toBe(".");
		expect(listing.entries).toEqual([]);
	});

	test("the first child of the login directory can navigate back to it", async () => {
		const session = sessionWith(async (path) =>
			path === "." ? [{ name: "projects", type: "dir" }] : [],
		);
		const home = await listSshRemoteDirectory("fixture", "", { session });
		expect(home.path).toBe(".");
		const child = await listSshRemoteDirectory("fixture", home.entries[0].name, { session });
		expect(child.parent).toBe(home.path);
		expect(await listSshRemoteDirectory("fixture", child.parent ?? "invalid", { session })).toEqual(
			home,
		);
	});

	test("a stalled directory read times out, aborts its transport and closes its owned session", async () => {
		const host = profile();
		let closed = 0;
		let aborted = false;
		let reads = 0;
		setSshHostTransportForTests({
			connect: async (_host, options) => {
				options?.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				return {
					...sessionWith(async () => {
						reads++;
						return new Promise<never>(() => {});
					}),
					close() {
						closed++;
					},
				};
			},
		});
		await expect(listSshRemoteDirectory(host.id, "", { timeoutMs: 20 })).rejects.toMatchObject({
			code: "SSH_DIRECTORY_TIMEOUT",
			statusCode: 504,
		});
		expect({ reads, aborted, closed }).toEqual({ reads: 1, aborted: true, closed: 1 });
	});

	test("aborting during handshake rejects immediately and closes a late session without reading", async () => {
		const host = profile();
		const opening = Promise.withResolvers<SshSession>();
		const closed = Promise.withResolvers<void>();
		const controller = new AbortController();
		let reads = 0;
		setSshHostTransportForTests({ connect: () => opening.promise });
		const listing = listSshRemoteDirectory(host.id, "", { signal: controller.signal });
		controller.abort();
		await expect(listing).rejects.toThrow(/cancelled/);
		opening.resolve({
			...sessionWith(async () => {
				reads++;
				return [];
			}),
			close: closed.resolve,
		});
		await closed.promise;
		expect(reads).toBe(0);
	});

	test("cancelling an active listing propagates to readdir without closing a borrowed session", async () => {
		const controller = new AbortController();
		let closed = false;
		let aborted = false;
		const session = sessionWith(async () => []);
		session.close = () => {
			closed = true;
		};
		session.readdir = (_path, options) => {
			options?.signal?.addEventListener("abort", () => {
				aborted = true;
			});
			return new Promise<never>(() => {});
		};
		const listing = listSshRemoteDirectory("fixture", "", { session, signal: controller.signal });
		controller.abort();
		await expect(listing).rejects.toThrow(/cancelled/);
		expect(aborted).toBe(true);
		expect(closed).toBe(false);
	});

	test("a Windows-style path is refused instead of being mangled", async () => {
		const host = profile();
		await expect(
			listSshRemoteDirectory(host.id, "C:\\Users\\me", { session: sessionWith(async () => []) }),
		).rejects.toThrow(/forward slashes/);
	});

	test("a missing directory surfaces the transport's message", async () => {
		const host = profile();
		await expect(
			listSshRemoteDirectory(host.id, "/nope", {
				session: sessionWith(async () => {
					const { SshFailure } = await import("../../lib/ssh-transport");
					throw new SshFailure("error", "No such directory on the remote host: /nope");
				}),
			}),
		).rejects.toThrow(/No such directory/);
	});
});
