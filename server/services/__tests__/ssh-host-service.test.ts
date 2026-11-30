import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import {
	createSshHostSchema,
	sshHostTestSchema,
	sshProjectAssociationsSchema,
	updateSshHostSchema,
} from "../../lib/validators/ssh-hosts";
import {
	buildSshArgs,
	createSshHost,
	deleteSshHost,
	getSshCapabilities,
	getSshHostSummary,
	getSshKnownHostState,
	getStoredSshHost,
	listSshHosts,
	parseSshVersion,
	probeSshHost,
	resetSshKnownHost,
	type SshRunner,
	scanSshKnownHost,
	setProjectHostAssociations,
	setSshHostTransportForTests,
	trustSshKnownHost,
	updateSshHost,
} from "../ssh-host-service";

/** A key blob is opaque to us; only its fingerprint matters. */
const ED25519_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIL7Z0v6Yp1z1r9bW0v9mYq3Kk1r0h2s4c6n8p0q2s4u6";
const REPLACEMENT_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIMx1y2z3a4b5c6d7e8f9g0h1i2j3k4l5m6n7o8p9q0r1";

const baseInput = {
	name: "prod-web-1",
	host: "10.0.0.11",
	port: 22,
	username: "deploy",
	authType: "password" as const,
};

function fakeRunner(output: {
	stdout?: string;
	stderr?: string;
	code?: number | null;
	timedOut?: boolean;
	missing?: boolean;
}): { runner: SshRunner; calls: string[][] } {
	const calls: string[][] = [];
	const runner: SshRunner = async (args) => {
		calls.push([...args]);
		return {
			code: output.code ?? 0,
			stdout: output.stdout ?? "",
			stderr: output.stderr ?? "",
			timedOut: output.timedOut ?? false,
			missing: output.missing ?? false,
			elapsedMs: 1,
		};
	};
	return { runner, calls };
}

beforeEach(() => {
	setSecretEncryption(true);
	// The store is a process-wide singleton over a real file; clear both so one test's hosts
	// cannot appear in another's snapshot.
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
});

afterEach(() => {
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
});

describe("ssh host summaries", () => {
	test("never returns a stored secret, only whether one exists", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({
				...baseInput,
				password: "hunter2",
				proxy: { url: "127.0.0.1", port: 1080, password: "proxy-secret" },
			}),
		});
		expect(created.passwordConfigured).toBe(true);
		expect(created.proxy.passwordConfigured).toBe(true);
		// The fields must be absent, not empty: an empty string would still be a field a UI
		// could mistake for "no password set".
		expect("password" in created).toBe(false);
		expect("privateKey" in created).toBe(false);
		expect("privateKeyPassphrase" in created).toBe(false);
		expect("password" in created.proxy).toBe(false);
		// The key *path* is a path, so it is visible.
		expect(created.privateKeyPath).toBe("");
		expect(getStoredSshHost(created.id).password).toBe("hunter2");
	});

	test("keyboard-interactive profiles drop every stored secret", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({
				...baseInput,
				authType: "keyboardInteractive",
				password: "ignored",
				privateKey: "-----BEGIN-----",
			}),
		});
		expect(created.passwordConfigured).toBe(false);
		expect(created.privateKeyConfigured).toBe(false);
		const stored = getStoredSshHost(created.id);
		expect(stored.password).toBe("");
		expect(stored.privateKey).toBe("");
	});

	test("profiles are encrypted at rest", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({ ...baseInput, password: "hunter2" }),
		});
		const raw = readFileSync(getSshHostStore().filePath, "utf8");
		expect(raw).toContain("narrafork.secret.v1");
		expect(raw).not.toContain("hunter2");
		expect(raw).not.toContain(created.host);
	});
});

describe("ssh host updates", () => {
	test("an absent secret keeps the stored one, and an empty string is not an erase", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({ ...baseInput, password: "hunter2" }),
		});
		updateSshHost(created.id, updateSshHostSchema.parse({ name: "renamed" }));
		expect(getStoredSshHost(created.id).password).toBe("hunter2");
		updateSshHost(created.id, updateSshHostSchema.parse({ password: "" }));
		expect(getStoredSshHost(created.id).password).toBe("hunter2");
		expect(getStoredSshHost(created.id).name).toBe("renamed");
	});

	test("erasing is explicit", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({ ...baseInput, password: "hunter2" }),
		});
		const updated = updateSshHost(created.id, updateSshHostSchema.parse({ clearPassword: true }));
		expect(updated.passwordConfigured).toBe(false);
		expect(getStoredSshHost(created.id).password).toBe("");
	});

	test("switching to keyboard-interactive clears the secrets it cannot use", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({
				...baseInput,
				authType: "privateKey",
				privateKeyPath: "/home/me/.ssh/id_ed25519",
				privateKeyPassphrase: "pass",
			}),
		});
		const updated = updateSshHost(
			created.id,
			updateSshHostSchema.parse({ authType: "keyboardInteractive" }),
		);
		expect(updated.privateKeyConfigured).toBe(false);
		expect(updated.privateKeyPassphraseConfigured).toBe(false);
		expect(updated.privateKeyPath).toBe("");
	});

	test("proxy password is kept unless replaced", () => {
		const created = createSshHost({
			...createSshHostSchema.parse({
				...baseInput,
				proxy: { url: "127.0.0.1", port: 1080, password: "proxy-secret" },
			}),
		});
		const updated = updateSshHost(
			created.id,
			updateSshHostSchema.parse({ proxy: { url: "127.0.0.1", port: 1081 } }),
		);
		expect(updated.proxy.port).toBe(1081);
		expect(updated.proxy.passwordConfigured).toBe(true);
		expect(getStoredSshHost(created.id).proxy.password).toBe("proxy-secret");
	});
});

