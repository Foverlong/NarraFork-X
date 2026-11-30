/**
 * SSH host profiles: the connection manager behind the "SSH" settings page.
 *
 * The model is LiveAgent's (`crates/agent-gui/src-tauri/src/commands/config/settings/ssh`):
 * a profile names a transport target, an auth mode and an optional proxy, and the API layer
 * only ever returns *presence* of each secret. Two decisions are NarraFork's own:
 *
 *   - Profiles live in one encrypted file instead of a plaintext table, because a profile
 *     list plus its credentials is a map of the fleet (see `ssh-hosts-store.ts`).
 *   - Host keys are verified against NarraFork's own `known_hosts`, not the operator's
 *     `~/.ssh/known_hosts` (see `ssh-known-hosts.ts`), so trusting a host here cannot
 *     quietly widen trust for their own `ssh` sessions.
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
	type KnownHostEntry,
	knownHostsFilePath,
	parseKnownHosts,
	readKnownHostsFile,
	resetKnownHost,
	trustKnownHost,
} from "../lib/ssh-known-hosts";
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
		keyType: verdict.entry.keyType,
	};
}

/** Fetch the key the server offers right now, without trusting it. */
export async function scanSshKnownHost(
	id: string,
	options: { timeoutMs?: number; runner?: SshRunner } = {},
): Promise<SshKnownHostState> {
	const host = getStoredSshHost(id);
	const entries = await scanEntries(host, options);
	const preferred = pickPreferredKey(entries);
	const verdict = judgeKnownHost(
		readKnownHostsFile(),
		host.host,
		host.port,
		preferred ? { keyBase64: preferred.keyBase64 } : undefined,
	);
	return {
		host: host.host,
		port: host.port,
		status: verdict.status,
		fingerprint: verdict.status === "unknown" ? null : verdict.entry.fingerprint,
		keyType: verdict.status === "unknown" ? null : verdict.entry.keyType,
		observedFingerprint: preferred?.fingerprint ?? null,
		observedKeyType: preferred?.keyType ?? null,
	};
}

export async function trustSshKnownHost(
	id: string,
	options: { timeoutMs?: number; runner?: SshRunner } = {},
): Promise<SshKnownHostState> {
	const host = getStoredSshHost(id);
	const entries = await scanEntries(host, options);
	const preferred = pickPreferredKey(entries);
	if (!preferred) {
		throw new ValidationError(
			`No host key was offered by ${host.host}:${host.port}; nothing to trust`,
		);
	}
	trustKnownHost({
		host: host.host,
		port: host.port,
		keyType: preferred.keyType,
		keyBase64: preferred.keyBase64,
	});
	return getSshKnownHostState(id);
}

export function resetSshKnownHost(id: string): SshKnownHostState {
	const host = getStoredSshHost(id);
	resetKnownHost(host.host, host.port);
	return getSshKnownHostState(id);
}

/** Prefer ed25519, then ecdsa, then whatever is offered: the strongest key present. */
function pickPreferredKey(entries: readonly KnownHostEntry[]): KnownHostEntry | undefined {
	const order = ["ssh-ed25519", "ecdsa-sha2-nistp256", "rsa-sha2-512", "ssh-rsa"];
	for (const keyType of order) {
		const match = entries.find((entry) => entry.keyType === keyType);
		if (match) return match;
	}
	return entries[0];
}

async function scanEntries(
	host: StoredSshHost,
	options: { timeoutMs?: number; runner?: SshRunner },
): Promise<KnownHostEntry[]> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const result = await runSshCommand(
		["-p", String(host.port), "-T", String(Math.ceil(timeoutMs / 1000)), host.host],
		timeoutMs,
		options.runner,
		"ssh-keyscan",
	);
	if (result.missing) return [];
	if (result.timedOut) return [];
	return parseKnownHosts(result.stdout);
}

/* ---------------------------------------------------------------- probing */

export interface SshRunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	missing: boolean;
	elapsedMs: number;
}

export type SshRunner = (
	args: readonly string[],
	options: { timeoutMs: number },
	command?: string,
) => Promise<SshRunResult>;

/** Default runner: the platform `ssh` client through a bounded child process. */
const defaultSshRunner: SshRunner = async (args, options, command = "ssh") => {
	const startedAt = Date.now();
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn([command, ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, LC_ALL: "C", LANG: "C" },
		});
	} catch (error) {
		return {
			code: null,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
			timedOut: false,
			missing: (error as NodeJS.ErrnoException)?.code === "ENOENT",
			elapsedMs: Date.now() - startedAt,
		};
	}
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, options.timeoutMs);
	try {
		const [stdout, stderr] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
		]);
		const code = await proc.exited;
		return { code, stdout, stderr, timedOut, missing: false, elapsedMs: Date.now() - startedAt };
	} finally {
		clearTimeout(timer);
	}
};

