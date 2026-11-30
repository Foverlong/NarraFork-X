import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import {
	findKnownHostEntry,
	fingerprintSha256,
	judgeKnownHost,
	knownHostField,
	knownHostsFilePath,
	parseKnownHosts,
	readKnownHostsFile,
	resetKnownHost,
	trustKnownHost,
} from "../ssh-known-hosts";

const KEY_A = "AAAAC3NzaC1lZDI1NTE5AAAAIL7Z0v6Yp1z1r9bW0v9mYq3Kk1r0h2s4c6n8p0q2s4u6";
const KEY_B = "AAAAC3NzaC1lZDI1NTE5AAAAIMx1y2z3a4b5c6d7e8f9g0h1i2j3k4l5m6n7o8p9q0r1";

let sshHome: { restore(): void } | null = null;

beforeEach(() => {
	sshHome = createIsolatedSshHome("known-hosts");
	sshHome = createIsolatedSshHome("known-hosts");
	rmSync(knownHostsFilePath(), { force: true });
});

afterEach(() => {
	sshHome?.restore();
	sshHome = null;
	rmSync(knownHostsFilePath(), { force: true });
});

describe("fingerprints", () => {
	test("match ssh-keygen's SHA256 form", () => {
		const expected = `SHA256:${createHash("sha256")
			.update(Buffer.from(KEY_A, "base64"))
			.digest("base64")
			.replace(/=+$/, "")}`;
		expect(fingerprintSha256(KEY_A)).toBe(expected);
		// `ssh-keygen -lf` prints no base64 padding; a padded value would not match a copy.
		expect(fingerprintSha256(KEY_A)).not.toContain("=");
	});
});

describe("known_hosts parsing", () => {
	test("reads bare and bracketed entries, skipping what it cannot name", () => {
		const text = [
			"# a comment",
			`@cert-authority *.example.com ssh-ed25519 ${KEY_A}`,
			`10.0.0.1 ssh-ed25519 ${KEY_A} operator note`,
			`[10.0.0.2]:2222 ecdsa-sha2-nistp256 ${KEY_B}`,
			`|1|hashedvalue|hashvalue ssh-rsa ${KEY_B}`,
			`192.168.0.* ssh-rsa ${KEY_B}`,
			"garbage",
			"",
		].join("\n");

		const entries = parseKnownHosts(text);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ host: "10.0.0.1", port: 22, keyType: "ssh-ed25519" });
		expect(entries[1]).toMatchObject({ host: "10.0.0.2", port: 2222 });
		expect(findKnownHostEntry(entries, "10.0.0.1", 22)?.keyBase64).toBe(KEY_A);
		expect(findKnownHostEntry(entries, "10.0.0.1", 2222)).toBeUndefined();
	});

	test("host fields are written the way OpenSSH spells them", () => {
		expect(knownHostField("example.com", 22)).toBe("example.com");
		expect(knownHostField("example.com", 2222)).toBe("[example.com]:2222");
	});
});

describe("trusting a host", () => {
	test("writes one entry and replaces an existing one for the same host and port", () => {
		trustKnownHost({ host: "10.0.0.5", port: 2222, keyType: "ssh-ed25519", keyBase64: KEY_A });
		const first = readKnownHostsFile();
		expect(first).toHaveLength(1);
		expect(first[0]?.raw.startsWith("[10.0.0.5]:2222 ")).toBe(true);

		trustKnownHost({ host: "10.0.0.5", port: 2222, keyType: "ssh-ed25519", keyBase64: KEY_B });
		const second = readKnownHostsFile();
		// A rotation must not leave the old key behind: StrictHostKeyChecking would accept it.
		expect(second).toHaveLength(1);
		expect(second[0]?.keyBase64).toBe(KEY_B);
	});

	test("keeps entries for other hosts and ports", () => {
		trustKnownHost({ host: "a", port: 22, keyType: "ssh-ed25519", keyBase64: KEY_A });
		trustKnownHost({ host: "a", port: 2222, keyType: "ssh-ed25519", keyBase64: KEY_B });
		trustKnownHost({ host: "b", port: 22, keyType: "ssh-ed25519", keyBase64: KEY_B });
		expect(readKnownHostsFile()).toHaveLength(3);
	});

	test("preserves lines NarraFork did not author", () => {
		const foreign = `internal.example ssh-rsa ${KEY_B}\n`;
		writeFileSync(knownHostsFilePath(), foreign, "utf8");
		trustKnownHost({ host: "10.0.0.9", port: 22, keyType: "ssh-ed25519", keyBase64: KEY_A });
		const text = readFileSync(knownHostsFilePath(), "utf8");
		expect(text).toContain(`internal.example ssh-rsa ${KEY_B}`);
		expect(readKnownHostsFile()).toHaveLength(2);
	});

	test("reset forgets exactly one host and port", () => {
		trustKnownHost({ host: "a", port: 22, keyType: "ssh-ed25519", keyBase64: KEY_A });
		trustKnownHost({ host: "a", port: 2222, keyType: "ssh-ed25519", keyBase64: KEY_B });
		expect(resetKnownHost("a", 22)).toBe(1);
		const entries = readKnownHostsFile();
		expect(entries).toHaveLength(1);
		expect(entries[0]?.port).toBe(2222);
		// Resetting again is a no-op rather than an error: the UI may retry.
		expect(resetKnownHost("a", 22)).toBe(0);
	});

	test("a missing file reads as no known hosts", () => {
		expect(existsSync(knownHostsFilePath())).toBe(false);
		expect(readKnownHostsFile()).toEqual([]);
	});
});

describe("judging an offered key", () => {
	test("unknown, known, and changed are distinguished", () => {
		expect(judgeKnownHost([], "10.0.0.1", 22).status).toBe("unknown");

		const entries = parseKnownHosts(`10.0.0.1 ssh-ed25519 ${KEY_A}`);
		expect(judgeKnownHost(entries, "10.0.0.1", 22).status).toBe("known");
		expect(judgeKnownHost(entries, "10.0.0.1", 22, { keyBase64: KEY_A }).status).toBe("known");
		// Surrounding whitespace from a scanner must not read as a different key.
		expect(judgeKnownHost(entries, "10.0.0.1", 22, { keyBase64: ` ${KEY_A}\n` }).status).toBe(
			"known",
		);
		const changed = judgeKnownHost(entries, "10.0.0.1", 22, { keyBase64: KEY_B });
		expect(changed.status).toBe("changed");
		if (changed.status === "changed") {
			expect(changed.entry.fingerprint).toBe(fingerprintSha256(KEY_A));
		}
	});
});
