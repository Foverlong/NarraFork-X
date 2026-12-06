import {
	type CreateSshTunnelInput,
	SSH_TUNNEL_LIMITS,
	type SshTunnelSummary,
} from "@shared/ssh-tunnels";
import { NotFoundError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { registerPostShutdownHook } from "../lib/post-shutdown-hooks";
import { classifySshError, type SshSession } from "../lib/ssh-transport";
import { connectSshHost, getStoredSshHost } from "./ssh-host-service";

/**
 * Local port forwarding, in-process.
 *
 * One SSH connection per tunnel; every accepted local socket becomes a channel on it. Compared
 * with spawning `ssh -N -L`, the lifetimes line up by construction: the listener and the
 * connection are owned by the same object, so a dropped connection cannot leave a listener
 * accepting into nothing, and stopping closes both halves once.
 *
 * Decisions that matter:
 * - The listener binds loopback only. Exposing a tunnel on the LAN would hand every peer a
 *   route into whatever the SSH server can reach, which is a different (much larger) feature.
 * - The port is bound before connecting, so "port already in use" is reported in milliseconds
 *   instead of after a handshake. Sockets that arrive while the connection is still being
 *   authenticated wait on that promise rather than being dropped.
 * - Channels per tunnel are capped; an unbounded fan-out is how one local port exhausts the
 *   server's channel budget.
 * - The connection is closed on server shutdown: a tunnel outliving its NarraFork would be an
 *   unattended listener with nobody left to close it.
 */

const LISTEN_HOST = "127.0.0.1";
const CONNECT_TIMEOUT_MS = 12_000;
const MAX_PENDING_BYTES = 64 * 1024;

interface LocalSocket {
	write(data: string | Uint8Array): number;
	end(): void;
}

interface ForwardedChannel {
	write(data: Uint8Array): void;
	close(): void;
}

interface TunnelListener {
	stop(closeActiveConnections?: boolean): void;
	readonly port: number;
}

interface ActiveTunnel extends SshTunnelSummary {
	session: SshSession | null;
	listener: TunnelListener | null;
	/** Resolves once the connection attempt settled, so early sockets can wait instead of crash. */
	ready: Promise<void>;
	channels: number;
}

const tunnels = new Map<string, ActiveTunnel>();
/** Per-socket channel and its pre-open buffer. */
const socketChannels = new WeakMap<object, ForwardedChannel>();
const socketPending = new WeakMap<object, { chunks: Uint8Array[]; bytes: number }>();
let shutdownHookRegistered = false;

/**
 * Open one authenticated session for a tunnel.
 *
 * Exposed for tests: they substitute a session whose `forwardOut` returns an in-memory stream,
 * so the forwarding logic runs without a server.
 */
export type SshTunnelConnector = (hostId: string) => Promise<SshSession>;

const defaultConnector: SshTunnelConnector = (hostId) =>
	connectSshHost(hostId, { timeoutMs: CONNECT_TIMEOUT_MS });

let connectTunnel: SshTunnelConnector = defaultConnector;

export function setSshTunnelTransportForTests(transport?: { connect?: SshTunnelConnector }): void {
	connectTunnel = transport?.connect ?? defaultConnector;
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
		createdAt: tunnel.createdAt,
		readyAt: tunnel.readyAt,
		stoppedAt: tunnel.stoppedAt,
		error: tunnel.error,
		detail: tunnel.detail,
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

function recordDetail(tunnel: ActiveTunnel, chunk: string): void {
	if (!chunk) return;
	const next = `${tunnel.detail ?? ""}${chunk}`;
	tunnel.detail =
		next.length > SSH_TUNNEL_LIMITS.detailBytes
			? next.slice(next.length - SSH_TUNNEL_LIMITS.detailBytes)
			: next;
}

function ensureShutdownHook(): void {
	if (shutdownHookRegistered) return;
	shutdownHookRegistered = true;
	registerPostShutdownHook("ssh-tunnels", () => {
		for (const tunnel of tunnels.values()) {
			if (tunnel.status === "stopped" || tunnel.status === "failed") continue;
			closeTunnel(tunnel);
			tunnel.status = "stopped";
			tunnel.stoppedAt = new Date().toISOString();
		}
	});
}

/** Close both halves of a tunnel; safe to call twice. */
function closeTunnel(tunnel: ActiveTunnel): void {
	try {
		tunnel.listener?.stop(true);
	} catch (error) {
		logger.warn("Failed to close the SSH tunnel listener", {
			tunnelId: tunnel.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	tunnel.listener = null;
	try {
		tunnel.session?.close();
	} catch {
		// Already gone.
	}
	tunnel.session = null;
	tunnel.channels = 0;
}

/** Turn one accepted local socket into a channel, forwarding both directions. */
async function forwardSocket(
	tunnel: ActiveTunnel,
	socket: LocalSocket,
	key: object,
): Promise<void> {
	if (tunnel.channels >= SSH_TUNNEL_LIMITS.channels) {
		socket.end();
		return;
	}
	tunnel.channels++;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		tunnel.channels = Math.max(0, tunnel.channels - 1);
	};

	await tunnel.ready;
	const session = tunnel.session;
	if (!session || tunnel.status !== "running") {
		release();
		socket.end();
		return;
	}

	try {
		const channel = await session.forwardOut(tunnel.remoteHost, tunnel.remotePort);
		const queued = socketPending.get(key);
		socketPending.delete(key);
		if (queued) {
			for (const chunk of queued.chunks) {
				channel.write(chunk);
			}
		}
		channel.on("data", (chunk: Buffer) => socket.write(chunk));
		channel.on("close", () => {
			release();
			socket.end();
		});
		channel.on("error", (error: Error) => {
			recordDetail(tunnel, error.message);
			release();
			socket.end();
		});
		socketChannels.set(key, {
			write: (data: Uint8Array) => channel.write(Buffer.from(data)),
			close: () => channel.close(),
		});
	} catch (error) {
		socketPending.delete(key);
		recordDetail(tunnel, classifySshError(error).message);
		release();
		socket.end();
	}
}

/** Bind the loopback port first, so a busy port fails before any SSH work happens. */
function bindListener(tunnel: ActiveTunnel, requestedPort: number): TunnelListener {
	try {
		return Bun.listen({
			hostname: LISTEN_HOST,
			port: requestedPort,
			socket: {
				open(socket) {
					void forwardSocket(tunnel, socket, socket);
				},
				data(socket, data) {
					const channel = socketChannels.get(socket);
					if (channel) {
						channel.write(new Uint8Array(data));
						return;
					}
					// Not forwarded yet: keep the bytes until the channel exists, bounded.
					const queued = socketPending.get(socket) ?? { chunks: [], bytes: 0 };
					if (queued.bytes + data.byteLength > MAX_PENDING_BYTES) {
						socketPending.delete(socket);
						recordDetail(tunnel, "Pending tunnel data exceeded 64 KiB before forwarding opened");
						socket.end();
						return;
					}
					queued.bytes += data.byteLength;
					queued.chunks.push(new Uint8Array(data));
					socketPending.set(socket, queued);
				},
				close(socket) {
					socketChannels.get(socket)?.close();
					socketChannels.delete(socket);
					socketPending.delete(socket);
				},
				error(socket) {
					socketChannels.get(socket)?.close();
					socketChannels.delete(socket);
					socketPending.delete(socket);
				},
			},
		});
	} catch (error) {
		throw new ValidationError(
			`Cannot listen on ${LISTEN_HOST}:${requestedPort}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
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
	const host = getStoredSshHost(hostId);
	if (input.remoteHost.trim() === "") throw new ValidationError("remoteHost is required");
	if (activeSshTunnelCount() >= SSH_TUNNEL_LIMITS.active) {
		throw new ValidationError(
			`At most ${SSH_TUNNEL_LIMITS.active} SSH tunnels can run at once; stop one first`,
		);
	}

	let resolveReady: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		resolveReady = resolve;
	});
	const tunnel: ActiveTunnel = {
		id: generateId(),
		hostId,
		hostName: host.name,
		status: "starting",
		listenHost: LISTEN_HOST,
		listenPort: input.listenPort ?? 0,
		remoteHost: input.remoteHost.trim(),
		remotePort: input.remotePort,
		createdAt: new Date().toISOString(),
		readyAt: null,
		stoppedAt: null,
		error: null,
		detail: null,
		session: null,
		listener: null,
		ready,
		channels: 0,
	};
	tunnels.set(tunnel.id, tunnel);
	pruneFinished();

	try {
		const listener = bindListener(tunnel, input.listenPort ?? 0);
		tunnel.listener = listener;
		tunnel.listenPort = listener.port;
	} catch (error) {
		tunnels.delete(tunnel.id);
		resolveReady();
		throw error;
	}

	try {
		tunnel.session = await connectTunnel(hostId);
	} catch (error) {
		const failure = classifySshError(error);
		tunnel.status = "failed";
		tunnel.error = failure.message;
		tunnel.stoppedAt = new Date().toISOString();
		tunnel.detail = failure.message.slice(-SSH_TUNNEL_LIMITS.detailBytes);
		closeTunnel(tunnel);
		resolveReady();
		return toSummary(tunnel);
	}

	tunnel.status = "running";
	tunnel.readyAt = new Date().toISOString();
	resolveReady();
	logger.info("SSH tunnel ready", {
		tunnelId: tunnel.id,
		hostId,
		listenPort: tunnel.listenPort,
		remote: `${tunnel.remoteHost}:${tunnel.remotePort}`,
	});
	return toSummary(tunnel);
}

export function stopSshTunnel(tunnelId: string): SshTunnelSummary {
	const tunnel = tunnels.get(tunnelId);
	if (!tunnel) throw new NotFoundError("SSH tunnel", tunnelId);
	if (tunnel.status === "stopped" || tunnel.status === "failed") return toSummary(tunnel);
	closeTunnel(tunnel);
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
		closeTunnel(tunnel);
		tunnel.status = "stopped";
		tunnel.stoppedAt = new Date().toISOString();
	}
}

export function resetSshTunnelsForTests(): void {
	stopAllSshTunnels();
	tunnels.clear();
	setSshTunnelTransportForTests();
}
