import {
	type CreateSshTunnelInput,
	SSH_TUNNEL_LIMITS,
	type SshTunnelSummary,
} from "@shared/ssh-tunnels";
import { NotFoundError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { registerPostShutdownHook } from "../lib/post-shutdown-hooks";
import { buildSshArgs, requireBatchSshHost } from "./ssh-host-service";

/**
 * Local port forwarding, one `ssh -N -L` child process per tunnel.
 *
 * Design decisions that matter:
 * - The listener binds loopback only. Exposing a tunnel on the LAN would hand every peer a
 *   route into whatever the SSH server can reach, which is a different (much larger) feature.
 * - Non-interactive only: a tunnel needs `BatchMode`, so a password profile is refused up
 *   front instead of failing as "permission denied" minutes later.
 * - The child is killed on server shutdown; a tunnel outliving its NarraFork would be an
 *   unattended listener with nobody left to close it.
 */

const LISTEN_HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 12_000;
const READY_POLL_MS = 120;

export interface SshTunnelProcess {
	pid: number | null;
	kill(signal?: number): void;
	exited: Promise<number | null>;
}

export type SshTunnelSpawner = (
	args: string[],
	onStderr: (chunk: string) => void,
) => SshTunnelProcess;

const defaultSpawner: SshTunnelSpawner = (args, onStderr) => {
	const proc = Bun.spawn(args, {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		env: { ...process.env, LC_ALL: "C" },
	});
	void (async () => {
		const reader = proc.stderr.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) onStderr(decoder.decode(value, { stream: true }));
			}
		} catch {
			// The stream is torn down with the process; the exit watcher reports the outcome.
		}
	})();
	return {
		pid: proc.pid ?? null,
		kill: (signal) => proc.kill(signal),
		exited: proc.exited,
	};
};

/** Whether something accepts connections on a loopback port right now. */
async function probeLoopbackPort(port: number, timeoutMs = 400): Promise<boolean> {
	return await new Promise<boolean>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (open: boolean, socket?: { end(): void }) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			socket?.end();
			resolve(open);
		};
		timer = setTimeout(() => finish(false), timeoutMs);
		Bun.connect({
			hostname: LISTEN_HOST,
			port,
			socket: {
				open(socket) {
					finish(true, socket);
				},
				data() {},
				error() {
					finish(false);
				},
				close() {
					finish(false);
				},
				connectError() {
					finish(false);
				},
			},
		}).catch(() => finish(false));
	});
}

/** Ask the kernel for a free loopback port, then release it for `ssh` to bind. */
function allocateLoopbackPort(): number {
	const listener = Bun.listen({
		hostname: LISTEN_HOST,
		port: 0,
		socket: {
			open() {},
			data() {},
		},
	});
	const port = listener.port;
	listener.stop(true);
	return port;
}

interface ActiveTunnel extends SshTunnelSummary {
	proc: SshTunnelProcess | null;
	/** Set when this server asked the process to stop, so its exit is not reported as a failure. */
	stoppedByUs: boolean;
}

const tunnels = new Map<string, ActiveTunnel>();
let spawnTunnel: SshTunnelSpawner = defaultSpawner;
let probePort: (port: number) => Promise<boolean> = probeLoopbackPort;
let allocatePort: () => number = allocateLoopbackPort;
let readyTimeoutMs = READY_TIMEOUT_MS;
let readyPollMs = READY_POLL_MS;
let shutdownHookRegistered = false;

/** Tests replace process spawning and port probing so no `ssh` binary or socket is needed. */
export function setSshTunnelTransportForTests(transport?: {
	spawn?: SshTunnelSpawner;
	probe?: (port: number) => Promise<boolean>;
	allocate?: () => number;
	/** Readiness window; tests shrink it so the failure path does not take 12 s. */
	readyTimeoutMs?: number;
	readyPollMs?: number;
}): void {
	spawnTunnel = transport?.spawn ?? defaultSpawner;
	probePort = transport?.probe ?? probeLoopbackPort;
	allocatePort = transport?.allocate ?? allocateLoopbackPort;
	readyTimeoutMs = transport?.readyTimeoutMs ?? READY_TIMEOUT_MS;
	readyPollMs = transport?.readyPollMs ?? READY_POLL_MS;
}

