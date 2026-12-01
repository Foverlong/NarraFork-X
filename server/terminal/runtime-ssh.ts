/**
 * An SSH session as a terminal runtime.
 *
 * The server owns a remote shell channel, not a local PTY or an `ssh` subprocess.
 * Authentication prompts arrive before the shell exists, so inputReady lets the
 * terminal accept their answers while ready still waits for the authenticated shell.
 */
import { ValidationError } from "../lib/errors";
import type { SshSession, SshShellStream } from "../lib/ssh-transport";
import { connectSshHost } from "../services/ssh-host-service";
import type { TerminalRuntime } from "./runtime";

const CONNECT_TIMEOUT_MS = 20_000;
/** Both queued shell input and a challenge's answers have a hard UTF-8 byte budget. */
const MAX_QUEUED_INPUT = 64 * 1024;
const DEFAULT_TERM = "xterm-256color";

export interface SshRuntimeOptions {
	hostId: string;
	cols: number;
	rows: number;
	onData: (data: string) => void;
}

interface PendingPrompt {
	prompts: { prompt: string; echo: boolean }[];
	answers: string[];
	current: string;
	bytes: number;
	skipLF: boolean;
	finish: (answers: string[]) => void;
}

export function spawnSshSession(options: SshRuntimeOptions): TerminalRuntime {
	const controller = new AbortController();
	let session: SshSession | null = null;
	let shell: SshShellStream | null = null;
	let cols = options.cols;
	let rows = options.rows;
	let closed = false;
	let interactive = false;
	let queued = "";
	let queuedBytes = 0;
	let decoder = new TextDecoder();
	let pending: PendingPrompt | null = null;
	let resolveExit: (code: number | null) => void = () => {};
	const exited = new Promise<number | null>((resolve) => {
		resolveExit = resolve;
	});
	let resolveReady: () => void = () => {};
	let rejectReady: (error: Error) => void = () => {};
	const ready = new Promise<void>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	let resolveInputReady: () => void = () => {};
	let rejectInputReady: (error: Error) => void = () => {};
	const inputReady = new Promise<void>((resolve, reject) => {
		resolveInputReady = resolve;
		rejectInputReady = reject;
	});
	// Observe failures internally while preserving rejection for callers awaiting either barrier.
	void ready.catch(() => {});
	void inputReady.catch(() => {});

	const emit = (text: string) => {
		if (!closed && text) options.onData(text);
	};
	const release = (resource: SshSession | SshShellStream | null) => {
		try {
			resource?.close();
		} catch {
			// The resource may already have been closed by the peer.
		}
	};
	const stop = (
		code: number | null = null,
		error = new ValidationError("SSH terminal closed before it was ready"),
	) => {
		if (!closed) {
			closed = true;
			pending = null;
			queued = "";
			queuedBytes = 0;
			decoder = new TextDecoder();
			rejectReady(error);
			rejectInputReady(error);
			resolveExit(code);
		}
		// Resource ownership is separate from exit notification. Clear ownership before
		// closing, since close can synchronously trigger onClose again.
		const ownedShell = shell;
		const ownedSession = session;
		shell = null;
		session = null;
		release(ownedShell);
		release(ownedSession);
		controller.abort();
	};

	const submitPromptLine = (challenge: PendingPrompt) => {
		challenge.answers.push(challenge.current);
		challenge.current = "";
		emit("\r\n");
		if (challenge.answers.length >= challenge.prompts.length) {
			pending = null;
			decoder = new TextDecoder();
			challenge.finish(challenge.answers);
			return;
		}
		emit(challenge.prompts[challenge.answers.length]?.prompt ?? "");
	};

	void (async () => {
		try {
			const connected = await connectSshHost(options.hostId, {
				timeoutMs: CONNECT_TIMEOUT_MS,
				signal: controller.signal,
				allowInteractiveAuth: true,
				onKeyboardPrompt: (prompts, finish) => {
					if (closed) return;
					interactive = true;
					queued = "";
					queuedBytes = 0;
					decoder = new TextDecoder();
					pending = null;
					if (prompts.length === 0) {
						finish([]);
						return;
					}
					pending = { prompts, answers: [], current: "", bytes: 0, skipLF: false, finish };
					emit(prompts[0]?.prompt ?? "");
					resolveInputReady();
				},
			});
			if (closed) {
				release(connected);
				return;
			}
			session = connected;
			// A successful handshake invalidates any unanswered/stale challenge.
			pending = null;
			const opened = await connected.openShell({
				term: DEFAULT_TERM,
				cols,
				rows,
				onData: emit,
				onClose: (code) => stop(code),
			});
			if (closed) {
				release(opened);
				return;
			}
			shell = opened;
			if (queued) {
				const data = queued;
				queued = "";
				queuedBytes = 0;
				opened.write(data);
			}
			resolveReady();
			resolveInputReady();
		} catch (error) {
			stop(
				null,
				new ValidationError(
					`SSH terminal failed to start: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	})();

	return {
		get pid() {
			return null;
		},
		ready,
		inputReady,
		exited,
		write(data) {
			if (closed) return;
			const text = typeof data === "string" ? data : decoder.decode(data, { stream: true });
			if (interactive && !shell && text.includes("\u0003")) {
				emit("^C\r\n");
				stop();
				return;
			}
			const challenge = pending;
			if (challenge) {
				for (const char of text) {
					if (pending !== challenge || closed) return;
					if (char === "\n" && challenge.skipLF) {
						challenge.skipLF = false;
						continue;
					}
					challenge.skipLF = char === "\r";
					if (char === "\r" || char === "\n") {
						submitPromptLine(challenge);
						continue;
					}
					if (char === "\u007f" || char === "\b") {
						if (challenge.current.length > 0) {
							const last = Array.from(challenge.current).at(-1) ?? "";
							challenge.current = challenge.current.slice(0, -last.length);
							challenge.bytes -= Buffer.byteLength(last);
							if (challenge.prompts[challenge.answers.length]?.echo) emit("\b \b");
						}
						continue;
					}
					const bytes = Buffer.byteLength(char);
					if (challenge.bytes + bytes > MAX_QUEUED_INPUT) continue;
					challenge.current += char;
					challenge.bytes += bytes;
					if (challenge.prompts[challenge.answers.length]?.echo) emit(char);
				}
				return;
			}
			if (!shell) {
				// Once authentication is interactive, input outside an active challenge can
				// contain credentials. Never replay it into a future shell.
				if (interactive) {
					decoder = new TextDecoder();
					return;
				}
				for (const char of text) {
					const bytes = Buffer.byteLength(char);
					if (queuedBytes + bytes > MAX_QUEUED_INPUT) break;
					queued += char;
					queuedBytes += bytes;
				}
				return;
			}
			shell.write(text);
		},
		resize(nextCols, nextRows) {
			cols = nextCols;
			rows = nextRows;
			if (!closed) shell?.resize(nextCols, nextRows);
		},
		close: stop,
		kill: stop,
	};
}
