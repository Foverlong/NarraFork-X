/**
 * SSH connection profiles, as the browser and the server both need to see them.
 *
 * The shape follows the model LiveAgent settled on (Stack-Cairn/LiveAgent,
 * `commands/config/settings/ssh`): a host carries a transport identity (`host`, `port`,
 * `username`), an auth mode (`password` / `privateKey` / `keyboardInteractive`), optional
 * proxy, and an explicit *presence* flag per secret instead of the secret itself. The
 * presence flags are the whole point of `SshHostSummary`: a settings page must be able to
 * say "a password is stored" without ever receiving it back, so a stolen browser session
 * cannot harvest the credentials of every machine the operator connected.
 *
 * Project associations use a normalized path key because the same directory can be spelled
 * `D:\work\repo`, `d:/work/repo/` or `/home/me/repo` depending on who is asking. Keys are
 * normalized on both sides, so a frontend does not have to know the rule.
 */

export const SSH_AUTH_TYPES = ["password", "privateKey", "keyboardInteractive"] as const;
export type SshAuthType = (typeof SSH_AUTH_TYPES)[number];

export const SSH_PROXY_TYPES = ["socks5", "http"] as const;
export type SshProxyType = (typeof SSH_PROXY_TYPES)[number];

export const SSH_HOST_LIMITS = {
	hosts: 200,
	name: 120,
	description: 500,
	host: 255,
	username: 128,
	password: 512,
	privateKey: 64 * 1024,
	privateKeyPath: 4096,
	privateKeyPassphrase: 512,
	proxyUrl: 255,
} as const;

export const DEFAULT_SSH_PORT = 22;

export interface SshProxyConfig {
	type: SshProxyType;
	url: string;
	/** 0 means "no port given", matching the profile model. */
	port: number;
	username: string;
	password: string;
	passwordConfigured: boolean;
	useSystemProxy: boolean;
}

/** What a browser or an agent may see of a stored host: never a secret value. */
export interface SshHostSummary {
	id: string;
	name: string;
	description: string;
	host: string;
	port: number;
	username: string;
	authType: SshAuthType;
	passwordConfigured: boolean;
	privateKeyConfigured: boolean;
	/** The key *file* is a path, so it is returned; the key *body* is not. */
	privateKeyPath: string;
	privateKeyPassphraseConfigured: boolean;
	proxy: Omit<SshProxyConfig, "password"> & { passwordConfigured: boolean };
	createdAt: string;
	updatedAt: string;
}

/**
 * What this machine can actually do, which is not the same as what the profiles say.
 *
 * NarraFork drives the system OpenSSH client instead of speaking the protocol in-process, so
 * "is there an `ssh` binary" is a real runtime question — an empty Windows Server image or a
 * slim container has the profiles and none of the transport.
 */
export interface SshCapabilities {
	available: boolean;
	/** First line of `ssh -V`, for example `OpenSSH_9.5p1, OpenSSL 3.1.4`. */
	version: string | null;
	/** Absolute path of the client NarraFork will run, when it can be resolved. */
	path: string | null;
}

export interface SshHostsSnapshot {
	hosts: SshHostSummary[];
	/** Normalized project directory → the hosts that serve it, in display order. */
	projectHostAssociations: Record<string, string[]>;
}

export type SshKnownHostStatus = "unknown" | "known" | "changed";

export interface SshKnownHostState {
	host: string;
	port: number;
	status: SshKnownHostStatus;
	/** Present when a key is stored: what the operator last trusted. */
	fingerprint: string | null;
	keyType: string | null;
	/** The fingerprint now offered by the server, when a scan was requested. */
	observedFingerprint?: string | null;
	observedKeyType?: string | null;
}

export type SshProbeOutcome =
	| "ok"
	| "unreachable"
	| "auth-failed"
	| "passphrase-required"
	| "host-key-untrusted"
	| "interactive-required"
	| "timeout"
	| "ssh-missing"
	| "error";

export interface SshProbeResult {
	hostId: string;
	outcome: SshProbeOutcome;
	/** What the operator should do next, already phrased for a UI hint. */
	message: string;
	target: string;
	elapsedMs: number;
	reachable: boolean;
	stderrTail?: string;
}

/**
 * Normalize a directory into an association key.
 *
 * Separators unify to `/`, duplicate and trailing separators go away, and a drive-letter
 * path is lower-cased — Windows is case-insensitive, and two spellings of the same
 * directory must not produce two association entries. POSIX paths keep their case, because
 * `/home/me/Repo` and `/home/me/repo` really are different directories there.
 */
export function normalizeSshProjectPathKey(raw: string): string {
	let key = raw.trim().replace(/\\/g, "/");
	key = key.replace(/\/{2,}/g, "/");
	if (key.length > 1) key = key.replace(/\/+$/, "");
	// Keep the root of a drive (`C:/`) recognizable.
	if (/^[a-zA-Z]:$/.test(key)) key = `${key}/`;
	if (/^[a-zA-Z]:\//.test(key)) key = key.toLowerCase();
	return key;
}

/** `user@host:port`, with the port omitted when it is the default. */
export function formatSshTarget(target: {
	username?: string;
	host: string;
	port?: number;
}): string {
	const user = target.username?.trim();
	const at = user ? `${user}@` : "";
	const port = target.port && target.port !== DEFAULT_SSH_PORT ? `:${target.port}` : "";
	return `${at}${target.host}${port}`;
}
