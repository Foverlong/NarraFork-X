import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { Duplex } from "node:stream";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import type { SshSession } from "../../lib/ssh-transport";
import { createSshHostSchema } from "../../lib/validators/ssh-hosts";
import { createSshHost } from "../ssh-host-service";
import {
	activeSshTunnelCount,
	getSshTunnel,
	listSshTunnels,
	resetSshTunnelsForTests,
	setSshTunnelTransportForTests,
	startSshTunnel,
	stopAllSshTunnels,
	stopSshTunnel,
} from "../ssh-tunnel-service";

/** A channel that records what the tunnel writes and can emit what the "remote" sends. */
class FakeChannel extends Duplex {
	readonly written: Buffer[] = [];
	closed = false;

	constructor(readonly destination: { host: string; port: number }) {
		super();
	}

	_read(): void {}

	_write(chunk: Buffer, _encoding: string, callback: () => void): void {
		this.written.push(Buffer.from(chunk));
		callback();
	}

	close(): void {
		this.closed = true;
		this.destroy();
	}

	/** Pretend the remote host answered. */
	fromRemote(data: string): void {
		this.push(Buffer.from(data));
	}

	get text(): string {
		return Buffer.concat(this.written).toString("utf8");
	}
}

function fakeSession(overrides: Partial<SshSession> & { channel?: FakeChannel } = {}): SshSession {
	const channels: FakeChannel[] = [];
	const session: SshSession = {
		hostKeyFingerprint: "SHA256:fixture",
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		readdir: async () => [],
		openShell: async () => {
			throw new Error("not used by tunnel tests");
		},
		forwardOut: async (host, port) => {
			const channel = new FakeChannel({ host, port });
			channels.push(channel);
			return channel as never;
		},
		close: () => {
			for (const channel of channels) channel.destroy();
		},
		...overrides,
	};
	return session;
}

function createProfile() {
	return createSshHost({
		...createSshHostSchema.parse({
			name: "tunnel-host",
			host: "10.0.0.11",
			port: 22,
			username: "deploy",
			authType: "password",
			password: "pw",
		}),
	});
}