export type TcpProbe = (host: string, port: number, timeoutMs: number) => Promise<boolean>;

/**
 * Is anything listening?
 *
 * A TCP handshake answers "is the port open" without an SSH client, and it is the half of a
 * probe that costs nothing: a closed port is reported in milliseconds instead of after a
 * connect timeout, and no credential is ever offered to a host that is not there.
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

let sshRunner: SshRunner = defaultSshRunner;
let tcpProbe: TcpProbe = defaultTcpProbe;

/** Tests replace the child process and the socket so no network or binary is needed. */
export function setSshHostTransportForTests(transport?: {
	runner?: SshRunner;
	tcpProbe?: TcpProbe;
}): void {
	sshRunner = transport?.runner ?? defaultSshRunner;
	tcpProbe = transport?.tcpProbe ?? defaultTcpProbe;
}

async function runSshCommand(
	args: readonly string[],
	timeoutMs: number,
	override: SshRunner | undefined,
	command?: string,
): Promise<SshRunResult> {
	const runner = override ?? sshRunner;
	return runner(args, { timeoutMs }, command);
}

/**
 * Arguments for `ssh`, shared by the probe, the terminal launcher, tunnels and remote
 * directory listing.
 *
 * `StrictHostKeyChecking=accept-new` would be the convenient choice and is exactly what this
 * feature must not do: a changed key on a known host is the case that matters, so the mode
 * is `yes` and an unknown host is refused with an actionable error until the operator
 * imports its fingerprint in the UI (`trustSshKnownHost`).
 *
 * `extraOptions` are options only (`-L …`, `-N`, …) and land before the destination, because
 * `ssh` stops parsing options at the target and a flag after it would be read as a remote
 * command.
 */
export function buildSshArgs(
	host: StoredSshHost,
	options: {
		timeoutMs?: number;
		batch?: boolean;
		strictHostKeyChecking?: "yes" | "no" | "accept-new";
		extraOptions?: readonly string[];
	} = {},
): string[] {
	const args = [
		"-p",
		String(host.port),
		"-o",
		`ConnectTimeout=${Math.max(1, Math.ceil((options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS) / 1000))}`,
		"-o",
		"ServerAliveInterval=15",
		"-o",
		`UserKnownHostsFile=${knownHostsFilePath()}`,
		"-o",
		`StrictHostKeyChecking=${options.strictHostKeyChecking ?? "yes"}`,
		"-o",
		"GlobalKnownHostsFile=/dev/null",
	];
	if (options.batch) {
		args.push("-o", "BatchMode=yes", "-o", "NumberOfPasswordPrompts=0");
	}
	if (host.authType === "privateKey") {
		// IdentitiesOnly keeps an agent or a default key from silently succeeding with a
		// different identity than the one the operator configured.
		args.push("-o", "IdentitiesOnly=yes", "-o", "PreferredAuthentications=publickey");
		if (host.privateKeyPath) args.push("-i", host.privateKeyPath);
	} else {
		args.push("-o", "PreferredAuthentications=password,keyboard-interactive");
	}
	if (options.extraOptions?.length) args.push(...options.extraOptions);
	const target = host.username ? `${host.username}@${host.host}` : host.host;
	args.push("--", target);
	return args;
}

/**
 * What a terminal runs for this host: the system `ssh` client, with the same host-key rules
 * as the probe. Authentication stays interactive on purpose — a password prompt belongs on
 * the terminal the operator is looking at, not in a stored secret replayed by the server.
 */
export function sshTerminalCommand(hostId: string): { cmd: string[]; name: string } {
	const host = getStoredSshHost(hostId);
	const user = host.username ? `${host.username}@` : "";
	return {
		cmd: ["ssh", ...buildSshArgs(host, { timeoutMs: 15_000 })],
		name: `SSH: ${user}${host.host}`,
	};
}

/**
 * Hosts that can run a non-interactive command (tunnels, remote listing).
 *
 * A stored password cannot be replayed here: OpenSSH reads passwords from a terminal, and
 * feeding it from a pipe would need `SSH_ASKPASS` plus a helper, which is exactly the kind of
 * credential plumbing this feature avoids. Saying so is more useful than a BatchMode failure
 * that reads like a wrong password.
 */
export function requireBatchSshHost(hostId: string): StoredSshHost {
	const host = getStoredSshHost(hostId);
	if (host.authType !== "privateKey" || !host.privateKeyPath) {
		throw new ValidationError(
			"Non-interactive SSH work (tunnels, remote listing) needs a private-key profile with a key file; password profiles can only be used interactively",
		);
	}
	return host;
}

