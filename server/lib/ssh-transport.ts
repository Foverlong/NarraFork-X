/**
 * In-process SSH client.
 *
 * NarraFork speaks SSH itself (`ssh2`) instead of driving the system `ssh` binary: no external
 * dependency, no stderr parsing, and no PTY required to run a command. What that buys, in the
 * order it matters here:
 *
 *   - a probe can distinguish "unreachable" from "wrong password" from "untrusted host key"
 *     without matching English text;
 *   - a remote directory listing is `SFTP.readdir`, not `ls -1AF` plus a parser for its
 *     suffixes;
 *   - a tunnel is one connection with `forwardOut` per accepted socket, so the local listener
 *     and the SSH connection have the same lifetime by construction.
 *
 * Host keys arrive here already hashed (the negotiation reports a SHA-256 digest, never the key
 * blob), so the trust file stores fingerprints — see `ssh-known-hosts.ts`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	Client,
	type ClientChannel,
	type ConnectConfig,
	type FileEntry,
	type HostFingerprintVerifier,
	type SFTPWrapper,
} from "ssh2";

/** Stored credential shape, structurally typed so this module stays free of the settings store. */
export interface SshAuthSpec {
	host: string;
	port: number;
	username: string;
	authType: "password" | "privateKey" | "keyboardInteractive";
	password?: string;
	privateKey?: string;
	privateKeyPath?: string;
	privateKeyPassphrase?: string;
}

export type SshFailureKind =
	| "unreachable"
	| "timeout"
	| "host-key-unknown"
	| "host-key-changed"
	| "auth-failed"
	| "passphrase-required"
	| "interactive-required"
	| "error";

/** One connection attempt's failure, in a form callers can branch on. */
export class SshFailure extends Error {
	readonly kind: SshFailureKind;
	readonly fingerprint: string | null;
	readonly storedFingerprint: string | null;

	constructor(
		kind: SshFailureKind,
		message: string,
		extra: { fingerprint?: string | null; storedFingerprint?: string | null } = {},
	) {
		super(message);
		this.name = "SshFailure";
		this.kind = kind;
		this.fingerprint = extra.fingerprint ?? null;
		this.storedFingerprint = extra.storedFingerprint ?? null;
	}
}

export interface SshExecResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

export interface SshDirectoryEntry {
	name: string;
	type: "dir" | "file" | "link" | "other";
}

export interface SshKeyboardPrompt {
	prompt: string;
	echo: boolean;
}

export interface SshShellStream {
	write(data: string | Uint8Array): void;
	resize(cols: number, rows: number): void;
	close(): void;
}

export interface SshShellHandlers {
	term?: string;
	cols: number;
	rows: number;
	onData: (chunk: string) => void;
	onClose?: (code: number | null) => void;
}

export interface SshSession {
	readonly hostKeyFingerprint: string;
	exec(
		command: string,
		options?: { timeoutMs?: number; maxBytes?: number },
	): Promise<SshExecResult>;
	readdir(path: string): Promise<SshDirectoryEntry[]>;
	openShell(handlers: SshShellHandlers): Promise<SshShellStream>;
	forwardOut(destinationHost: string, destinationPort: number): Promise<ClientChannel>;
	close(): void;
}

export interface SshHostKeyVerdict {
	ok: boolean;
	kind?: "host-key-unknown" | "host-key-changed";
	storedFingerprint?: string;
}

export interface OpenSshSessionOptions {
	timeoutMs?: number;
	/** Decide whether an observed host key may be used. Absent means "accept and report". */
	verifyHostKey?: (fingerprint: string) => SshHostKeyVerdict;
	/** Called with the negotiated fingerprint before the verdict is applied. */
	onHostKey?: (fingerprint: string) => void;
	/** Allow an authentication method that needs prompts; only a terminal can answer them. */
	allowInteractiveAuth?: boolean;
	/**
	 * Where authentication prompts go.
	 *
	 * This lives on the session, not on `openShell`: the challenge arrives during the handshake,
	 * before any channel exists, so a terminal must be able to answer before it has a shell.
	 */
	onKeyboardPrompt?: (prompts: SshKeyboardPrompt[], finish: (answers: string[]) => void) => void;
}

