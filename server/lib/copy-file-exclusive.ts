import { createHash } from "node:crypto";
import { lstat, open, unlink } from "node:fs/promises";

/** Bounded async IO. Only the exclusively created destination is removed on failure. */
export async function copyFileExclusive(
	source: string,
	destination: string,
	options: {
		signal?: AbortSignal;
		assertCurrent?: () => void;
		expectedSha512: string;
		maxBytes: number;
	},
): Promise<void> {
	const check = () => {
		options.signal?.throwIfAborted();
		options.assertCurrent?.();
	};
	check();
	const input = await open(source, "r");
	let output: Awaited<ReturnType<typeof open>> | undefined;
	let owned: { dev: number; ino: number } | undefined;
	try {
		const before = await input.stat();
		if (!before.isFile() || before.size > options.maxBytes)
			throw new Error("Update source exceeds its file budget");
		check();
		output = await open(destination, "wx", 0o600);
		owned = await output.stat();
		const buffer = Buffer.alloc(64 * 1024);
		const hash = createHash("sha512");
		let offset = 0;
		for (;;) {
			check();
			const { bytesRead } = await input.read(buffer, 0, buffer.length, offset);
			if (!bytesRead) break;
			offset += bytesRead;
			if (offset > options.maxBytes) throw new Error("Update source exceeds its file budget");
			hash.update(buffer.subarray(0, bytesRead));
			let written = 0;
			while (written < bytesRead) {
				check();
				const result = await output.write(buffer, written, bytesRead - written);
				if (!result.bytesWritten) throw new Error("Update copy made no progress");
				written += result.bytesWritten;
			}
		}
		const after = await input.stat();
		if (
			before.size !== offset ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs ||
			hash.digest("base64") !== options.expectedSha512
		) {
			throw new Error("Update source changed during placement");
		}
		await output.sync();
		check();
		await output.close();
		output = undefined;
		check();
	} catch (error) {
		await output?.close().catch(() => {});
		if (owned) {
			const current = await lstat(destination).catch(() => undefined);
			if (current?.dev === owned.dev && current.ino === owned.ino && !current.isSymbolicLink())
				await unlink(destination).catch(() => {});
		}
		throw error;
	} finally {
		await input.close();
	}
}