describe("ssh host collection", () => {
	test("deleting a host also drops it from project associations", () => {
		const first = createSshHost({ ...createSshHostSchema.parse(baseInput) });
		const second = createSshHost({
			...createSshHostSchema.parse({ ...baseInput, name: "prod-db-1", host: "10.0.0.12" }),
		});
		setProjectHostAssociations(
			sshProjectAssociationsSchema.parse({
				associations: { "/srv/app": [first.id, second.id] },
			}),
		);
		deleteSshHost(first.id);
		const snapshot = listSshHosts();
		expect(snapshot.hosts.map((host) => host.id)).toEqual([second.id]);
		expect(snapshot.projectHostAssociations).toEqual({ "/srv/app": [second.id] });
	});

	test("project keys normalize across spellings and unknown host ids are dropped", () => {
		const host = createSshHost({ ...createSshHostSchema.parse(baseInput) });
		const { associations } = setProjectHostAssociations(
			sshProjectAssociationsSchema.parse({
				associations: {
					"D:\\Work\\Repo\\": [host.id, "missing-host"],
					"d:/work/repo/": [host.id],
				},
			}),
		);
		// Both spellings collapse onto one lower-cased, slash-separated key.
		expect(associations).toEqual({ "d:/work/repo": [host.id] });
	});

	test("unknown ids are NOT_FOUND", () => {
		expect(() => getSshHostSummary("nope")).toThrow();
		expect(() => deleteSshHost("nope")).toThrow();
	});
});

describe("ssh host keys", () => {
	test("trust stores the key, a different key reads as changed, reset forgets it", async () => {
		const host = createSshHost({ ...createSshHostSchema.parse({ ...baseInput, port: 2222 }) });
		const scanned = fakeRunner({ stdout: `[10.0.0.11]:2222 ssh-ed25519 ${ED25519_KEY}\n` });
		setSshHostTransportForTests({ runner: scanned.runner });

		expect(getSshKnownHostState(host.id).status).toBe("unknown");
		const afterScan = await scanSshKnownHost(host.id);
		expect(afterScan.observedKeyType).toBe("ssh-ed25519");
		expect(afterScan.observedFingerprint?.startsWith("SHA256:")).toBe(true);

		const trusted = await trustSshKnownHost(host.id);
		expect(trusted.status).toBe("known");
		expect(trusted.fingerprint).toBe(afterScan.observedFingerprint ?? "");

		const rotated = fakeRunner({ stdout: `[10.0.0.11]:2222 ssh-ed25519 ${REPLACEMENT_KEY}\n` });
		setSshHostTransportForTests({ runner: rotated.runner });
		expect((await scanSshKnownHost(host.id)).status).toBe("changed");

		const reset = resetSshKnownHost(host.id);
		expect(reset.status).toBe("unknown");
	});

	test("trusting a host with nothing on offer is refused", async () => {
		const host = createSshHost({ ...createSshHostSchema.parse(baseInput) });
		setSshHostTransportForTests({ runner: fakeRunner({ stdout: "" }).runner });
		await expect(trustSshKnownHost(host.id)).rejects.toThrow(/No host key/);
	});
});