const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_EXEC_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 512 * 1024;

function hostKeyFingerprint(hashedKey: string): string {
	return `SHA256:${Buffer.from(hashedKey.trim().toLowerCase(), "hex")
		.toString("base64")
		.replace(/=+$/, "")}`;
}

/* File type: SSH_FXP_NAME carries full attributes, but the typings only describe the
 * streaming shape, so the POSIX mode bits are the portable answer. */
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;

type EntryAttrs = {
	mode?: number;
	isDirectory?: () => boolean;
	isSymbolicLink?: () => boolean;
	isFile?: () => boolean;
};

function modeOf(entry: FileEntry): number {
	return (entry.attrs as EntryAttrs).mode ?? 0;
}

function isDirectoryEntry(entry: FileEntry): boolean {
	const attrs = entry.attrs as EntryAttrs;
	return attrs.isDirectory?.() ?? (modeOf(entry) & S_IFMT) === S_IFDIR;
}

function isLinkEntry(entry: FileEntry): boolean {
	const attrs = entry.attrs as EntryAttrs;
	return attrs.isSymbolicLink?.() ?? (modeOf(entry) & S_IFMT) === S_IFLNK;
}

function isFileEntry(entry: FileEntry): boolean {
	const attrs = entry.attrs as EntryAttrs;
	return attrs.isFile?.() ?? (modeOf(entry) & S_IFMT) === S_IFREG;
}

