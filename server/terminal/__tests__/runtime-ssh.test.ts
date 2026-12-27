import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { rmSync } from "node:fs";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import type {
	OpenSshSessionOptions,
	SshSession,
	SshShellHandlers,
	SshShellStream,
} from "../../lib/ssh-transport";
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
			await trustSshKnownHost(host.id, { expectedFingerprint: fixture.fingerprint });
			let output = "";
			const runtime = spawnSshSession({
				hostId: host.id,
				cols: 80,
				rows: 24,
				onData: (data) => {
					output += data;
				},
			});
			await runtime.inputReady;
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
			await trustSshKnownHost(host.id, { expectedFingerprint: fixture.fingerprint });
			let output = "";
			const runtime = spawnSshSession({
				hostId: host.id,
				cols: 80,
				rows: 24,
				onData: (data) => {
					output += data;
				},
			});
			let shellReady = false;
			void runtime.ready?.then(() => {
				shellReady = true;
			});
			runtime.write("before-challenge-secret\r");
			await runtime.inputReady;
			expect(output).toContain("Password: ");
			expect(shellReady).toBe(false);
			expect(output).not.toContain("welcome");
			runtime.write("pw\rtrailing-secret\r");
			runtime.write("between-challenges-secret\r");
			await runtime.ready;
			await waitFor(() => output.includes("welcome"));
			expect(output).not.toContain("pw");
			runtime.write("safe-shell-input\r");
			await waitFor(() => fixture.shellInput.join("").includes("safe-shell-input"));
			expect(fixture.shellInput.join("")).toBe("safe-shell-input\r");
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
			await expect(runtime.inputReady).rejects.toThrow(/not trusted yet/);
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
			await trustSshKnownHost(host.id, { expectedFingerprint: fixture.fingerprint });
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

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((accept, fail) => {
		resolve = accept;
		reject = fail;
	});
	return { promise, resolve, reject };
}

function sessionStub() {
	let handlers: SshShellHandlers | undefined;
	const shell = {
		write: mock<(data: string | Uint8Array) => void>(() => {}),
		resize: mock(() => {}),
		close: mock(() => {}),
	};
	const session = {
		hostKeyFingerprint: "SHA256:test",
		closed: new Promise<never>(() => {}),
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		readdir: async () => [],
		openShell: mock(async (nextHandlers: SshShellHandlers): Promise<SshShellStream> => {
			handlers = nextHandlers;
			return shell;
		}),
		forwardOut: async () => {
			throw new Error("unused");
		},
		close: mock(() => {}),
	} satisfies SshSession;
	return {
		session,
		shell,
		get handlers() {
			return handlers;
		},
	};
}

function spawnTestRuntime() {
	const output: string[] = [];
	const runtime = spawnSshSession({
		hostId: profile().id,
		cols: 80,
		rows: 24,
		onData: (text) => {
			output.push(text);
		},
	});
	return { runtime, output };
}

