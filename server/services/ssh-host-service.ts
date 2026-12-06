/**
 * SSH host profiles: the connection manager behind the "SSH" settings page.
 *
 * The model is LiveAgent's (`crates/agent-gui/src-tauri/src/commands/config/settings/ssh`):
 * a profile names a transport target, an auth mode and an optional proxy, and the API layer
 * only ever returns *presence* of each secret. Two decisions are NarraFork's own:
 *
 *   - Profiles live in one encrypted file instead of a plaintext table, because a profile
 *     list plus its credentials is a map of the fleet (see `ssh-hosts-store.ts`).
 *   - Host keys are verified against NarraFork's own trust file, not the operator's
 *     `~/.ssh/known_hosts` (see `ssh-known-hosts.ts`), so trusting a host here cannot
 *     quietly widen trust for their own `ssh` sessions.
 *   - The connection is in-process (`ssh-transport.ts`), so this works with no `ssh` binary
 *     installed and failures arrive as kinds rather than as stderr text to parse.
 *
 * Everything that leaves this module is either a `SshHostSummary` (no secrets) or a probe
 * result. The stored host — passwords and key bodies included — never crosses a route
 * boundary.
 */

import type {
	SshAuthType,
	SshCapabilities,
	SshHostSummary,
	SshHostsSnapshot,
	SshKnownHostState,
	SshProbeOutcome,
	SshProbeResult,
	SshProxyConfig,
} from "@shared/ssh-hosts";
import { normalizeSshProjectPathKey } from "@shared/ssh-hosts";
import { NotFoundError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { emptySshProxy, getSshHostStore, type StoredSshHost } from "../lib/ssh-hosts-store";
import {
	judgeKnownHost,
	readKnownHostsFile,
	resetKnownHost,
	trustKnownHostFingerprint,
} from "../lib/ssh-known-hosts";
import {
	classifySshError,
	type OpenSshSessionOptions,
	openSshSession,
	type SshAuthSpec,
	type SshFailure,
	type SshHostKeyVerdict,
	type SshSession,
	sshClientVersion,
} from "../lib/ssh-transport";
import type {
	CreateSshHostInput,
	SshProjectAssociationsInput,
	UpdateSshHostInput,
} from "../lib/validators/ssh-hosts";

const DEFAULT_PROBE_TIMEOUT_MS = 8000;

/** Strip every secret value, keeping only whether one is stored. */
export function toSshHostSummary(host: StoredSshHost): SshHostSummary {
	return {
		id: host.id,
		name: host.name,
		description: host.description,
		host: host.host,
		port: host.port,
		username: host.username,
		authType: host.authType,
		passwordConfigured: host.password.length > 0,
		privateKeyConfigured: host.privateKey.length > 0 || host.privateKeyPath.length > 0,
		privateKeyPath: host.privateKeyPath,
		privateKeyPassphraseConfigured: host.privateKeyPassphrase.length > 0,
		proxy: {
			type: host.proxy.type,
			url: host.proxy.url,
			port: host.proxy.port,
			username: host.proxy.username,
			passwordConfigured: host.proxy.password.length > 0 || host.proxy.passwordConfigured,
			useSystemProxy: host.proxy.useSystemProxy,
		},
		createdAt: host.createdAt,
		updatedAt: host.updatedAt,
	};
}

export function listSshHosts(): SshHostsSnapshot {
	const store = getSshHostStore();
	return {
		hosts: store.hosts().map(toSshHostSummary),
		projectHostAssociations: store.associations(),
	};
}

/** The stored host, secrets included. Only for this module and the terminal launcher. */
export function getStoredSshHost(id: string): StoredSshHost {
	const host = getSshHostStore().get(id);
	if (!host) throw new NotFoundError("SSH host", id);
	return host;
}

export function getSshHostSummary(id: string): SshHostSummary {
	return toSshHostSummary(getStoredSshHost(id));
}

function mergeProxy(
	existing: SshProxyConfig,
	patch: Partial<SshProxyConfig> | undefined,
): SshProxyConfig {
	if (!patch) return existing;
	const password = patch.password ? patch.password : existing.password;
	return {
		type: patch.type ?? existing.type,
		url: patch.url ?? existing.url,
		port: patch.port ?? existing.port,
		username: patch.username ?? existing.username,
		password,
		passwordConfigured: password.length > 0,
		useSystemProxy: patch.useSystemProxy ?? existing.useSystemProxy,
	};
}

export function createSshHost(input: CreateSshHostInput): SshHostSummary {
	const store = getSshHostStore();
	const hosts = store.hosts();
	if (hosts.length >= 200) {
		throw new ValidationError("Too many SSH hosts (limit: 200)");
	}
	const now = new Date().toISOString();
	const host: StoredSshHost = {
		id: generateId(),
		name: input.name,
		description: input.description ?? "",
		host: input.host,
		port: input.port,
		username: input.username,
		authType: input.authType,
		password: input.authType === "keyboardInteractive" ? "" : (input.password ?? ""),
		privateKey: input.authType === "keyboardInteractive" ? "" : (input.privateKey ?? ""),
		privateKeyPath: input.authType === "keyboardInteractive" ? "" : (input.privateKeyPath ?? ""),
		privateKeyPassphrase:
			input.authType === "keyboardInteractive" ? "" : (input.privateKeyPassphrase ?? ""),
		proxy: mergeProxy(emptySshProxy(), input.proxy),
		createdAt: now,
		updatedAt: now,
	};
	store.save(host);
	return toSshHostSummary(host);
}

export function updateSshHost(id: string, input: UpdateSshHostInput): SshHostSummary {
	const store = getSshHostStore();
	const existing = getStoredSshHost(id);
	const authType: SshAuthType = input.authType ?? existing.authType;
	const interactive = authType === "keyboardInteractive";

	const keepOrReplace = (current: string, next: string | undefined, clear: boolean): string => {
		if (clear) return "";
		if (next === undefined || next === "") return current;
		return next;
	};

	const host: StoredSshHost = {
		...existing,
		name: input.name ?? existing.name,
		description: input.description ?? existing.description,
		host: input.host ?? existing.host,
		port: input.port ?? existing.port,
		username: input.username ?? existing.username,
		authType,
		password: interactive
			? ""
			: keepOrReplace(existing.password, input.password, !!input.clearPassword),
		privateKey: interactive
			? ""
			: keepOrReplace(existing.privateKey, input.privateKey, !!input.clearPrivateKey),
		privateKeyPath: interactive ? "" : (input.privateKeyPath ?? existing.privateKeyPath),
		privateKeyPassphrase: interactive
			? ""
			: keepOrReplace(
					existing.privateKeyPassphrase,
					input.privateKeyPassphrase,
					!!input.clearPrivateKeyPassphrase,
				),
		proxy: mergeProxy(existing.proxy, input.proxy),
		updatedAt: new Date().toISOString(),
	};
	store.save(host);
	return toSshHostSummary(host);
}

export function deleteSshHost(id: string): void {
	const removed = getSshHostStore().remove(id);
	if (!removed) throw new NotFoundError("SSH host", id);
}

export function setProjectHostAssociations(input: SshProjectAssociationsInput): {
	associations: Record<string, string[]>;
} {
	const store = getSshHostStore();
	const known = new Set(store.hosts().map((host) => host.id));
	const associations: Record<string, string[]> = {};
	for (const [key, ids] of Object.entries(input.associations)) {
		const normalized = normalizeSshProjectPathKey(key);
		if (!normalized) continue;
		const kept = ids.filter((id) => known.has(id));
		if (kept.length > 0) associations[normalized] = kept;
	}
	store.setAssociations(associations);
	return { associations };
}

/* ---------------------------------------------------------------- host keys */

export function getSshKnownHostState(id: string): SshKnownHostState {
	const host = getStoredSshHost(id);
	const entries = readKnownHostsFile();
	const verdict = judgeKnownHost(entries, host.host, host.port);
	if (verdict.status === "unknown") {
		return {
			host: host.host,
			port: host.port,
			status: "unknown",
			fingerprint: null,
			keyType: null,
		};
	}
	return {
		host: host.host,
		port: host.port,
		status: verdict.status,
		fingerprint: verdict.entry.fingerprint,
		keyType: verdict.entry.keyType || null,
	};
}

/**
 * Observe the host key a server presents right now, and close again.
 *
 * A handshake reaches the host key before any credential is offered, so this works for a
 * profile whose password or key is wrong or missing — which is exactly when an operator needs
 * to see the fingerprint. The negotiation reports a hash, never the key blob, so what comes
 * back is a fingerprint and nothing else.
 */
async function observeHostKeyFingerprint(host: StoredSshHost, timeoutMs: number): Promise<string> {
	let observed = "";
	// Credentials are stripped on purpose: the handshake reaches the host key before any
	// authentication, so a wrong password — or a key that needs a passphrase — must not stop an
	// operator from seeing which key the server presents.
	const credentialFree: StoredSshHost = {
		...host,
		authType: "keyboardInteractive",
		password: "",
		privateKey: "",
		privateKeyPath: "",
		privateKeyPassphrase: "",
	};
	try {
		const session = await sessionFactory(credentialFree, {
			timeoutMs,
			allowInteractiveAuth: true,
			onHostKey: (fingerprint) => {
				observed = fingerprint;
			},
			verifyHostKey: () => ({ ok: true }),
		});
		session.close();
	} catch (error) {
		// Authentication fails after the handshake; the fingerprint is already captured.
		if (!observed) throw classifySshError(error, authSpec(host));
	}
	if (!observed) {
		throw new ValidationError(
			`No host key was offered by ${host.host}:${host.port}; nothing to compare`,
		);
	}
	return observed;
}

/** Fetch the host key the server offers right now, without trusting it. */
export async function scanSshKnownHost(
	id: string,
	options: { timeoutMs?: number } = {},
): Promise<SshKnownHostState> {
	const host = getStoredSshHost(id);
	const observed = await observeHostKeyFingerprint(
		host,
		options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
	);
	const verdict = judgeKnownHost(readKnownHostsFile(), host.host, host.port, {
		fingerprint: observed,
	});
	return {
		host: host.host,
		port: host.port,
		status: verdict.status,
		fingerprint: verdict.status === "unknown" ? null : verdict.entry.fingerprint,
		keyType: verdict.status === "unknown" ? null : verdict.entry.keyType || null,
		observedFingerprint: observed,
		observedKeyType: null,
	};
}

export async function trustSshKnownHost(
	id: string,
	options: { expectedFingerprint: string; timeoutMs?: number },
): Promise<SshKnownHostState> {
	if (!options || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(options.expectedFingerprint)) {
		throw new ValidationError("Confirm the scanned host key fingerprint before trusting it");
	}
	const host = getStoredSshHost(id);
	const observed = await observeHostKeyFingerprint(
		host,
		options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
	);
	const current = getStoredSshHost(id);
	if (
		current.host !== host.host ||
		current.port !== host.port ||
		observed !== options.expectedFingerprint
	) {
		throw new ValidationError(
			"SSH host key or target changed after scanning; scan and confirm it again",
			"SSH_HOST_KEY_CHANGED",
		);
	}
	trustKnownHostFingerprint({ host: host.host, port: host.port, fingerprint: observed });
	return getSshKnownHostState(id);
}

export function resetSshKnownHost(id: string): SshKnownHostState {
	const host = getStoredSshHost(id);
	resetKnownHost(host.host, host.port);
	return getSshKnownHostState(id);
}

/* ---------------------------------------------------------------- transport */

/** A stored profile, in the shape the transport needs. */
export function authSpec(host: StoredSshHost): SshAuthSpec {
	return {
		host: host.host,
		port: host.port,
		username: host.username,
		authType: host.authType,
		password: host.password || undefined,
		privateKey: host.privateKey || undefined,
		privateKeyPath: host.privateKeyPath || undefined,
		privateKeyPassphrase: host.privateKeyPassphrase || undefined,
	};
}

export type SshSessionFactory = (
	host: StoredSshHost,
	options?: OpenSshSessionOptions,
) => Promise<SshSession>;

const defaultSessionFactory: SshSessionFactory = (host, options) =>
	openSshSession(authSpec(host), options);

export type TcpProbe = (host: string, port: number, timeoutMs: number) => Promise<boolean>;

/**
 * Is anything listening?
 *
 * A TCP handshake answers "is the port open" without a client, and it is the half of a probe
 * that costs nothing: a closed port is reported in milliseconds instead of after a connect
 * timeout, and no credential is ever offered to a host that is not there.
 */
const defaultTcpProbe: TcpProbe = (host, port, timeoutMs) =>
	new Promise<boolean>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (reachable: boolean, socket?: { end(): void }) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			socket?.end();
			resolve(reachable);
		};
		timer = setTimeout(() => finish(false), timeoutMs);
		Bun.connect({
			hostname: host,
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

let sessionFactory: SshSessionFactory = defaultSessionFactory;
let tcpProbe: TcpProbe = defaultTcpProbe;

/** Tests replace the connection and the socket so no network and no server are needed. */
export function setSshHostTransportForTests(transport?: {
	connect?: SshSessionFactory;
	tcpProbe?: TcpProbe;
}): void {
	sessionFactory = transport?.connect ?? defaultSessionFactory;
	tcpProbe = transport?.tcpProbe ?? defaultTcpProbe;
}

/** The trust decision for one host, read from the trust file at connect time. */
export function hostKeyPolicy(host: StoredSshHost): (fingerprint: string) => SshHostKeyVerdict {
	const entries = readKnownHostsFile();
	return (fingerprint) => {
		const verdict = judgeKnownHost(entries, host.host, host.port, { fingerprint });
		if (verdict.status === "known") return { ok: true };
		if (verdict.status === "changed") {
			return {
				ok: false,
				kind: "host-key-changed",
				storedFingerprint: verdict.entry.fingerprint,
			};
		}
		return { ok: false, kind: "host-key-unknown" };
	};
}

/**
 * One authenticated session for a stored profile.
 *
 * Everything that talks to a remote host goes through here, so host-key verification has one
 * implementation and no caller can connect without it.
 */
export async function connectSshHost(
	hostId: string,
	options: {
		timeoutMs?: number;
		allowInteractiveAuth?: boolean;
		onKeyboardPrompt?: OpenSshSessionOptions["onKeyboardPrompt"];
		signal?: AbortSignal;
	} = {},
): Promise<SshSession> {
	const host = getStoredSshHost(hostId);
	return sessionFactory(host, {
		timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
		verifyHostKey: hostKeyPolicy(host),
		allowInteractiveAuth: options.allowInteractiveAuth,
		onKeyboardPrompt: options.onKeyboardPrompt,
		signal: options.signal,
	});
}

/** What the in-process client is, so the UI can name it instead of probing for a binary. */
export async function getSshCapabilities(): Promise<SshCapabilities> {
	try {
		await import("ssh2");
		return { available: true, version: sshClientVersion() };
	} catch {
		return { available: false, version: null };
	}
}

/** Map a transport failure onto the outcome vocabulary the UI already speaks. */
function outcomeFor(failure: SshFailure): SshProbeOutcome {
	switch (failure.kind) {
		case "auth-failed":
			return "auth-failed";
		case "passphrase-required":
			return "passphrase-required";
		case "host-key-unknown":
		case "host-key-changed":
			return "host-key-untrusted";
		case "interactive-required":
			return "interactive-required";
		case "timeout":
			return "timeout";
		case "unreachable":
			return "unreachable";
		default:
			return "error";
	}
}

const OUTCOME_MESSAGES: Record<SshProbeOutcome, string> = {
	ok: "Connected and authenticated",
	unreachable: "The SSH server is not reachable",
	"auth-failed": "Authentication was rejected",
	"passphrase-required": "The private key is encrypted and no passphrase is stored",
	"host-key-untrusted": "The server's host key is not trusted yet; import its fingerprint first",
	"interactive-required":
		"This profile needs keyboard-interactive authentication, which only a terminal can answer",
	timeout: "The SSH connection timed out",
	"ssh-missing": "The in-process SSH client is unavailable on this server",
	error: "The SSH probe failed",
};

export async function probeSshHost(
	id: string,
	options: { timeoutMs?: number; tcp?: TcpProbe } = {},
): Promise<SshProbeResult> {
	const host = getStoredSshHost(id);
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const startedAt = Date.now();
	const target = host.username
		? `${host.username}@${host.host}:${host.port}`
		: `${host.host}:${host.port}`;

	const reachable = await (options.tcp ?? tcpProbe)(host.host, host.port, timeoutMs);
	if (!reachable) {
		return {
			hostId: host.id,
			outcome: "unreachable",
			message: `Nothing is listening on ${host.host}:${host.port}`,
			target,
			elapsedMs: Date.now() - startedAt,
			reachable: false,
		};
	}

	// No stored credential exists for this mode, and there is no terminal here to prompt in.
	if (host.authType === "keyboardInteractive") {
		return {
			hostId: host.id,
			outcome: "interactive-required",
			message: OUTCOME_MESSAGES["interactive-required"],
			target,
			elapsedMs: Date.now() - startedAt,
			reachable: true,
		};
	}

	try {
		const session = await sessionFactory(host, {
			timeoutMs,
			verifyHostKey: hostKeyPolicy(host),
		});
		try {
			// Authenticating is not the same as being able to run something: a server may accept
			// the session and still refuse the channel.
			await session.exec("exit 0", { timeoutMs });
		} finally {
			session.close();
		}
		return {
			hostId: host.id,
			outcome: "ok",
			message: OUTCOME_MESSAGES.ok,
			target,
			elapsedMs: Date.now() - startedAt,
			reachable: true,
		};
	} catch (error) {
		const failure = classifySshError(error, authSpec(host));
		const outcome = outcomeFor(failure);
		return {
			hostId: host.id,
			outcome,
			message: OUTCOME_MESSAGES[outcome],
			target,
			elapsedMs: Date.now() - startedAt,
			reachable: true,
			stderrTail: failure.message.slice(-400),
		};
	}
}

/** Logged once per probe so a failing connection leaves a trace without leaking secrets. */
export function logSshProbe(result: SshProbeResult): void {
	logger.debug("SSH probe finished", {
		hostId: result.hostId,
		outcome: result.outcome,
		target: result.target,
		elapsedMs: result.elapsedMs,
	});
}
