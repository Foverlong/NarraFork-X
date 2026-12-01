/**
 * Unified terminal runtime interface.
 *
 * Both the Bun.Terminal (Unix) and bun-pty (Windows) backends implement this
 * so that terminal-service never touches platform-specific PTY APIs directly.
 */

export interface TerminalRuntime {
	/** Write data to the PTY stdin. */
	write(data: string | Uint8Array): void;
	/** Resize the PTY. */
	resize(cols: number, rows: number): void;
	/** Close the PTY (release resources). */
	close(): void;
	/** Kill the child process. */
	kill(): void;
	/** PID of the child process (null if not yet spawned or already exited). */
	readonly pid: number | null;
	/** Resolves when the child process exits. */
	readonly exited: Promise<number | null>;
	/** Resolves after startup, including authentication and shell creation for remote runtimes. */
	readonly ready?: Promise<void>;
	/** Accepts authentication input or has a ready shell; does not imply authentication succeeded. */
	readonly inputReady?: Promise<void>;
}

export interface TerminalSpawnOptions {
	cmd: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	cols: number;
	rows: number;
	/**
	 * Decoded output. `streamSeq` is the source's byte position after this text,
	 * for runtimes whose source numbers its output (executor sessions).
	 */
	onData: (data: string, streamSeq?: number) => void;
}