async function connectLocal(port: number): Promise<{
	socket: {
		write(data: string): void;
		end(): void;
		on(event: string, cb: (data?: Buffer) => void): void;
	};
	received: () => string;
}> {
	const { createConnection } = await import("node:net");
	let received = "";
	const socket = createConnection({ host: "127.0.0.1", port });
	socket.on("data", (chunk: Buffer) => {
		received += chunk.toString("utf8");
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", () => resolve());
		socket.once("error", reject);
	});
	return {
		socket: {
			write: (data: string) => socket.write(data),
			end: () => socket.end(),
			on: (event, callback) => {
				socket.on(event, callback as never);
			},
		},
		received: () => received,
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("condition not reached in time");
}

beforeEach(() => {
	setSecretEncryption(true);
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	resetSshTunnelsForTests();
});

afterEach(() => {
	resetSshTunnelsForTests();
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
});

describe("starting a tunnel", () => {
	test("binds a loopback port and forwards the connection to the remote target", async () => {
		let seen: { host: string; port: number } | null = null;
		// The transport callback is the only writer, so a direct read would be narrowed to `null`.
		const seenEndpoint = () => seen;
		const session = fakeSession({
			forwardOut: async (host, port) => {
				seen = { host, port };
				return new FakeChannel({ host, port }) as never;
			},
		});
		setSshTunnelTransportForTests({ connect: async () => session });
		const host = createProfile();
		const tunnel = await startSshTunnel(host.id, { remoteHost: "db.internal", remotePort: 5432 });

		expect(tunnel.status).toBe("running");
		expect(tunnel.listenHost).toBe("127.0.0.1");
		expect(tunnel.listenPort).toBeGreaterThan(0);
		expect(tunnel.readyAt).not.toBeNull();

		const client = await connectLocal(tunnel.listenPort);
		await waitFor(() => seen !== null);
		expect(seenEndpoint()).toEqual({ host: "db.internal", port: 5432 });
		client.socket.end();
	});

	test("moves bytes in both directions", async () => {
		let channel: FakeChannel | null = null;
		const activeChannel = () => channel;
		setSshTunnelTransportForTests({
			connect: async () =>
				fakeSession({
					forwardOut: async (host, port) => {
						channel = new FakeChannel({ host, port });
						return channel as never;
					},
				}),
		});
		const host = createProfile();
		const tunnel = await startSshTunnel(host.id, { remoteHost: "db.internal", remotePort: 5432 });
		const client = await connectLocal(tunnel.listenPort);
		await waitFor(() => channel !== null);

		client.socket.write("select 1;");
		await waitFor(() => activeChannel()?.text.includes("select 1;") === true);

		activeChannel()?.fromRemote("ok");
		await waitFor(() => client.received().includes("ok"));
		client.socket.end();
	});

	test("a fixed port is used when asked for, and a busy one is refused", async () => {
		const host = createProfile();
		setSshTunnelTransportForTests({ connect: async () => fakeSession() });
		const first = await startSshTunnel(host.id, { remoteHost: "a", remotePort: 1 });
		await expect(
			startSshTunnel(host.id, { remoteHost: "b", remotePort: 2, listenPort: first.listenPort }),
		).rejects.toThrow(/Cannot listen on 127\.0\.0\.1/);
		// The failed attempt must not leave a phantom entry that counts against the limit.
		expect(activeSshTunnelCount()).toBe(1);
		expect(listSshTunnels()).toHaveLength(1);
		expect(listSshTunnels().filter((tunnel) => tunnel.status === "running")).toHaveLength(1);
	});
});

describe("tunnel failures", () => {
	test("a failed connection closes the listener and reports why", async () => {
		setSshTunnelTransportForTests({
			connect: async () => {
				const { SshFailure } = await import("../../lib/ssh-transport");
				throw new SshFailure("auth-failed", "Authentication failed for deploy@10.0.0.11");
			},
		});
		const host = createProfile();
		const tunnel = await startSshTunnel(host.id, { remoteHost: "db", remotePort: 5432 });
		expect(tunnel.status).toBe("failed");
		expect(tunnel.error).toContain("Authentication failed");
		expect(tunnel.detail).toContain("Authentication failed");
		// Nothing must be left listening on a tunnel that never authenticated.
		await expect(connectLocal(tunnel.listenPort)).rejects.toThrow();
	});

	test("a channel that cannot be opened is recorded, and the local socket is closed", async () => {
		setSshTunnelTransportForTests({
			connect: async () =>
				fakeSession({
					forwardOut: async () => {
						throw new Error("administratively prohibited");
					},
				}),
		});
		const host = createProfile();
		const tunnel = await startSshTunnel(host.id, { remoteHost: "db", remotePort: 5432 });
		const client = await connectLocal(tunnel.listenPort);
		await waitFor(() => (getSshTunnel(tunnel.id).detail ?? "").length > 0);
		expect(getSshTunnel(tunnel.id).detail).toContain("administratively prohibited");
		expect(getSshTunnel(tunnel.id).status).toBe("running");
		client.socket.end();
	});
});

describe("limits and lifecycle", () => {
	test("the active limit is enforced before any socket is bound", async () => {
		setSshTunnelTransportForTests({ connect: async () => fakeSession() });
		const host = createProfile();
		for (let index = 0; index < 16; index++) {
			await startSshTunnel(host.id, { remoteHost: "db", remotePort: 5432 });
		}
		expect(activeSshTunnelCount()).toBe(16);
		await expect(startSshTunnel(host.id, { remoteHost: "db", remotePort: 5432 })).rejects.toThrow(
			/At most 16 SSH tunnels/,
		);
	});

	test("stopping closes the listener and the connection once", async () => {
		let closes = 0;
		const session = fakeSession({ close: () => closes++ });
		setSshTunnelTransportForTests({ connect: async () => session });
		const host = createProfile();
		const tunnel = await startSshTunnel(host.id, { remoteHost: "db", remotePort: 5432 });
		const stopped = stopSshTunnel(tunnel.id);
		expect(stopped.status).toBe("stopped");
		expect(closes).toBe(1);
		// Stopping again is a no-op rather than a second close.
		stopSshTunnel(tunnel.id);
		expect(closes).toBe(1);
		await expect(connectLocal(tunnel.listenPort)).rejects.toThrow();
	});

	test("stopping everything leaves no listener behind", async () => {
		setSshTunnelTransportForTests({ connect: async () => fakeSession() });
		const host = createProfile();
		const first = await startSshTunnel(host.id, { remoteHost: "a", remotePort: 1 });
		const second = await startSshTunnel(host.id, { remoteHost: "b", remotePort: 2 });
		stopAllSshTunnels();
		expect(activeSshTunnelCount()).toBe(0);
		for (const tunnel of [first, second]) {
			await expect(connectLocal(tunnel.listenPort)).rejects.toThrow();
		}
	});

	test("closes the socket instead of truncating when pending data exceeds 64 KiB before forwardOut", async () => {
		let resolveForward!: (channel: FakeChannel) => void;
		let openedChannel: FakeChannel | null = null;
		setSshTunnelTransportForTests({
			connect: async () =>
				fakeSession({
					forwardOut: () =>
						new Promise((resolve) => {
							resolveForward = (channel) => {
								openedChannel = channel;
								resolve(channel as never);
							};
						}),
				}),
		});
		const host = createProfile();
		const tunnel = await startSshTunnel(host.id, { remoteHost: "db", remotePort: 5432 });
		const client = await connectLocal(tunnel.listenPort);
		let closed = false;
		client.socket.on("close", () => {
			closed = true;
		});
		await waitFor(() => typeof resolveForward === "function");
		client.socket.write("x".repeat(65 * 1024));
		await waitFor(() => closed);
		expect(getSshTunnel(tunnel.id).detail).toContain("64 KiB");
		resolveForward(new FakeChannel({ host: "db", port: 5432 }));
		await Bun.sleep(20);
		expect((openedChannel as FakeChannel | null)?.written ?? []).toHaveLength(0);
	});
});

test("an unknown tunnel id is reported as missing", () => {
	expect(() => getSshTunnel("missing")).toThrow();
});