describe("ssh probe", () => {
	test("a closed port is unreachable, without running ssh", async () => {
		const host = createSshHost({ ...createSshHostSchema.parse(baseInput) });
		const { runner, calls } = fakeRunner({});
		setSshHostTransportForTests({ runner, tcpProbe: async () => false });
		const result = await probeSshHost(host.id);
		expect(result.outcome).toBe("unreachable");
		expect(result.reachable).toBe(false);
		expect(calls).toHaveLength(0);
	});

	test("password auth reports that it needs an interactive session", async () => {
		const host = createSshHost({ ...createSshHostSchema.parse(baseInput) });
		setSshHostTransportForTests({ tcpProbe: async () => true });
		const result = await probeSshHost(host.id);
		expect(result.outcome).toBe("interactive-required");
		expect(result.reachable).toBe(true);
	});

	test("key auth success, rejection, missing binary and untrusted host key are distinguished", async () => {
		const host = createSshHost({
			...createSshHostSchema.parse({
				...baseInput,
				authType: "privateKey",
				privateKeyPath: "/home/me/.ssh/id_ed25519",
			}),
		});
		const tcpProbe = async () => true;

		setSshHostTransportForTests({ tcpProbe, runner: fakeRunner({ code: 0 }).runner });
		expect((await probeSshHost(host.id)).outcome).toBe("ok");

		setSshHostTransportForTests({
			tcpProbe,
			runner: fakeRunner({ code: 255, stderr: "Permission denied (publickey)." }).runner,
		});
		expect((await probeSshHost(host.id)).outcome).toBe("auth-failed");

		setSshHostTransportForTests({ tcpProbe, runner: fakeRunner({ missing: true }).runner });
		expect((await probeSshHost(host.id)).outcome).toBe("ssh-missing");

		setSshHostTransportForTests({
			tcpProbe,
			runner: fakeRunner({ code: 255, stderr: "Host key verification failed." }).runner,
		});
		expect((await probeSshHost(host.id)).outcome).toBe("host-key-untrusted");

		setSshHostTransportForTests({
			tcpProbe,
			runner: fakeRunner({ code: 255, stderr: "Enter passphrase for key '/home/me/.ssh/id':" })
				.runner,
		});
		expect((await probeSshHost(host.id)).outcome).toBe("passphrase-required");
	});

	test("arguments verify host keys against NarraFork's own file and pin the identity", () => {
		const host = createSshHost({
			...createSshHostSchema.parse({
				...baseInput,
				authType: "privateKey",
				privateKeyPath: "/home/me/.ssh/id_ed25519",
				port: 2222,
			}),
		});
		const args = buildSshArgs(getStoredSshHost(host.id), { batch: true });
		expect(args).toContain("StrictHostKeyChecking=yes");
		expect(args).toContain("BatchMode=yes");
		expect(args).toContain("IdentitiesOnly=yes");
		expect(args).toContain("/home/me/.ssh/id_ed25519");
		expect(args.some((arg) => arg.includes("ssh_known_hosts"))).toBe(true);
		expect(args.at(-1)).toBe("deploy@10.0.0.11");
		expect(args).toContain("2222");
	});
});

describe("ssh validators", () => {
	test("reject out-of-range ports and unknown auth modes", () => {
		expect(createSshHostSchema.safeParse({ ...baseInput, port: 70000 }).success).toBe(false);
		expect(createSshHostSchema.safeParse({ ...baseInput, port: 0 }).success).toBe(false);
		expect(createSshHostSchema.safeParse({ ...baseInput, authType: "agent" }).success).toBe(false);
		expect(createSshHostSchema.safeParse({ ...baseInput, extra: 1 }).success).toBe(false);
		expect(createSshHostSchema.safeParse(baseInput).success).toBe(true);
	});

	test("the probe timeout is bounded so a route cannot hang", () => {
		expect(sshHostTestSchema.safeParse({ timeoutMs: 10 }).success).toBe(false);
		expect(sshHostTestSchema.safeParse({ timeoutMs: 120_000 }).success).toBe(false);
		expect(sshHostTestSchema.safeParse({ timeoutMs: 5000 }).success).toBe(true);
	});
});

describe("capabilities", () => {
	test("reads the version out of ssh -V output", () => {
		expect(parseSshVersion("OpenSSH_9.5p1, OpenSSL 3.1.4 4 Jun 2024\n")).toBe("OpenSSH_9.5p1");
		expect(parseSshVersion("\n  OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2\n")).toBe(
			"OpenSSH_for_Windows_9.5p1",
		);
		expect(parseSshVersion("")).toBeNull();
	});

	test("a missing client is reported as unavailable rather than as a failed host", async () => {
		const { runner } = fakeRunner({ missing: true, code: null, stderr: "spawn ssh ENOENT" });
		setSshHostTransportForTests({ runner });
		const capabilities = await getSshCapabilities();
		expect(capabilities.available).toBe(false);
		expect(capabilities.version).toBeNull();
	});

	test("an installed client reports its version", async () => {
		const { runner } = fakeRunner({
			code: 0,
			stderr: "OpenSSH_8.9p1 Ubuntu-3ubuntu0.10, OpenSSL 3.0.2\n",
		});
		setSshHostTransportForTests({ runner });
		const capabilities = await getSshCapabilities();
		expect(capabilities.available).toBe(true);
		expect(capabilities.version).toBe("OpenSSH_8.9p1 Ubuntu-3ubuntu0.10");
	});
});