function toSummary(tunnel: ActiveTunnel): SshTunnelSummary {
	return {
		id: tunnel.id,
		hostId: tunnel.hostId,
		hostName: tunnel.hostName,
		status: tunnel.status,
		listenHost: tunnel.listenHost,
		listenPort: tunnel.listenPort,
		remoteHost: tunnel.remoteHost,
		remotePort: tunnel.remotePort,
		pid: tunnel.proc?.pid ?? null,
		createdAt: tunnel.createdAt,
		readyAt: tunnel.readyAt,
		stoppedAt: tunnel.stoppedAt,
		error: tunnel.error,
		stderrTail: tunnel.stderrTail,
	};
}

function pruneFinished(): void {
	const finished = [...tunnels.values()].filter(
		(tunnel) => tunnel.status === "stopped" || tunnel.status === "failed",
	);
	if (finished.length <= SSH_TUNNEL_LIMITS.kept) return;
	for (const tunnel of finished
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.slice(0, finished.length - SSH_TUNNEL_LIMITS.kept)) {
		tunnels.delete(tunnel.id);
	}
}

function appendStderr(tunnel: ActiveTunnel, chunk: string): void {
	if (!chunk) return;
	const next = `${tunnel.stderrTail ?? ""}${chunk}`;
	tunnel.stderrTail =
		next.length > SSH_TUNNEL_LIMITS.stderrTail
			? next.slice(next.length - SSH_TUNNEL_LIMITS.stderrTail)
			: next;
}

