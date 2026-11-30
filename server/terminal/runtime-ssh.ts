/**
 * An SSH session as a terminal runtime.
 *
 * The server never has a local PTY for this: the remote side allocates one, and what lives here
 * is a channel on an in-process SSH connection. That means no `ssh` binary, no child process,
 * and no `narrator.cwd` — the working directory is whatever the remote login shell starts in.
 *
 * Interactive authentication is bridged instead of refused: when the server asks for a password
 * or an OTP, the prompt is printed into the terminal and the keystrokes the operator types go
 * back to the challenge rather than to the shell. A terminal that could not answer an MFA
 * prompt would be useless exactly where SSH matters most.
 */
import { ValidationError } from "../lib/errors";
import type { SshSession, SshShellStream } from "../lib/ssh-transport";
import { connectSshHost } from "../services/ssh-host-service";
import type { TerminalRuntime } from "./runtime";

const CONNECT_TIMEOUT_MS = 20_000;
/** Input typed before the shell exists is kept, bounded, instead of being dropped. */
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
	finish: (answers: string[]) => void;
}

export function spawnSshSession(options: SshRuntimeOptions): TerminalRuntime {
	let session: SshSession | null = null;
	let shell: SshShellStream | null = null;
	let cols = options.cols;
	let rows = options.rows;
	let closed = false;
	let queued = "";
	let pending: PendingPrompt | null = null;
	let resolveExit: (code: number | null) => void = () => {};
	const exited = new Promise<number | null>((resolve) => {
		resolveExit = resolve;
	});

	const emit = (text: string) => {
		if (text) options.onData(text);
	};

	const submitPromptLine = (line: string) => {
		if (!pending) return;
		pending.answers.push(line);
		pending.current = "";
		emit("\r\n");
		if (pending.answers.length >= pending.prompts.length) {
			const { finish, answers } = pending;
			pending = null;
			finish(answers);
			return;
		}
		emit(pending.prompts[pending.answers.length]?.prompt ?? "");
	};

	const ready = (async () => {
		try {
			session = await connectSshHost(options.hostId, {
				timeoutMs: CONNECT_TIMEOUT_MS,
				allowInteractiveAuth: true,
				onKeyboardPrompt: (prompts, finish) => {
					pending = { prompts, answers: [], current: "", finish };
					emit(prompts[0]?.prompt ?? "");
				},
			});
			if (closed) {
				session.close();
				return;
			}
			shell = await session.openShell({
				term: DEFAULT_TERM,
				cols,
				rows,
				onData: emit,
				onClose: (code) => {
					if (!closed) {
						closed = true;
						resolveExit(code);
					}
				},
			});
			if (queued) {
				const data = queued;
				queued = "";
				shell.write(data);
			}
		} catch (error) {
			if (!closed) {
				closed = true;
				resolveExit(null);
			}
			throw new ValidationError(
				`SSH terminal failed to start: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	})();

	const close = () => {
		if (closed) return;
		closed = true;
		try {
			shell?.close();
		} catch {
			// The channel is already gone.
		}
		try {
			session?.close();
		} catch {
			// The connection is already gone.
		}
		resolveExit(null);
	};

	return {
		get pid() {
			return null;
		},
		ready,
		exited,
		write(data) {
			if (closed) return;
			const text = typeof data === "string" ? data : new TextDecoder().decode(data);
			// While a challenge is pending, keystrokes belong to the challenge, not the shell.
			if (pending) {
				if (text.includes("\u0003")) {
					const { finish } = pending;
					pending = null;
					emit("^C\r\n");
					finish([]);
					return;
				}
				for (const char of text) {
					if (char === "\r" || char === "\n") {
						submitPromptLine(pending.current);
						if (!pending) return;
						continue;
					}
					if (char === "\u007f" || char === "\b") {
						if (pending.current.length > 0) {
							pending.current = pending.current.slice(0, -1);
							if (pending.prompts[pending.answers.length]?.echo !== false) emit("\b \b");
						}
						continue;
					}
					pending.current += char;
					if (pending.prompts[pending.answers.length]?.echo !== false) emit(char);
				}
				return;
			}
			if (!shell) {
				if (queued.length < MAX_QUEUED_INPUT) queued += text;
				return;
			}
			shell.write(text);
		},
		resize(nextCols, nextRows) {
			cols = nextCols;
			rows = nextRows;
			shell?.resize(nextCols, nextRows);
		},
		close,
		kill: close,
	};
}
