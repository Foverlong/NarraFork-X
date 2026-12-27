import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { Duplex } from "node:stream";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import { SshFailure, type SshSession } from "../../lib/ssh-transport";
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
		closed: new Promise<never>(() => {}),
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

let sshHome: ReturnType<typeof createIsolatedSshHome>;
beforeEach(() => {
	sshHome = createIsolatedSshHome("tunnels");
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
	sshHome.restore();
});

function memoryTunnel(
	connect: NonNullable<Parameters<typeof setSshTunnelTransportForTests>[0]>["connect"],
) {
	type Transport = NonNullable<Parameters<typeof setSshTunnelTransportForTests>[0]>;
	let handlers!: Parameters<NonNullable<Transport["listen"]>>[0]["socket"];
	let stops = 0;
	setSshTunnelTransportForTests({
		connect,
		listen: ({ socket }) => {
			handlers = socket;
			return {
				port: 45678,
				stop() {
					stops++;
				},
			};
		},
	});
	const starting = startSshTunnel(createProfile().id, { remoteHost: "db", remotePort: 5432 });
	return { starting, handlers, stops: () => stops };
}

async function slowReceiver(capacities: number[]) {
	const channel = new FakeChannel({ host: "db", port: 5432 });
	const fixture = memoryTunnel(async () =>
		fakeSession({ forwardOut: async () => channel as never }),
	);
	const tunnel = await fixture.starting;
	const accepted: Buffer[] = [];
	let ends = 0;
	const socket = {
		write(data: Uint8Array) {
			const size = Math.min(capacities.shift() ?? data.byteLength, data.byteLength);
			if (size > 0) accepted.push(Buffer.from(data.subarray(0, size)));
			return size;
		},
		pause() {},
		resume() {},
		end() {
			ends++;
		},
	};
	fixture.handlers.open(socket);
	await waitFor(() => channel.listenerCount("data") === 1);
	return {
		tunnel,
		channel,
		socket,
		handlers: fixture.handlers,
		drain: () => fixture.handlers.drain(socket),
		received: () => Buffer.concat(accepted),
		ends: () => ends,
	};
}

describe("in-memory tunnel lifecycle and backpressure", () => {
	test("stop during handshake cancels it, closes a late session and never returns to running", async () => {
		const opening = Promise.withResolvers<SshSession>();
		let aborted = false;
		let closes = 0;
		const fixture = memoryTunnel((_id, signal) => {
			signal.addEventListener("abort", () => {
				aborted = true;
			});
			return opening.promise;
		});
		const [pending] = listSshTunnels();
		expect(pending.status).toBe("starting");
		const stopped = stopSshTunnel(pending.id);
		expect(aborted).toBe(true);
		opening.resolve(
			fakeSession({
				close() {
					closes++;
				},
			}),
		);
		expect(await fixture.starting).toEqual(stopped);
		expect(stopped.status).toBe("stopped");
		expect(activeSshTunnelCount()).toBe(0);
		expect(fixture.stops()).toBe(1);
		expect(closes).toBe(1);
	});

	test("shutdown during handshake keeps stopped even if cancellation rejects", async () => {
		const opening = Promise.withResolvers<SshSession>();
		const fixture = memoryTunnel(() => opening.promise);
		stopAllSshTunnels();
		opening.reject(new Error("cancelled"));
		expect(await fixture.starting).toMatchObject({ status: "stopped", error: null });
		expect(fixture.stops()).toBe(1);
	});

	test("loss of the SSH session fails the tunnel and closes its listener and open channels once", async () => {
		const lost = Promise.withResolvers<SshFailure>();
		const channel = new FakeChannel({ host: "db", port: 5432 });
		const fixture = memoryTunnel(async () =>
			fakeSession({ closed: lost.promise, forwardOut: async () => channel as never }),
		);
		const tunnel = await fixture.starting;
		fixture.handlers.open({ write: () => 0, end() {}, pause() {}, resume() {} });
		await waitFor(() => channel.listenerCount("data") === 1);
		lost.resolve(new SshFailure("unreachable", "SSH connection lost"));
		await lost.promise;
		expect(getSshTunnel(tunnel.id)).toMatchObject({
			status: "failed",
			error: "SSH connection lost",
		});
		expect(channel.destroyed).toBe(true);
		expect(activeSshTunnelCount()).toBe(0);
		stopSshTunnel(tunnel.id);
		expect(fixture.stops()).toBe(1);
	});

	test("short and zero writes pause SSH and drain binary suffixes exactly once in order", async () => {
		const f = await slowReceiver([3, 0, 1, 2, 1]);
		const first = Buffer.from([0, 255, 17, 7, 0, 4]);
		const second = Buffer.from([128, 13, 10]);
		f.channel.emit("data", first);
		expect(f.channel.isPaused()).toBe(true);
		f.channel.emit("data", second);
		expect(f.received()).toEqual(first.subarray(0, 3));
		f.drain();
		expect(f.received()).toEqual(first.subarray(0, 3));
		f.drain();
		f.drain();
		expect(f.channel.isPaused()).toBe(true);
		f.drain();
		f.drain();
		expect(f.channel.isPaused()).toBe(false);
		expect(f.received()).toEqual(Buffer.concat([first, second]));
		expect(f.ends()).toBe(0);
	});

	test("remote close waits for local drain; local close stops retrying", async () => {
		const f = await slowReceiver([0, 1]);
		f.channel.emit("data", Buffer.from("abcd"));
		f.channel.emit("close");
		f.drain();
		expect(f.ends()).toBe(0);
		f.drain();
		f.drain();
		expect(f.received().toString()).toBe("abcd");
		expect(f.ends()).toBe(1);
		const g = await slowReceiver([1]);
		g.channel.emit("data", Buffer.from("abcd"));
		g.handlers.close(g.socket);
		g.drain();
		expect(g.received().toString()).toBe("a");
		expect(g.channel.destroyed).toBe(true);
	});

	test("a non-cooperating source over budget fails just its socket instead of silently truncating", async () => {
		const f = await slowReceiver([0]);
		f.channel.emit("data", Buffer.alloc(256 * 1024));
		expect(f.ends()).toBe(0);
		f.channel.emit("data", Buffer.from("x"));
		f.drain();
		expect(f.ends()).toBe(1);
		expect(f.channel.destroyed).toBe(true);
		expect(getSshTunnel(f.tunnel.id).detail).toContain("256 KiB");
		expect(getSshTunnel(f.tunnel.id).status).toBe("running");
	});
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