/** Parse the version line out of `ssh -V` output (it goes to stderr on OpenSSH). */
export function parseSshVersion(output: string): string | null {
	const line = output
		.split("\n")
		.map((entry) => entry.trim())
		.find((entry) => entry.length > 0);
	if (!line) return null;
	// "OpenSSH_9.5p1, OpenSSL 3.1.4 4 Jun 2024" → keep everything before the first comma.
	return line.split(",")[0]?.trim() ?? null;
}

/**
 * Whether the transport this feature depends on exists on this machine.
 *
 * The UI asks once per settings visit: a missing `ssh` turns every action into a failure, and
 * "the client is not installed" is a completely different fix from "the host key is untrusted".
 */
export async function getSshCapabilities(): Promise<SshCapabilities> {
	const result = await runSshCommand(["-V"], 5_000, undefined);
	if (result.missing) return { available: false, version: null, path: null };
	const version = parseSshVersion(result.stderr) ?? parseSshVersion(result.stdout);
	return {
		available: result.code === 0 || version !== null,
		version,
		path: Bun.which("ssh") ?? null,
	};
}

/** Run one command over SSH with BatchMode and a hard timeout; returns trimmed stdout. */
export async function runSshRemoteCommand(
	host: StoredSshHost,
	command: string,
	options: { timeoutMs?: number; runner?: SshRunner } = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const result = await runSshCommand(
		[...buildSshArgs(host, { timeoutMs, batch: true }), command],
		timeoutMs,
		options.runner,
	);
	if (result.missing) {
		throw new ValidationError("The OpenSSH client (ssh) was not found on this machine");
	}
	if (result.timedOut) throw new ValidationError("The SSH command timed out");
	if (result.code !== 0) {
		throw new ValidationError(
			result.stderr.trim().slice(-300) || `The SSH command failed (exit ${result.code})`,
		);
	}
	return result.stdout;
}

/** Single-quote a path for a POSIX shell, so a directory name cannot inject a command. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Classify what `ssh` said, because its exit code alone does not distinguish the causes. */
function classify(
	result: SshRunResult,
	reachable: boolean,
): { outcome: SshProbeOutcome; message: string } {
	if (result.missing) {
		return {
			outcome: "ssh-missing",
			message: "The OpenSSH client (ssh) was not found on this machine",
		};
	}
	if (result.timedOut) {
		return { outcome: "timeout", message: "The SSH connection timed out" };
	}
	const stderr = result.stderr.toLowerCase();
	if (result.code === 0) return { outcome: "ok", message: "Connected and authenticated" };
	if (!reachable && /refused|unreachable|timed out|resolve|no route/.test(stderr)) {
		return { outcome: "unreachable", message: "The SSH server is not reachable" };
	}
	if (/host key verification failed|remote host identification has changed/.test(stderr)) {
		return {
			outcome: "host-key-untrusted",
			message: "The server's host key is not trusted yet; import its fingerprint first",
		};
	}
	if (/permission denied/.test(stderr)) {
		return { outcome: "auth-failed", message: "Authentication was rejected" };
	}
	if (/enter passphrase|incorrect passphrase|bad passphrase/.test(stderr)) {
		return {
			outcome: "passphrase-required",
			message: "The private key is encrypted; SSH needs its passphrase interactively",
		};
	}
	if (
		/refused|no route to host|unreachable|could not resolve|name or service not known/.test(stderr)
	) {
		return { outcome: "unreachable", message: "The SSH server is not reachable" };
	}
	return {
		outcome: "error",
		message: result.stderr.trim().slice(0, 300) || "The SSH probe failed",
	};
}

export async function probeSshHost(
	id: string,
	options: { timeoutMs?: number; runner?: SshRunner; tcp?: TcpProbe } = {},
): Promise<SshProbeResult> {
	const host = getStoredSshHost(id);
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const startedAt = Date.now();
	const reachable = await (options.tcp ?? tcpProbe)(host.host, host.port, timeoutMs);
	const target = host.username
		? `${host.username}@${host.host}:${host.port}`
		: `${host.host}:${host.port}`;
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
	// Password and keyboard-interactive auth need a terminal on the other end. Saying so is
	// more useful than a BatchMode failure that looks like a wrong password.
	if (host.authType !== "privateKey" || !host.privateKeyPath) {
		return {
			hostId: host.id,
			outcome: "interactive-required",
			message:
				"The port is reachable; this auth mode can only be verified in an interactive session",
			target,
			elapsedMs: Date.now() - startedAt,
			reachable: true,
		};
	}
	const result = await runSshCommand(
		[...buildSshArgs(host, { timeoutMs, batch: true }), "exit 0"],
		timeoutMs,
		options.runner,
	);
	const classified = classify(result, reachable);
	return {
		hostId: host.id,
		outcome: classified.outcome,
		message: classified.message,
		target,
		elapsedMs: Date.now() - startedAt,
		reachable,
		stderrTail: result.stderr.trim().slice(-400) || undefined,
	};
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
