import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { setSecretEncryption } from "../../lib/secret-store";
import { getSshHostStore, resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { knownHostsFilePath } from "../../lib/ssh-known-hosts";
import { createSshTunnelSchema } from "../../lib/validators/ssh-tunnels";
import { createSshHost } from "../ssh-host-service";
import {
	activeSshTunnelCount,
	getSshTunnel,
	listSshTunnels,
	resetSshTunnelsForTests,
	type SshTunnelProcess,
	setSshTunnelTransportForTests,
	startSshTunnel,
	stopAllSshTunnels,
	stopSshTunnel,
} from "../ssh-tunnel-service";

/**
 * Tunnels are exercised through an injected spawner and port probe, so no `ssh` binary runs and
 * nothing binds a real port. What these tests pin down is the contract the routes and UI rely
 * on: the exact forward specification, the readiness/failure state machine, and that stopping
 * a tunnel is idempotent.
 */

function keyHost(): string {
	const host = createSshHost({
		name: "prod-db-1",
		host: "10.0.0.42",
		port: 22,
		username: "deploy",
		authType: "privateKey",
		privateKeyPath: "/keys/id_ed25519",
	});
	return host.id;
}

function passwordHost(): string {
	const host = createSshHost({
		name: "legacy-box",
		host: "10.0.0.9",
		port: 22,
		username: "root",
		authType: "password",
		password: "hunter2",
	});
	return host.id;
}

/** A fake `ssh` child: records the argv, resolves on demand, counts kills. */
function fakeProcess() {
	let resolveExit: (code: number | null) => void = () => {};
	const state = { killed: 0, argv: [] as string[] };
	const exited = new Promise<number | null>((resolve) => {
		resolveExit = resolve;
	});
	return {
		state,
		process: (args: string[], _onStderr: (chunk: string) => void): SshTunnelProcess => {
			state.argv = args;
			return {
				pid: 4242,
				kill: () => {
					state.killed += 1;
					resolveExit(0);
				},
				exited,
			};
		},
		exit: (code: number | null) => resolveExit(code),
	};
}

beforeEach(() => {
	setSecretEncryption(true);
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
	resetSshTunnelsForTests();
});

afterEach(() => {
	stopAllSshTunnels();
	resetSshTunnelsForTests();
	rmSync(getSshHostStore().filePath, { force: true });
	rmSync(knownHostsFilePath(), { force: true });
	resetSshHostStoreForTests();
});

describe("startSshTunnel", () => {
	test("forwards a loopback port to the remote target once the listener accepts", async () => {
		const hostId = keyHost();
		const fake = fakeProcess();
		let probes = 0;
		setSshTunnelTransportForTests({
			spawn: fake.process,
			allocate: () => 40123,
			probe: async () => {
				probes += 1;
				// Not ready on the first poll: the state machine must wait, not assume.
				return probes > 1;
			},
			readyTimeoutMs: 400,
			readyPollMs: 1,
		});

		const tunnel = await startSshTunnel(hostId, {
			remoteHost: "db.internal",
			remotePort: 5432,
		});

		expect(tunnel.status).toBe("running");
		expect(tunnel.listenHost).toBe("127.0.0.1");
		expect(tunnel.listenPort).toBe(40123);
		expect(tunnel.remoteHost).toBe("db.internal");
		expect(tunnel.remotePort).toBe(5432);
		expect(tunnel.readyAt).not.toBeNull();
		expect(tunnel.pid).toBe(4242);
		expect(probes).toBeGreaterThan(1);

		const argv = fake.state.argv;
		expect(argv[0]).toBe("ssh");
		// `-N` (no remote command), fail fast when the forward cannot bind, and the forward itself.
		expect(argv).toContain("-N");
		expect(argv).toContain("ExitOnForwardFailure=yes");
		const lIndex = argv.indexOf("-L");
		expect(argv[lIndex + 1]).toBe("127.0.0.1:40123:db.internal:5432");
		// Options live before the destination, or ssh would read them as a remote command.
		expect(argv.indexOf("-L")).toBeLessThan(argv.indexOf("--"));
		expect(argv).toContain("BatchMode=yes");
		expect(argv.at(-1)?.endsWith("10.0.0.42")).toBe(true);
	});

	test("an explicit listen port is used instead of an allocated one", async () => {
		const hostId = keyHost();
		setSshTunnelTransportForTests({
			spawn: fakeProcess().process,
			allocate: () => {
				throw new Error("must not allocate when a port is pinned");
			},
			probe: async () => true,
			readyTimeoutMs: 400,
			readyPollMs: 1,
		});

		const tunnel = await startSshTunnel(hostId, {
			remoteHost: "127.0.0.1",
			remotePort: 8080,
			listenPort: 18080,
		});
		expect(tunnel.listenPort).toBe(18080);
		expect(tunnel.status).toBe("running");
	});

	test("a password profile is refused: a tunnel cannot answer an interactive prompt", async () => {
		const hostId = passwordHost();
		setSshTunnelTransportForTests({ spawn: fakeProcess().process, probe: async () => true });
		await expect(
			startSshTunnel(hostId, { remoteHost: "db.internal", remotePort: 5432 }),
		).rejects.toThrow(/private-key profile/);
		expect(activeSshTunnelCount()).toBe(0);
	});

	test("an unknown host id is a not-found, not a spawn attempt", async () => {
		let spawned = 0;
		setSshTunnelTransportForTests({
			spawn: (args, onStderr) => {
				spawned += 1;
				return fakeProcess().process(args, onStderr);
			},
		});
		await expect(
			startSshTunnel("nope", { remoteHost: "db.internal", remotePort: 5432 }),
		).rejects.toThrow();
		expect(spawned).toBe(0);
	});

	test("stderr from the client becomes the failure reason when the listener never opens", async () => {
		const hostId = keyHost();
		let stderrSink: (chunk: string) => void = () => {};
		setSshTunnelTransportForTests({
			spawn: (args, onStderr) => {
				stderrSink = onStderr;
				const proc = fakeProcess().process(args, onStderr);
				stderrSink("bind [127.0.0.1]:40123: Address already in use\r\n");
				return proc;
			},
			allocate: () => 40123,
			probe: async () => false,
			readyTimeoutMs: 400,
			readyPollMs: 1,
		});

		const tunnel = await startSshTunnel(hostId, {
			remoteHost: "db.internal",
			remotePort: 5432,
		});
		expect(tunnel.status).toBe("failed");
		expect(tunnel.error).toContain("Address already in use");
		expect(tunnel.stderrTail).toContain("Address already in use");
	});

	test("a listener that never opens times out instead of reporting success", async () => {
		const hostId = keyHost();
		setSshTunnelTransportForTests({
			spawn: fakeProcess().process,
			allocate: () => 40124,
			probe: async () => false,
			readyTimeoutMs: 30,
			readyPollMs: 5,
		});
		const tunnel = await startSshTunnel(hostId, {
			remoteHost: "db.internal",
			remotePort: 5432,
		});
		expect(tunnel.status).toBe("failed");
		expect(tunnel.error).toContain("never accepted a connection");
	});
});

describe("stopSshTunnel", () => {
	test("stops a running tunnel, kills the child, and is idempotent", async () => {
		const hostId = keyHost();
		const fake = fakeProcess();
		setSshTunnelTransportForTests({
			spawn: fake.process,
			allocate: () => 40125,
			probe: async () => true,
			readyTimeoutMs: 400,
			readyPollMs: 1,
		});
		const tunnel = await startSshTunnel(hostId, {
			remoteHost: "db.internal",
			remotePort: 5432,
		});

		const stopped = stopSshTunnel(tunnel.id);
		expect(stopped.status).toBe("stopped");
		expect(stopped.error).toBeNull();
		expect(fake.state.killed).toBe(1);

		const again = stopSshTunnel(tunnel.id);
		expect(again.status).toBe("stopped");
		expect(fake.state.killed).toBe(1);
	});

	test("an unknown tunnel id is a not-found", () => {
		expect(() => stopSshTunnel("nope")).toThrow();
	});
});

describe("listing", () => {
	test("summaries carry no SSH secrets and are scoped per host", async () => {
		const hostId = keyHost();
		setSshTunnelTransportForTests({
			spawn: fakeProcess().process,
			allocate: () => 40126,
			probe: async () => true,
			readyTimeoutMs: 400,
			readyPollMs: 1,
		});
		const tunnel = await startSshTunnel(hostId, {
			remoteHost: "db.internal",
			remotePort: 5432,
		});
		const serialized = JSON.stringify(tunnel);
		expect(serialized).not.toContain("id_ed25519");
		expect(serialized).not.toContain("/keys/");
		expect(listSshTunnels(hostId).map((entry) => entry.id)).toEqual([tunnel.id]);
		expect(listSshTunnels("other-host")).toEqual([]);
		expect(getSshTunnel(tunnel.id).status).toBe("running");
	});
});

describe("createSshTunnelSchema", () => {
	test("rejects a listen address, unknown keys, and out-of-range ports", () => {
		expect(createSshTunnelSchema.safeParse({ remoteHost: "db", remotePort: 5432 }).success).toBe(
			true,
		);
		expect(
			createSshTunnelSchema.safeParse({
				remoteHost: "db",
				remotePort: 5432,
				listenHost: "0.0.0.0",
			}).success,
		).toBe(false);
		expect(createSshTunnelSchema.safeParse({ remoteHost: "db", remotePort: 0 }).success).toBe(
			false,
		);
		expect(createSshTunnelSchema.safeParse({ remoteHost: "", remotePort: 5432 }).success).toBe(
			false,
		);
		expect(
			createSshTunnelSchema.safeParse({ remoteHost: "db", remotePort: 5432, listenPort: 70000 })
				.success,
		).toBe(false);
	});
});
