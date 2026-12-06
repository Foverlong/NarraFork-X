import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath, trustKnownHostFingerprint } from "../../lib/ssh-known-hosts";
import { createSshHostSchema } from "../../lib/validators/ssh-hosts";
import {
	authSpec,
	createSshHost,
	getSshCapabilities,
	getSshHostSummary,
	getSshKnownHostState,
	getStoredSshHost,
	hostKeyPolicy,
	listSshHosts,
	probeSshHost,
	resetSshKnownHost,
	scanSshKnownHost,
	setSshHostTransportForTests,
	trustSshKnownHost,
} from "../ssh-host-service";
import { type SshServerFixture, startSshServerFixture } from "./ssh-server-fixture";

const baseInput = {
	name: "prod-web-1",
	host: "127.0.0.1",
	port: 22,
	username: "deploy",
	authType: "password" as const,
};

let fixture: SshServerFixture | null = null;

/** A profile pointing at the fixture, with a real stored password. */
function createProfile(overrides: Record<string, unknown> = {}) {
	const port = fixture?.port ?? 22;
	return createSshHost({
		...createSshHostSchema.parse({
			...baseInput,
			port,
			password: "pw",
			...overrides,
		}),
	});
}

let sshHome: { restore(): void } | null = null;

beforeEach(() => {
	// Each SSH test file owns its data directory, so a concurrent file cannot wipe this one's
	// trust file mid-test.
	sshHome = createIsolatedSshHome("host-service");
	setSecretEncryption(true);
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
});

afterEach(async () => {
	await fixture?.stop();
	fixture = null;
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
	sshHome?.restore();
	sshHome = null;
});

describe("ssh host summaries", () => {
	test("never returns a stored secret, only whether one exists", () => {
		const created = createProfile({
			proxy: { url: "127.0.0.1", port: 1080, password: "proxy-secret" },
		});
		expect(created.passwordConfigured).toBe(true);
		expect(created.proxy.passwordConfigured).toBe(true);
		// The fields must be absent, not empty: an empty string is still a field a UI could
		// mistake for "no password set".
		expect("password" in created).toBe(false);
		expect("privateKey" in created).toBe(false);
		expect("privateKeyPassphrase" in created).toBe(false);
		expect("password" in created.proxy).toBe(false);
		// The key *path* is a path, so it is returned.
		expect(created.privateKeyPath).toBe("");
		expect(getStoredSshHost(created.id).password).toBe("pw");
	});

	test("the snapshot lists profiles without any secret", () => {
		const created = createProfile();
		const snapshot = listSshHosts();
		expect(snapshot.hosts).toHaveLength(1);
		expect(snapshot.hosts[0]?.id).toBe(created.id);
		expect(JSON.stringify(snapshot)).not.toContain('"pw"');
	});

	test("the transport spec turns empty secrets into absent ones", () => {
		const created = createProfile({ password: "" });
		const spec = authSpec(getStoredSshHost(created.id));
		// ssh2 must not be handed `password: ""`: an empty password is an auth attempt, not a
		// missing credential, and it burns a prompt.
		expect(spec.password).toBeUndefined();
		expect(spec.authType).toBe("password");
		expect(spec.username).toBe("deploy");
	});
});

describe("host key trust", () => {
	test("a scan reports the fingerprint the server presents, without trusting it", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		const state = await scanSshKnownHost(created.id);
		expect(state.observedFingerprint).toBe(fixture.fingerprint);
		expect(state.status).toBe("unknown");
		expect(state.fingerprint).toBeNull();
		// Scanning must not write the file.
		expect(getSshKnownHostState(created.id).status).toBe("unknown");
	});

	test("trusting records the fingerprint, and resetting forgets it", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		const trusted = await trustSshKnownHost(created.id, {
			expectedFingerprint: fixture.fingerprint,
		});
		expect(trusted.status).toBe("known");
		expect(trusted.fingerprint).toBe(fixture.fingerprint);
		expect(getSshKnownHostState(created.id).status).toBe("known");
		const reset = resetSshKnownHost(created.id);
		expect(reset.status).toBe("unknown");
	});

	test("the policy refuses an unknown key and accepts a recorded one", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		const host = getStoredSshHost(created.id);
		expect(hostKeyPolicy(host)(fixture.fingerprint)).toMatchObject({ ok: false });
		trustKnownHostFingerprint({
			host: host.host,
			port: host.port,
			fingerprint: fixture.fingerprint,
		});
		expect(hostKeyPolicy(host)(fixture.fingerprint)).toMatchObject({ ok: true });
	});

	test("a different key for a trusted host is reported as changed", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		const host = getStoredSshHost(created.id);
		trustKnownHostFingerprint({
			host: host.host,
			port: host.port,
			fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		});
		const verdict = hostKeyPolicy(host)(fixture.fingerprint);
		expect(verdict.ok).toBe(false);
		expect(verdict.kind).toBe("host-key-changed");
		expect(verdict.storedFingerprint).toContain("SHA256:");
	});
});

