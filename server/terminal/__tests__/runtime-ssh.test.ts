import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import { createSshHostSchema } from "../../lib/validators/ssh-hosts";
import {
	createSshHost,
	setSshHostTransportForTests,
	trustSshKnownHost,
} from "../../services/ssh-host-service";
import { spawnSshSession } from "../runtime-ssh";

function profile(overrides: Record<string, unknown> = {}) {
	return createSshHost({
		...createSshHostSchema.parse({
			name: "term-host",
			host: "127.0.0.1",
			port: 22,
			username: "deploy",
			authType: "password",
			password: "pw",
			...overrides,
		}),
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("condition not reached in time");
}

let sshHome: { restore(): void } | null = null;

beforeEach(() => {
	// Each SSH test file owns its data directory, so a concurrent file cannot wipe this one's
	// trust file mid-test.
	sshHome = createIsolatedSshHome("terminal");
	setSecretEncryption(true);
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
});

afterEach(async () => {
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
	sshHome?.restore();
	sshHome = null;
});

describe("an SSH terminal", () => {
	test("opens a shell on the remote host and shows what it prints", async () => {
		const { startSshServerFixture } = await import("../../services/__tests__/ssh-server-fixture");
		const fixture = await startSshServerFixture();
		try {
			// The profile has to carry the fixture's port, so it is created after the server.
			const host = createProfile(String(fixture.port));
			await trustSshKnownHost(host.id);
			let output = "";
			const runtime = spawnSshSession({
				hostId: host.id,
				cols: 80,
				rows: 24,
				onData: (data) => {
					output += data;
				},
			});
			await runtime.ready;
			await waitFor(() => output.includes("welcome"));
			expect(runtime.pid).toBeNull();
			runtime.write("hi\r");
			await waitFor(() => output.includes("echo:hi"));
			runtime.close();
		} finally {
			await fixture.stop();
		}
	});

	test("answers a keyboard-interactive challenge from the terminal itself", async () => {
		const { startSshServerFixture } = await import("../../services/__tests__/ssh-server-fixture");
		const fixture = await startSshServerFixture({ requireKeyboardInteractive: true });
		try {
			// No stored secret: the only way in is answering the prompt, which is the point.
			const host = createProfile(String(fixture.port), {
				authType: "keyboardInteractive",
				password: "",
			});
			await trustSshKnownHost(host.id);
			let output = "";
			const runtime = spawnSshSession({
				hostId: host.id,
				cols: 80,
				rows: 24,
				onData: (data) => {
					output += data;
				},
			});
			await waitFor(() => output.includes("Password: "));
			expect(output).not.toContain("welcome");
			runtime.write("pw\r");
			await runtime.ready;
			await waitFor(() => output.includes("welcome"));
			runtime.close();
		} finally {
			await fixture.stop();
		}
	});

	test("an untrusted host key fails the terminal instead of opening a shell", async () => {
		const { startSshServerFixture } = await import("../../services/__tests__/ssh-server-fixture");
		const fixture = await startSshServerFixture();
		try {
			const host = createProfile(String(fixture.port));
			let output = "";
			const runtime = spawnSshSession({
				hostId: host.id,
				cols: 80,
				rows: 24,
				onData: (data) => {
					output += data;
				},
			});
			await expect(runtime.ready).rejects.toThrow(/not trusted yet/);
			expect(output).toBe("");
			expect(await runtime.exited).toBeNull();
		} finally {
			await fixture.stop();
		}
	});

	test("input typed before the shell exists is queued, not dropped", async () => {
		const { startSshServerFixture } = await import("../../services/__tests__/ssh-server-fixture");
		const fixture = await startSshServerFixture();
		try {
			const host = createProfile(String(fixture.port));
			await trustSshKnownHost(host.id);
			let output = "";
			const runtime = spawnSshSession({
				hostId: host.id,
				cols: 80,
				rows: 24,
				onData: (data) => {
					output += data;
				},
			});
			runtime.write("early\r");
			await runtime.ready;
			await waitFor(() => output.includes("echo:early"));
			runtime.close();
		} finally {
			await fixture.stop();
		}
	});
});

function createProfile(port: string, overrides: Record<string, unknown> = {}) {
	return profile({ port: Number(port), ...overrides });
}
