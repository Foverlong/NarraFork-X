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
const MAX_OUTBOUND_BYTES = 256 * 1024;

interface LocalSocket {
	write(data: Uint8Array): number;
	pause(): void;
	resume(): void;
	end(): void;
}

interface ForwardedChannel {
	write(data: Uint8Array): void;
	drain(): void;
	close(): void;
}

interface TunnelSocketHandlers {
	open(socket: LocalSocket): void;
	data(socket: LocalSocket, data: Uint8Array): void;
	drain(socket: LocalSocket): void;
	close(socket: LocalSocket): void;
	error(socket: LocalSocket): void;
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
	resolveReady(): void;
	controller: AbortController;
	sockets: Map<LocalSocket, ForwardedChannel>;
}

const tunnels = new Map<string, ActiveTunnel>();
let shutdownHookRegistered = false;

/**
 * Open one authenticated session for a tunnel.
 *
 * Exposed for tests: they substitute a session whose `forwardOut` returns an in-memory stream,
 * so the forwarding logic runs without a server.
 */
export type SshTunnelConnector = (hostId: string, signal: AbortSignal) => Promise<SshSession>;

type Listen = (options: {
	hostname: string;
	port: number;
	socket: TunnelSocketHandlers;
}) => TunnelListener;
const defaultConnector: SshTunnelConnector = (hostId, signal) =>
	connectSshHost(hostId, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
const defaultListen: Listen = (options) => Bun.listen(options);
let connectTunnel = defaultConnector;
let listen = defaultListen;

export function setSshTunnelTransportForTests(transport?: {
	connect?: SshTunnelConnector;
	listen?: Listen;
}): void {
	connectTunnel = transport?.connect ?? defaultConnector;
	listen = transport?.listen ?? defaultListen;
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
	registerPostShutdownHook("ssh-tunnels", stopAllSshTunnels);
}

/** Publish the terminal state before abort/close can re-enter connection callbacks. */
function closeTunnel(tunnel: ActiveTunnel, failure?: Error): void {
	if (tunnel.status === "stopped" || tunnel.status === "failed") return;
	tunnel.status = failure ? "failed" : "stopped";
	tunnel.stoppedAt = new Date().toISOString();
	tunnel.error = failure?.message ?? null;
	if (failure) recordDetail(tunnel, failure.message);
	tunnel.resolveReady();
	tunnel.controller.abort();
	for (const channel of tunnel.sockets.values()) channel.close();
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
}

/** Turn one accepted local socket into a channel, forwarding both directions. */
async function forwardSocket(tunnel: ActiveTunnel, socket: LocalSocket): Promise<void> {
	if (tunnel.controller.signal.aborted || tunnel.sockets.size >= SSH_TUNNEL_LIMITS.channels) {
		socket.end();
		return;
	}
	let channel: Awaited<ReturnType<SshSession["forwardOut"]>> | undefined;
	let released = false;
	let remoteClosed = false;
	const preOpen: Buffer[] = [];
	let preOpenBytes = 0;
	const outgoing: Buffer[] = [];
	let queuedBytes = 0;
	const release = (endSocket: boolean) => {
		if (released) return;
		released = true;
		tunnel.sockets.delete(socket);
		preOpen.length = outgoing.length = 0;
		try {
			if (!remoteClosed) channel?.close();
		} catch {
			// The underlying SSH connection may already have gone away.
		}
		if (endSocket) socket.end();
	};
	const fail = (error: unknown) => {
		if (released) return;
		recordDetail(tunnel, classifySshError(error).message);
		release(true);
	};
	const writeRemote = (chunk: Buffer) => {
		if (!channel || remoteClosed || released) return;
		try {
			// Node streams buffer the entire write and return false until drain.
			if (!channel.write(chunk)) socket.pause();
		} catch (error) {
			fail(error);
		}
	};
	const writeLocal = (chunk: Buffer): number => {
		try {
			const written = socket.write(chunk);
			if (written < 0) release(true);
			return written;
		} catch (error) {
			fail(error);
			return -1;
		}
	};
	const receive = (chunk: Buffer) => {
		if (released || remoteClosed || !chunk.length) return;
		// Bun's socket is unbuffered. Only the unwritten suffix belongs to us.
		const written = queuedBytes ? 0 : writeLocal(chunk);
		if (released || written === chunk.length) return;
		if (queuedBytes + chunk.length - written > MAX_OUTBOUND_BYTES) {
			fail(new Error("Pending tunnel output exceeded 256 KiB while the local socket was blocked"));
			return;
		}
		outgoing.push(Buffer.from(chunk.subarray(written)));
		queuedBytes += chunk.length - written;
		channel?.pause();
	};
	tunnel.sockets.set(socket, {
		write(data) {
			if (channel) return writeRemote(Buffer.from(data));
			if (preOpenBytes + data.byteLength > MAX_PENDING_BYTES) {
				fail(new Error("Pending tunnel data exceeded 64 KiB before forwarding opened"));
				return;
			}
			preOpenBytes += data.byteLength;
			preOpen.push(Buffer.from(data));
		},
		drain() {
			if (!queuedBytes) return;
			while (outgoing.length) {
				const chunk = outgoing[0];
				const written = writeLocal(chunk);
				if (released) return;
				queuedBytes -= written;
				if (written < chunk.length) {
					outgoing[0] = chunk.subarray(written);
					return;
				}
				outgoing.shift();
			}
			if (remoteClosed) release(true);
			else channel?.resume();
		},
		close: () => release(false),
	});

	await tunnel.ready;
	const session = tunnel.session;
	if (released || !session || tunnel.status !== "running") {
		release(true);
		return;
	}
	try {
		channel = await session.forwardOut(tunnel.remoteHost, tunnel.remotePort);
		channel.on("error", fail);
		if (released || tunnel.session !== session) {
			channel.close();
			return;
		}
		channel.on("close", () => {
			remoteClosed = true;
			// A clean remote EOF must not discard a suffix still waiting for local drain.
			if (!queuedBytes) release(true);
		});
		channel.on("drain", () => {
			if (!released && !remoteClosed) socket.resume();
		});
		channel.on("data", receive);
		if (preOpenBytes) writeRemote(Buffer.concat(preOpen, preOpenBytes));
		preOpen.length = 0;
	} catch (error) {
		fail(error);
	}
}

/** Bind the loopback port first, so a busy port fails before any SSH work happens. */
function bindListener(tunnel: ActiveTunnel, requestedPort: number): TunnelListener {
	try {
		return listen({
			hostname: LISTEN_HOST,
			port: requestedPort,
			socket: {
				open(socket) {
					void forwardSocket(tunnel, socket);
				},
				data(socket, data) {
					tunnel.sockets.get(socket)?.write(data);
				},
				drain(socket) {
					tunnel.sockets.get(socket)?.drain();
				},
				close(socket) {
					tunnel.sockets.get(socket)?.close();
				},
				error(socket) {
					tunnel.sockets.get(socket)?.close();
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

	const { promise: ready, resolve: resolveReady } = Promise.withResolvers<void>();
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
		resolveReady,
		controller: new AbortController(),
		sockets: new Map(),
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
		const session = await connectTunnel(hostId, tunnel.controller.signal);
		if (tunnel.status !== "starting" || tunnels.get(tunnel.id) !== tunnel) {
			session.close();
			return toSummary(tunnel);
		}
		tunnel.session = session;
		void session.closed.then((failure) => {
			if (tunnel.session === session) closeTunnel(tunnel, failure);
		});
	} catch (error) {
		closeTunnel(tunnel, classifySshError(error));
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
	logger.info("SSH tunnel stopped", { tunnelId, listenPort: tunnel.listenPort });
	return toSummary(tunnel);
}

/** Stop every tunnel (shutdown hook, tests). */
export function stopAllSshTunnels(): void {
	for (const tunnel of tunnels.values()) closeTunnel(tunnel);
}

export function resetSshTunnelsForTests(): void {
	stopAllSshTunnels();
	tunnels.clear();
	setSshTunnelTransportForTests();
}