function resolvePrivateKey(spec: SshAuthSpec): Buffer | undefined {
	const inline = spec.privateKey?.trim();
	if (inline) return Buffer.from(inline.endsWith("\n") ? inline : `${inline}\n`);
	const path = spec.privateKeyPath?.trim();
	if (!path) return undefined;
	try {
		return readFileSync(path);
	} catch (error) {
		throw new SshFailure(
			"error",
			`Cannot read the private key at ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function describeAuth(spec: SshAuthSpec): string {
	if (spec.authType === "password") return "password";
	if (spec.authType === "privateKey") return "private key";
	return "keyboard-interactive";
}

/** Turn whatever ssh2 reported into a kind the caller can act on. */
export function classifySshError(error: unknown, spec?: SshAuthSpec): SshFailure {
	if (error instanceof SshFailure) return error;
	const err = error as Error & { level?: string; code?: string };
	const message = err?.message ?? String(error);
	const level = err?.level ?? "";

	if (/encrypted (private )?(open ?ssh|pem)? ?key/i.test(message) && /passphrase/i.test(message)) {
		return new SshFailure("passphrase-required", message);
	}
	if (/no passphrase/i.test(message) && /encrypted/i.test(message)) {
		return new SshFailure("passphrase-required", message);
	}
	if (
		level === "client-authentication" ||
		/all configured authentication methods failed/i.test(message)
	) {
		return new SshFailure(
			"auth-failed",
			spec
				? `Authentication failed for ${spec.username}@${spec.host} using the ${describeAuth(spec)} method`
				: message,
		);
	}
	if (level === "client-timeout" || /timed? ?out/i.test(message)) {
		return new SshFailure("timeout", message);
	}
	if (
		level === "client-socket" ||
		["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EAI_AGAIN"].includes(
			err?.code ?? "",
		) ||
		/getaddrinfo|connect ECONNREFUSED|connect ETIMEDOUT|socket hang up/i.test(message)
	) {
		return new SshFailure("unreachable", message);
	}
	return new SshFailure("error", message);
}

/**
 * Open one authenticated session.
 *
 * The returned session owns its connection: `close()` ends it, and every channel opened from it
 * (exec, shell, forwarding) dies with it.
 */
export async function openSshSession(
	spec: SshAuthSpec,
	options: OpenSshSessionOptions = {},
): Promise<SshSession> {
	// Only a challenge with nothing to answer it is unreachable without a terminal: a
	// keyboard-interactive profile that still stores a password answers itself, so tunnels and
	// directory listings work for it too.
	if (spec.authType === "keyboardInteractive" && !spec.password && !options.allowInteractiveAuth) {
		throw new SshFailure(
			"interactive-required",
			`${spec.host} needs keyboard-interactive authentication, which cannot be answered without a terminal to prompt in`,
		);
	}

	const client = new Client();
	let observedFingerprint = "";
	let verdictFailure: SshFailure | null = null;
	let keyboardHandler = options.onKeyboardPrompt;
	let sftp: Promise<SFTPWrapper> | null = null;
	let closed = false;

	const password = spec.password ?? "";
	const privateKey = spec.authType === "privateKey" ? resolvePrivateKey(spec) : undefined;

	client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
		const list = (prompts ?? []).map((entry) => ({
			prompt: entry.prompt ?? "",
			echo: Boolean((entry as { echo?: boolean }).echo),
		}));
		if (keyboardHandler) {
			keyboardHandler(list, (answers) => finish(answers));
			return;
		}
		// A password profile is usually challenged this way rather than by `password` proper.
		if (spec.authType === "password" && list.length > 0) {
			finish(list.map(() => password));
			return;
		}
		finish([]);
	});

	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const settle = (error?: SshFailure) => {
			if (settled) return;
			settled = true;
			if (error) reject(error);
			else resolve();
		};

		client.on("ready", () => settle());
		client.on("error", (error) => settle(verdictFailure ?? classifySshError(error, spec)));
		client.on("close", () => {
			closed = true;
			settle(
				verdictFailure ??
					new SshFailure(
						"unreachable",
						`The SSH connection to ${spec.host} closed before it was ready`,
					),
			);
		});

		// Auth options are built separately: a conditional spread widens the object type past
		// `ConnectConfig`, while one annotated value per branch keeps it checked.
		const auth: ConnectConfig =
			spec.authType === "password"
				? { password, tryKeyboard: true }
				: spec.authType === "privateKey"
					? { privateKey, passphrase: spec.privateKeyPassphrase }
					: { tryKeyboard: true };
		const config: ConnectConfig = {
			...auth,
			host: spec.host,
			port: spec.port,
			username: spec.username,
			readyTimeout: options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
			keepaliveInterval: 20_000,
			keepaliveCountMax: 3,
			hostHash: "sha256" as const,
			hostVerifier: ((hashedKey: string) => {
				observedFingerprint = hostKeyFingerprint(hashedKey);
				options.onHostKey?.(observedFingerprint);
				const verdict = options.verifyHostKey?.(observedFingerprint) ?? { ok: true };
				if (verdict.ok) return true;
				verdictFailure = new SshFailure(
					verdict.kind ?? "host-key-unknown",
					verdict.kind === "host-key-changed"
						? `Host key for ${spec.host}:${spec.port} changed. Trusted ${verdict.storedFingerprint ?? "a different key"}, received ${observedFingerprint}.`
						: `Host key for ${spec.host}:${spec.port} (${observedFingerprint}) is not trusted yet`,
					{
						fingerprint: observedFingerprint,
						storedFingerprint: verdict.storedFingerprint ?? null,
					},
				);
				return false;
			}) satisfies HostFingerprintVerifier,
		};

		try {
			client.connect(config);
		} catch (error) {
			settle(classifySshError(error, spec));
		}
	});

	const ensureOpen = () => {
		if (closed) throw new SshFailure("unreachable", `The SSH connection to ${spec.host} is closed`);
	};

	const failureFor = (error: unknown) => classifySshError(error, spec);

	return {
		hostKeyFingerprint: observedFingerprint,

		exec(command, execOptions = {}) {
			const timeoutMs = execOptions.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
			const maxBytes = execOptions.maxBytes ?? DEFAULT_MAX_BYTES;
			return new Promise<SshExecResult>((resolve, reject) => {
				try {
					ensureOpen();
				} catch (error) {
					reject(error);
					return;
				}
				client.exec(command, (error, stream) => {
					if (error) {
						reject(failureFor(error));
						return;
					}
					const stdout: Buffer[] = [];
					const stderr: Buffer[] = [];
					let bytes = 0;
					let timedOut = false;
					const timer = setTimeout(() => {
						timedOut = true;
						stream.destroy();
					}, timeoutMs);
					stream.on("data", (chunk: Buffer) => {
						bytes += chunk.length;
						if (bytes <= maxBytes) stdout.push(chunk);
					});
					stream.stderr.on("data", (chunk: Buffer) => {
						if (bytes <= maxBytes) stderr.push(chunk);
					});
					stream.on("error", (streamError: Error) => {
						clearTimeout(timer);
						reject(failureFor(streamError));
					});
					stream.on("close", (code: number | null) => {
						clearTimeout(timer);
						if (timedOut) {
							reject(new SshFailure("timeout", `Remote command timed out after ${timeoutMs} ms`));
							return;
						}
						resolve({
							code: code ?? null,
							stdout: Buffer.concat(stdout).toString("utf8"),
							stderr: Buffer.concat(stderr).toString("utf8"),
						});
					});
				});
			});
		},

		async readdir(path) {
			ensureOpen();
			sftp ??= new Promise<SFTPWrapper>((resolve, reject) => {
				client.sftp((error, wrapper) => {
					if (error) reject(failureFor(error));
					else resolve(wrapper);
				});
			});
			const wrapper = await sftp;
			return new Promise<SshDirectoryEntry[]>((resolve, reject) => {
				wrapper.readdir(path, (error, entries: FileEntry[]) => {
					if (error) {
						const failure = failureFor(error);
						reject(
							/no such file/i.test(failure.message)
								? new SshFailure("error", `No such directory on the remote host: ${path}`)
								: /not a directory/i.test(failure.message)
									? new SshFailure("error", `Not a directory on the remote host: ${path}`)
									: failure,
						);
						return;
					}
					resolve(
						entries
							.map((entry) => ({
								name: entry.filename,
								// SFTP always sends full Stats, but the published typings describe only the
								// streaming attribute shape, so fall back to the POSIX mode bits.
								type: isDirectoryEntry(entry)
									? ("dir" as const)
									: isLinkEntry(entry)
										? ("link" as const)
										: isFileEntry(entry)
											? ("file" as const)
											: ("other" as const),
							}))
							.filter((entry) => entry.name !== "." && entry.name !== ".."),
					);
				});
			});
		},

		openShell(handlers) {
			return new Promise<SshShellStream>((resolve, reject) => {
				try {
					ensureOpen();
				} catch (error) {
					reject(error);
					return;
				}
				client.shell(
					{ term: handlers.term ?? "xterm-256color", cols: handlers.cols, rows: handlers.rows },
					(error, stream) => {
						if (error) {
							reject(failureFor(error));
							return;
						}
						stream.on("data", (chunk: Buffer) => handlers.onData(chunk.toString("utf8")));
						stream.stderr.on("data", (chunk: Buffer) => handlers.onData(chunk.toString("utf8")));
						stream.on("close", (code: number | null) => handlers.onClose?.(code ?? null));
						resolve({
							write: (data) => {
								stream.write(typeof data === "string" ? data : Buffer.from(data));
							},
							resize: (cols, rows) => {
								stream.setWindow(rows, cols, 0, 0);
							},
							close: () => {
								stream.end();
							},
						});
					},
				);
			});
		},

		forwardOut(destinationHost, destinationPort) {
			return new Promise<ClientChannel>((resolve, reject) => {
				try {
					ensureOpen();
				} catch (error) {
					reject(error);
					return;
				}
				client.forwardOut("127.0.0.1", 0, destinationHost, destinationPort, (error, channel) => {
					if (error) reject(failureFor(error));
					else resolve(channel);
				});
			});
		},

		close() {
			if (closed) return;
			closed = true;
			keyboardHandler = undefined;
			try {
				client.end();
			} catch {
				client.destroy();
			}
		},
	};
}

/**
 * `ssh2`'s own version, reported as the client identity now that nothing external is spawned.
 *
 * Read from the installed manifest once, at module load: a settings page asking for capabilities
 * must not touch the filesystem on every visit.
 */
const SSH2_VERSION = (() => {
	try {
		const manifest = fileURLToPath(import.meta.resolve("ssh2/package.json"));
		const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { version?: string };
		return parsed.version ?? null;
	} catch {
		return null;
	}
})();

export function sshClientVersion(): string {
	return SSH2_VERSION ? `ssh2 ${SSH2_VERSION}` : "ssh2";
}
