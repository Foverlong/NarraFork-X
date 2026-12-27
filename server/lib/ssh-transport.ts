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
import { StringDecoder } from "node:string_decoder";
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
	/** Resolves once for the whole connection, never for a failed individual channel. */
	readonly closed: Promise<SshFailure>;
	exec(
		command: string,
		options?: { timeoutMs?: number; maxBytes?: number },
	): Promise<SshExecResult>;
	readdir(
		path: string,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<SshDirectoryEntry[]>;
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
	/** Cancels this connection, including authentication and pending channel creation. */
	signal?: AbortSignal;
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
const DEFAULT_READDIR_TIMEOUT_MS = 15_000;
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
	const aborted = () => new SshFailure("error", `The SSH connection to ${spec.host} was cancelled`);
	if (options.signal?.aborted) throw aborted();
	// Only a challenge with nothing to answer it is unreachable without a terminal: a
	// keyboard-interactive profile that still stores a password answers itself, so tunnels and
	// directory listings work for it too.
	if (spec.authType === "keyboardInteractive" && !spec.password && !options.allowInteractiveAuth) {
		throw new SshFailure(
			"interactive-required",
			`${spec.host} needs keyboard-interactive authentication, which cannot be answered without a terminal to prompt in`,
		);
	}

	const password = spec.password ?? "";
	// Read failures must happen before there is a client or an abort listener to release.
	const privateKey = spec.authType === "privateKey" ? resolvePrivateKey(spec) : undefined;
	const client = new Client();
	let observedFingerprint = "";
	let verdictFailure: SshFailure | null = null;
	let keyboardHandler = options.onKeyboardPrompt;
	const disconnected = Promise.withResolvers<SshFailure>();
	let closed = false;
	let resourcesReleased = false;
	let connectionFailure: SshFailure | undefined;
	let rejectHandshake: (error: SshFailure) => void = () => {};
	let removeReadyListener = () => {};
	const pendingChannels = new Set<(error: SshFailure) => void>();
	const connectionClosed = () =>
		new SshFailure("unreachable", `The SSH connection to ${spec.host} is closed`);
	const closeConnection = (error = connectionClosed()) => {
		closed = true;
		connectionFailure ??= error;
		disconnected.resolve(connectionFailure);
		keyboardHandler = undefined;
		options.signal?.removeEventListener("abort", onAbort);
		removeReadyListener();
		client.removeAllListeners("keyboard-interactive");
		rejectHandshake(connectionFailure);
		rejectHandshake = () => {};
		for (const cancel of pendingChannels) cancel(connectionFailure);
		pendingChannels.clear();
		if (resourcesReleased) return;
		resourcesReleased = true;
		// end() alone can leave an unresponsive peer's socket and ready timer alive.
		client.destroy();
	};
	const onAbort = () => closeConnection(aborted());
	// Keep the error listener for the entire client lifetime: a late socket error after
	// cancellation is still an EventEmitter error and must never become uncaught.
	client.on("error", (error) => closeConnection(verdictFailure ?? classifySshError(error, spec)));
	client.once("close", () => closeConnection(verdictFailure ?? connectionClosed()));
	client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
		if (closed) return;
		const list = (prompts ?? []).map((entry) => ({
			prompt: entry.prompt ?? "",
			echo: Boolean((entry as { echo?: boolean }).echo),
		}));
		let answered = false;
		const answer = (answers: string[]) => {
			if (closed || answered) return;
			answered = true;
			try {
				finish(answers);
			} catch (error) {
				closeConnection(classifySshError(error, spec));
			}
		};
		try {
			if (list.length === 0) {
				answer([]);
			} else if (keyboardHandler) {
				keyboardHandler(list, answer);
			} else if (spec.authType === "password") {
				// A password profile may be challenged through keyboard-interactive.
				answer(list.map(() => password));
			} else {
				answer([]);
			}
		} catch (error) {
			closeConnection(classifySshError(error, spec));
		}
	});

	await new Promise<void>((resolve, reject) => {
		rejectHandshake = reject;
		const onReady = () => {
			if (closed) return;
			rejectHandshake = () => {};
			keyboardHandler = undefined;
			client.removeAllListeners("keyboard-interactive");
			resolve();
		};
		removeReadyListener = () => client.removeListener("ready", onReady);
		client.once("ready", onReady);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) {
			onAbort();
			return;
		}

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
			closeConnection(classifySshError(error, spec));
		}
	});

	const ensureOpen = () => {
		if (closed) throw connectionFailure ?? connectionClosed();
	};
	ensureOpen();

	const failureFor = (error: unknown) => classifySshError(error, spec);

	return {
		hostKeyFingerprint: observedFingerprint,
		closed: disconnected.promise,

		exec(command, execOptions = {}) {
			const timeoutMs = execOptions.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
			const maxBytes = execOptions.maxBytes ?? DEFAULT_MAX_BYTES;
			return new Promise<SshExecResult>((resolve, reject) => {
				let channel: ClientChannel | undefined;
				let settled = false;
				const stdout: Buffer[] = [];
				const stderr: Buffer[] = [];
				let bytes = 0;
				const onData = (target: Buffer[], chunk: Buffer) => {
					bytes += chunk.length;
					if (bytes <= maxBytes) target.push(chunk);
				};
				const out = (chunk: Buffer) => onData(stdout, chunk);
				const err = (chunk: Buffer) => onData(stderr, chunk);
				const finish = (error?: SshFailure, code: number | null = null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					pendingChannels.delete(cancel);
					channel?.off("data", out);
					channel?.stderr.off("data", err);
					channel?.off("close", onClose);
					if (error) {
						channel?.destroy();
						reject(error);
					} else
						resolve({
							code,
							stdout: Buffer.concat(stdout).toString("utf8"),
							stderr: Buffer.concat(stderr).toString("utf8"),
						});
				};
				const cancel = (error: SshFailure) => finish(error);
				const onClose = (code: number | null) => finish(undefined, code ?? null);
				const timer = setTimeout(() => {
					const failure = new SshFailure(
						"timeout",
						`Remote command timed out after ${timeoutMs} ms`,
					);
					const opening = !channel;
					finish(failure);
					// A pending channel request has no separate cancellation handle.
					if (opening) closeConnection(failure);
				}, timeoutMs);
				pendingChannels.add(cancel);
				try {
					ensureOpen();
					client.exec(command, (error, stream) => {
						if (error) {
							finish(failureFor(error));
							return;
						}
						// Retain error consumers after completion for late transport errors.
						stream.on("error", (streamError: Error) => finish(failureFor(streamError)));
						stream.stderr.on("error", (streamError: Error) => finish(failureFor(streamError)));
						if (settled || closed) {
							stream.destroy();
							finish(connectionFailure ?? connectionClosed());
							return;
						}
						channel = stream;
						stream.on("data", out);
						stream.stderr.on("data", err);
						stream.once("close", onClose);
					});
				} catch (error) {
					finish(failureFor(error));
				}
			});
		},

		async readdir(path, { timeoutMs = DEFAULT_READDIR_TIMEOUT_MS, signal } = {}) {
			ensureOpen();
			if (signal?.aborted) throw aborted();
			// Own a channel per operation: cancelling a listing must not close a borrowed session.
			const listing = Promise.withResolvers<FileEntry[]>();
			let channel: SFTPWrapper | undefined;
			let finished = false;
			const cancel = (failure: SshFailure) => listing.reject(failure);
			const onCancel = () => cancel(aborted());
			const timer = setTimeout(() => {
				cancel(
					new SshFailure("timeout", `Remote directory listing timed out after ${timeoutMs} ms`),
				);
			}, timeoutMs);
			pendingChannels.add(cancel);
			signal?.addEventListener("abort", onCancel, { once: true });
			try {
				client.sftp((error, wrapper) => {
					if (error) return cancel(failureFor(error));
					wrapper.on("error", (err: unknown) => cancel(failureFor(err)));
					if (finished || closed || signal?.aborted) {
						wrapper.end();
						return;
					}
					channel = wrapper;
					wrapper.once("close", () => cancel(new SshFailure("error", "SFTP channel closed")));
					try {
						wrapper.readdir(path, (err, entries: FileEntry[]) => {
							if (err) cancel(failureFor(err));
							else listing.resolve(entries);
						});
					} catch (err) {
						cancel(failureFor(err));
					}
				});
				const entries = await listing.promise;
				return entries
					.filter((entry) => entry.filename !== "." && entry.filename !== "..")
					.map<SshDirectoryEntry>((entry) => ({
						name: entry.filename,
						type: isDirectoryEntry(entry)
							? "dir"
							: isLinkEntry(entry)
								? "link"
								: isFileEntry(entry)
									? "file"
									: "other",
					}));
			} catch (error) {
				const failure = failureFor(error);
				if (/no such file/i.test(failure.message)) {
					throw new SshFailure("error", `No such directory on the remote host: ${path}`);
				}
				if (/not a directory/i.test(failure.message)) {
					throw new SshFailure("error", `Not a directory on the remote host: ${path}`);
				}
				throw failure;
			} finally {
				finished = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onCancel);
				pendingChannels.delete(cancel);
				channel?.end();
			}
		},

		openShell(handlers) {
			return new Promise<SshShellStream>((resolve, reject) => {
				try {
					ensureOpen();
				} catch (error) {
					reject(error);
					return;
				}
				const cancel = (error: SshFailure) => {
					pendingChannels.delete(cancel);
					reject(error);
				};
				pendingChannels.add(cancel);
				try {
					client.shell(
						{ term: handlers.term ?? "xterm-256color", cols: handlers.cols, rows: handlers.rows },
						(error, stream) => {
							pendingChannels.delete(cancel);
							if (error) {
								reject(failureFor(error));
								return;
							}
							let channelClosed = false;
							const stdout = new StringDecoder("utf8");
							const stderr = new StringDecoder("utf8");
							const decode = (decoder: StringDecoder, chunk: Buffer) => {
								if (channelClosed) return;
								const text = decoder.write(chunk);
								if (text) handlers.onData(text);
							};
							const notifyClose = (code: number | null) => {
								if (channelClosed) return;
								channelClosed = true;
								const tail = stdout.end() + stderr.end();
								if (tail) handlers.onData(tail);
								handlers.onClose?.(code);
							};
							// Also guard a channel returned after cancellation: destroying it may emit error.
							stream.on("error", () => {
								notifyClose(null);
								stream.destroy();
							});
							stream.stderr.on("error", () => {
								notifyClose(null);
								stream.destroy();
							});
							if (closed) {
								channelClosed = true;
								stream.destroy();
								reject(connectionFailure ?? connectionClosed());
								return;
							}
							stream.on("data", (chunk: Buffer) => decode(stdout, chunk));
							stream.stderr.on("data", (chunk: Buffer) => decode(stderr, chunk));
							stream.once("close", (code: number | null) => notifyClose(code ?? null));
							resolve({
								write: (data) => {
									if (!closed && !channelClosed)
										stream.write(typeof data === "string" ? data : Buffer.from(data));
								},
								resize: (cols, rows) => {
									if (!closed && !channelClosed) stream.setWindow(rows, cols, 0, 0);
								},
								close: () => {
									if (!channelClosed) stream.end();
								},
							});
						},
					);
				} catch (error) {
					cancel(failureFor(error));
				}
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
			closeConnection();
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