describe("SSH terminal startup and resource ownership", () => {
	test("natural shell exit closes its session exactly once and preserves the exit code", async () => {
		const stub = sessionStub();
		setSshHostTransportForTests({ connect: async () => stub.session });
		const { runtime } = spawnTestRuntime();
		await runtime.ready;
		stub.handlers?.onClose?.(7);
		expect(await runtime.exited).toBe(7);
		runtime.close();
		runtime.kill();
		stub.handlers?.onClose?.(0);
		expect(stub.session.close).toHaveBeenCalledTimes(1);
		expect(stub.shell.close).toHaveBeenCalledTimes(1);
	});

	test("close and kill are idempotent even when shell.close synchronously reports exit", async () => {
		const stub = sessionStub();
		stub.shell.close.mockImplementation(() => {
			stub.handlers?.onClose?.(0);
		});
		setSshHostTransportForTests({ connect: async () => stub.session });
		const { runtime } = spawnTestRuntime();
		await runtime.ready;
		runtime.kill();
		runtime.close();
		runtime.kill();
		expect(await runtime.exited).toBeNull();
		expect(stub.session.close).toHaveBeenCalledTimes(1);
		expect(stub.shell.close).toHaveBeenCalledTimes(1);
	});

	test("close cancels authentication and rejects both startup barriers without a transport reply", async () => {
		const connect = deferred<SshSession>();
		let signal: AbortSignal | undefined;
		setSshHostTransportForTests({
			connect: (_spec, options) => {
				signal = options?.signal;
				return connect.promise;
			},
		});
		const { runtime } = spawnTestRuntime();
		runtime.close();
		expect(signal?.aborted).toBe(true);
		await expect(runtime.ready).rejects.toThrow(/closed/);
		await expect(runtime.inputReady).rejects.toThrow(/closed/);
		expect(await runtime.exited).toBeNull();
		const late = sessionStub();
		connect.resolve(late.session);
		await waitFor(() => late.session.close.mock.calls.length > 0);
		expect(late.session.close).toHaveBeenCalledTimes(1);
		expect(late.session.openShell).not.toHaveBeenCalled();
	});

	test("cancellation during openShell releases the session immediately and closes a late shell", async () => {
		const stub = sessionStub();
		const opening = deferred<SshShellStream>();
		stub.session.openShell.mockImplementation(() => opening.promise);
		setSshHostTransportForTests({ connect: async () => stub.session });
		const { runtime } = spawnTestRuntime();
		runtime.write("queued input");
		await waitFor(() => stub.session.openShell.mock.calls.length > 0);
		runtime.kill();
		await expect(runtime.inputReady).rejects.toThrow(/closed/);
		await expect(runtime.ready).rejects.toThrow(/closed/);
		expect(stub.session.close).toHaveBeenCalledTimes(1);
		opening.resolve(stub.shell);
		await waitFor(() => stub.shell.close.mock.calls.length > 0);
		expect(stub.shell.close).toHaveBeenCalledTimes(1);
		expect(stub.shell.write).not.toHaveBeenCalled();
		runtime.close();
		expect(stub.session.close).toHaveBeenCalledTimes(1);
	});

	test("openShell failure rejects inputReady and releases the authenticated session", async () => {
		const stub = sessionStub();
		stub.session.openShell.mockImplementation(async () => {
			throw new Error("shell denied");
		});
		setSshHostTransportForTests({ connect: async () => stub.session });
		const { runtime } = spawnTestRuntime();
		await expect(runtime.inputReady).rejects.toThrow(/shell denied/);
		await expect(runtime.ready).rejects.toThrow(/shell denied/);
		expect(await runtime.exited).toBeNull();
		expect(stub.session.close).toHaveBeenCalledTimes(1);
	});

	test("empty challenges answer immediately; active prompts decode split UTF-8 without echo", async () => {
		const connect = deferred<SshSession>();
		let options: OpenSshSessionOptions = {};
		setSshHostTransportForTests({
			connect: (_spec, next) => {
				options = next ?? {};
				return connect.promise;
			},
		});
		const { runtime, output } = spawnTestRuntime();
		const empty = mock(() => {});
		options.onKeyboardPrompt?.([], empty);
		expect(empty).toHaveBeenCalledWith([]);
		const finish = mock(() => {});
		options.onKeyboardPrompt?.([{ prompt: "Password: ", echo: false }], finish);
		await runtime.inputReady;
		const secret = new TextEncoder().encode("密😀码");
		for (const byte of secret) runtime.write(new Uint8Array([byte]));
		runtime.write("\rignored secret");
		expect(finish).toHaveBeenCalledWith(["密😀码"]);
		expect(output.join("")).toBe("Password: \r\n");
		runtime.close();
		await expect(runtime.ready).rejects.toThrow(/closed/);
		connect.reject(new Error("cancelled"));
	});

	test("Ctrl-C cancels the current interactive connection without submitting an answer", async () => {
		const connect = deferred<SshSession>();
		let options: OpenSshSessionOptions = {};
		setSshHostTransportForTests({
			connect: (_spec, next) => {
				options = next ?? {};
				return connect.promise;
			},
		});
		const { runtime } = spawnTestRuntime();
		const finish = mock(() => {});
		options.onKeyboardPrompt?.([{ prompt: "OTP: ", echo: false }], finish);
		await runtime.inputReady;
		runtime.write("secret\u0003");
		runtime.write("ignored\r");
		expect(options.signal?.aborted).toBe(true);
		expect(finish).not.toHaveBeenCalled();
		await expect(runtime.ready).rejects.toThrow(/closed/);
		connect.reject(new Error("cancelled"));
	});

	test("a startup error remains observable when callers attach after the rejection turn", async () => {
		setSshHostTransportForTests({
			connect: async () => {
				throw new Error("credential read failed");
			},
		});
		const { runtime } = spawnTestRuntime();
		// Bun reports an unhandled rejection if either public barrier lacks its internal observer.
		await Bun.sleep(1);
		await expect(runtime.ready).rejects.toThrow(/credential read failed/);
		await expect(runtime.inputReady).rejects.toThrow(/credential read failed/);
		expect(await runtime.exited).toBeNull();
	});

	test("a completed challenge cannot capture more input and Ctrl-C also cancels between challenges", async () => {
		const connect = deferred<SshSession>();
		let options: OpenSshSessionOptions = {};
		setSshHostTransportForTests({
			connect: (_spec, next) => {
				options = next ?? {};
				return connect.promise;
			},
		});
		const { runtime, output } = spawnTestRuntime();
		const finish = mock(() => {});
		options.onKeyboardPrompt?.(
			[
				{ prompt: "Password: ", echo: false },
				{ prompt: "OTP: ", echo: false },
			],
			finish,
		);
		await runtime.inputReady;
		runtime.write("secret\r\n123456\r\n");
		expect(finish).toHaveBeenCalledWith(["secret", "123456"]);
		runtime.write("must not answer again\r");
		expect(finish).toHaveBeenCalledTimes(1);
		runtime.write("\u0003");
		expect(options.signal?.aborted).toBe(true);
		expect(output.join("")).toBe("Password: \r\nOTP: \r\n^C\r\n");
		await expect(runtime.ready).rejects.toThrow(/closed/);
		connect.reject(new Error("cancelled"));
	});

	test("queued input has a hard 64 KiB UTF-8 limit and never truncates a code point", async () => {
		const stub = sessionStub();
		const connect = deferred<SshSession>();
		setSshHostTransportForTests({ connect: () => connect.promise });
		const { runtime } = spawnTestRuntime();
		runtime.write("a".repeat(65533));
		runtime.write("密😀".repeat(1000));
		runtime.write("overflow");
		connect.resolve(stub.session);
		await runtime.ready;
		expect(stub.shell.write).toHaveBeenCalledWith(`${"a".repeat(65533)}密`);
		expect(Buffer.byteLength(stub.shell.write.mock.calls[0]?.[0] ?? "")).toBe(65536);
		runtime.close();
	});
});