describe("probing", () => {
	test("an untrusted host key is refused before any credential is used", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("host-key-untrusted");
		expect(result.reachable).toBe(true);
	});

	test("a trusted host with the right password connects and runs a command", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		await trustSshKnownHost(created.id, { expectedFingerprint: fixture.fingerprint });
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("ok");
		expect(result.reachable).toBe(true);
		// Authenticating is not the same as being able to run something.
		expect(fixture.execCommands).toContain("exit 0");
	});

	test("a wrong password is an auth failure, not a host-key problem", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile({ password: "wrong" });
		await trustSshKnownHost(created.id, { expectedFingerprint: fixture.fingerprint });
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("auth-failed");
		expect(result.stderrTail ?? "").toContain("Authentication failed");
	});

	test("a password answered through keyboard-interactive still authenticates", async () => {
		fixture = await startSshServerFixture({ requireKeyboardInteractive: true });
		const created = createProfile();
		await trustSshKnownHost(created.id, { expectedFingerprint: fixture.fingerprint });
		const result = await probeSshHost(created.id);
		// The fixture refuses `password` proper, so this only passes if the client answers the
		// keyboard-interactive challenge with the stored password.
		expect(result.outcome).toBe("ok");
	});

	test("a keyboard-interactive profile without a stored secret needs a terminal", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile({ authType: "keyboardInteractive", password: "" });
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("interactive-required");
		expect(result.reachable).toBe(true);
	});

	test("a closed port is unreachable without offering a credential", async () => {
		const created = createProfile();
		const result = await probeSshHost(created.id, { tcp: async () => false });
		expect(result.outcome).toBe("unreachable");
		expect(result.reachable).toBe(false);
	});

	test("a key file with no passphrase reports the passphrase, not a bad password", async () => {
		const { utils } = await import("ssh2");
		const encrypted = utils.generateKeyPairSync("ed25519", {
			passphrase: "secret",
			cipher: "aes256-ctr",
			rounds: 16,
		});
		fixture = await startSshServerFixture({ acceptAnyPublicKey: true });
		const created = createProfile({
			authType: "privateKey",
			password: "",
			privateKey: encrypted.private,
			privateKeyPassphrase: "",
		});
		await trustSshKnownHost(created.id, { expectedFingerprint: fixture.fingerprint });
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("passphrase-required");
	});

	test("a key file with its passphrase authenticates", async () => {
		const { utils } = await import("ssh2");
		const encrypted = utils.generateKeyPairSync("ed25519", {
			passphrase: "secret",
			cipher: "aes256-ctr",
			rounds: 16,
		});
		fixture = await startSshServerFixture({ acceptAnyPublicKey: true });
		const created = createProfile({
			authType: "privateKey",
			password: "",
			privateKey: encrypted.private,
			privateKeyPassphrase: "secret",
		});
		await trustSshKnownHost(created.id, { expectedFingerprint: fixture.fingerprint });
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("ok");
	});

	test("a probe never leaks the stored password into its result", async () => {
		fixture = await startSshServerFixture();
		const created = createProfile();
		await trustSshKnownHost(created.id, { expectedFingerprint: fixture.fingerprint });
		const result = await probeSshHost(created.id);
		expect(result.outcome).toBe("ok");
		// The host id is random base62, so it can spell the two-letter password by accident:
		// drop it and check every field that could echo a credential instead.
		const { hostId: _hostId, ...observable } = result;
		expect(JSON.stringify(observable)).not.toContain("pw");
	});
});

describe("capabilities", () => {
	test("reports the in-process client instead of a binary", async () => {
		const capabilities = await getSshCapabilities();
		expect(capabilities.available).toBe(true);
		expect(capabilities.version ?? "").toStartWith("ssh2 ");
		expect("path" in capabilities).toBe(false);
	});
});

describe("host summaries and lookups", () => {
	test("an unknown id is a 404-shaped error, not a blank profile", () => {
		expect(() => getSshHostSummary("missing")).toThrow();
	});
});

test("trust rejects a fingerprint different from the one the user confirmed without modifying trust", async () => {
	fixture = await startSshServerFixture();
	const created = createProfile();
	const expectedFingerprint = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
	await expect(trustSshKnownHost(created.id, { expectedFingerprint })).rejects.toThrow(
		/changed after scanning/,
	);
	expect(getSshKnownHostState(created.id).status).toBe("unknown");
	const scanned = await scanSshKnownHost(created.id);
	if (!scanned.observedFingerprint) throw new Error("missing scanned fingerprint");
	await trustSshKnownHost(created.id, { expectedFingerprint: scanned.observedFingerprint });
	expect(getSshKnownHostState(created.id).fingerprint).toBe(scanned.observedFingerprint);
});