function ensureShutdownHook(): void {
	if (shutdownHookRegistered) return;
	shutdownHookRegistered = true;
	registerPostShutdownHook("ssh-tunnels", () => {
		for (const tunnel of tunnels.values()) {
			if (!tunnel.proc || tunnel.status === "stopped" || tunnel.status === "failed") continue;
			tunnel.stoppedByUs = true;
			try {
				tunnel.proc.kill();
			} catch (error) {
				logger.warn("Failed to stop SSH tunnel at shutdown", {
					tunnelId: tunnel.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	});
}

export function listSshTunnels(hostId?: string): SshTunnelSummary[] {
	return [...tunnels.values()]
		.filter((tunnel) => !hostId || tunnel.hostId === hostId)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.map(toSummary);
}

export function getSshTunnel(tunnelId: string): SshTunnelSummary {
	const tunnel = tunnels.get(tunnelId);
	if (!tunnel) throw new NotFoundError("SSH tunnel", tunnelId);
	return toSummary(tunnel);
}

export function activeSshTunnelCount(): number {
	return [...tunnels.values()].filter(
		(tunnel) => tunnel.status === "starting" || tunnel.status === "running",
	).length;
}

export async function startSshTunnel(
	hostId: string,
	input: CreateSshTunnelInput,
): Promise<SshTunnelSummary> {
	ensureShutdownHook();
	const host = requireBatchSshHost(hostId);
	if (input.remoteHost.trim() === "") throw new ValidationError("remoteHost is required");
	if (activeSshTunnelCount() >= SSH_TUNNEL_LIMITS.active) {
		throw new ValidationError(
			`At most ${SSH_TUNNEL_LIMITS.active} SSH tunnels can run at once; stop one first`,
		);
	}

	const listenPort = input.listenPort ?? allocatePort();
	const args = [
		"ssh",
		...buildSshArgs(host, {
			timeoutMs: readyTimeoutMs,
			batch: true,
			extraOptions: [
				"-N",
				"-o",
				"ExitOnForwardFailure=yes",
				"-L",
				`${LISTEN_HOST}:${listenPort}:${input.remoteHost}:${input.remotePort}`,
			],
		}),
	];

	const tunnel: ActiveTunnel = {
		id: generateId(),
		hostId,
		hostName: host.name,
		status: "starting",
		listenHost: LISTEN_HOST,
		listenPort,
		remoteHost: input.remoteHost,
		remotePort: input.remotePort,
		pid: null,
		createdAt: new Date().toISOString(),
		readyAt: null,
		stoppedAt: null,
		error: null,
		stderrTail: null,
		proc: null,
		stoppedByUs: false,
	};
	tunnels.set(tunnel.id, tunnel);
	pruneFinished();

	const markFailed = (message: string) => {
		if (tunnel.status === "stopped" || tunnel.status === "failed") return;
		tunnel.status = "failed";
		tunnel.error = message;
		tunnel.stoppedAt = new Date().toISOString();
		tunnel.stoppedByUs = true;
		try {
			tunnel.proc?.kill();
		} catch {
			// Already gone.
		}
	};

	try {
		tunnel.proc = spawnTunnel(args, (chunk) => appendStderr(tunnel, chunk));
	} catch (error) {
		tunnel.status = "failed";
		tunnel.error = error instanceof Error ? error.message : String(error);
		tunnel.stoppedAt = tunnel.createdAt;
		throw new ValidationError(`Could not start the SSH client: ${tunnel.error}`);
	}
	tunnel.pid = tunnel.proc.pid;

	const exitOutcome = tunnel.proc.exited.then((code) => {
		if (tunnel.stoppedByUs) return;
		if (tunnel.status === "starting") {
			markFailed(
				tunnel.stderrTail?.trim().slice(-300) ||
					`The SSH client exited before the tunnel was ready (code ${code ?? "?"})`,
			);
			return;
		}
		if (code === 0) {
			tunnel.status = "stopped";
			tunnel.stoppedAt = new Date().toISOString();
			tunnel.error = "The SSH session ended";
			return;
		}
		const previous = tunnel.status;
		tunnel.status = "failed";
		tunnel.stoppedAt = new Date().toISOString();
		tunnel.error =
			tunnel.stderrTail?.trim().slice(-300) || `The SSH client exited (code ${code ?? "?"})`;
		logger.warn("SSH tunnel exited", { tunnelId: tunnel.id, code, previous });
	});

	const deadline = Date.now() + readyTimeoutMs;
	for (;;) {
		if (tunnel.status === "failed" || tunnel.status === "stopped") {
			await exitOutcome;
			return toSummary(tunnel);
		}
		if (await probePort(listenPort)) {
			tunnel.status = "running";
			tunnel.readyAt = new Date().toISOString();
			logger.info("SSH tunnel ready", {
				tunnelId: tunnel.id,
				hostId,
				listenPort,
				remote: `${input.remoteHost}:${input.remotePort}`,
			});
			return toSummary(tunnel);
		}
		if (Date.now() > deadline) {
			markFailed(
				tunnel.stderrTail?.trim().slice(-300) ||
					`The local listener on ${LISTEN_HOST}:${listenPort} never accepted a connection`,
			);
			await exitOutcome;
			return toSummary(tunnel);
		}
		await Bun.sleep(readyPollMs);
	}
}

export function stopSshTunnel(tunnelId: string): SshTunnelSummary {
	const tunnel = tunnels.get(tunnelId);
	if (!tunnel) throw new NotFoundError("SSH tunnel", tunnelId);
	if (tunnel.status === "stopped" || tunnel.status === "failed") return toSummary(tunnel);
	tunnel.stoppedByUs = true;
	try {
		tunnel.proc?.kill();
	} catch {
		// The exit watcher already ran.
	}
	tunnel.status = "stopped";
	tunnel.stoppedAt = new Date().toISOString();
	tunnel.error = null;
	logger.info("SSH tunnel stopped", { tunnelId, listenPort: tunnel.listenPort });
	return toSummary(tunnel);
}

/** Stop every tunnel (shutdown hook, tests). */
export function stopAllSshTunnels(): void {
	for (const tunnel of tunnels.values()) {
		if (tunnel.status === "stopped" || tunnel.status === "failed") continue;
		tunnel.stoppedByUs = true;
		try {
			tunnel.proc?.kill();
		} catch {
			// Already gone.
		}
		tunnel.status = "stopped";
		tunnel.stoppedAt = new Date().toISOString();
	}
}

export function resetSshTunnelsForTests(): void {
	stopAllSshTunnels();
	tunnels.clear();
	setSshTunnelTransportForTests();
}
