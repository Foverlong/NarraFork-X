import { createHash } from "node:crypto";
import type { Dir } from "node:fs";
import { mkdir, mkdtemp, opendir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_IMPORT_BYTES, MAX_SNAPSHOT_UNCOMPRESSED_BYTES } from "@shared/storage-transfer";
import { AppError, catalogError } from "../lib/errors";
import { logger } from "../lib/logger";
import { getNarraforkHome } from "../lib/narrafork-home";

export const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES_PER_SWEEP = 64;
const stageName = /^stage-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/;

interface Preview {
	token: string;
	snapshotPath: string;
	createdAt: number;
}
type Entry<T> = { dir: string; bytes: number; preview: T };

function stagingRoot(): string {
	const instance = createHash("sha256").update(getNarraforkHome()).digest("hex").slice(0, 24);
	return join(tmpdir(), `narrafork-imports-v1-${instance}`);
}

// Only a definite negative may retire a crashed upload. Permission failures and PID reuse
// are not proof that another live server has abandoned it. Signal 0 sends no signal.
function ownerGone(pid: number): boolean {
	if (pid === process.pid || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function capacityError(): never {
	throw new AppError(
		"Import staging is full. Finish or let earlier previews expire before retrying.",
		429,
		"IMPORT_STAGING_FULL",
	);
}

/**
 * A marker rename transfers exclusive ownership of an import directory. Only a 'preview'
 * can expire; 'inflight' (including a crash at commit) and 'unknown' are recovery evidence.
 * Old, unmarked temporary directories may also be evidence: never glob-delete them.
 */
export class ImportStaging<T extends Preview> {
	private readonly entries = new Map<string, Entry<T>>();
	private slots = 0;
	private bytes = 0;
	private scanning = false;
	private cursor?: Dir;

	constructor(
		private readonly root = stagingRoot(),
		private readonly limits = {
			count: 16,
			bytes: MAX_IMPORT_BYTES + MAX_SNAPSHOT_UNCOMPRESSED_BYTES,
		},
	) {}

	async stage(build: (dir: string, reserve: (bytes: number) => void) => Promise<T>): Promise<T> {
		await this.expire(Date.now());
		if (this.slots >= this.limits.count) capacityError();
		this.slots++;
		let dir: string | undefined;
		let bytes = 0;
		const reserve = (size: number) => {
			if (size + this.bytes > this.limits.bytes) capacityError();
			this.bytes += size;
			bytes += size;
		};
		try {
			await mkdir(this.root, { recursive: true, mode: 0o700 });
			dir = await mkdtemp(join(this.root, `stage-${process.pid}-`));
			await writeFile(join(dir, "upload"), "");
			const preview = await build(dir, reserve);
			await rm(join(dir, "upload.zip"), { force: true });
			// Provider-only snapshots are created locally instead of inflated from a stream.
			reserve((await stat(preview.snapshotPath)).size - bytes);
			await writeFile(join(dir, "upload"), "");
			await rename(join(dir, "upload"), join(dir, "preview"));
			this.entries.set(preview.token, { dir, bytes, preview });
			return preview;
		} catch (error) {
			if (dir) await this.discard(dir, "upload");
			this.bytes -= bytes;
			this.slots--;
			throw error;
		}
	}

	get(token: string): T {
		return this.lookup(token).preview;
	}

	private lookup(token: string): Entry<T> {
		const entry = this.entries.get(token);
		if (!entry) throw catalogError("IMPORT_PREVIEW_EXPIRED");
		if (Date.now() - entry.preview.createdAt >= PREVIEW_TTL_MS) {
			void this.retire(entry);
			throw catalogError("IMPORT_PREVIEW_EXPIRED");
		}
		return entry;
	}

	async apply<R>(
		token: string,
		run: (preview: T, onDispatched: () => void) => Promise<R>,
	): Promise<R> {
		const entry = this.lookup(token);
		this.entries.delete(token); // Pin before the first await, including passphrase preflight.
		const { dir, preview } = entry;
		try {
			await rename(join(dir, "preview"), join(dir, "inflight"));
		} catch {
			this.release(entry);
			throw catalogError("IMPORT_SNAPSHOT_EXPIRED");
		}
		let dispatched = false;
		let unknown = false;
		try {
			return await run(preview, () => {
				dispatched = true;
			});
		} catch (error) {
			unknown = error instanceof AppError && error.code === "IMPORT_OUTCOME_UNKNOWN";
			throw error;
		} finally {
			if (unknown) {
				// Failure to rename is also safe: neither marker is ever auto-reclaimed.
				await rename(join(dir, "inflight"), join(dir, "unknown")).catch(() => {});
				logger.warn("Import outcome unknown; retained staging for inspection", { dir });
			} else if (!dispatched && Date.now() - preview.createdAt < PREVIEW_TTL_MS) {
				// Admission and passphrase errors must not consume a reusable preview.
				try {
					await rename(join(dir, "inflight"), join(dir, "preview"));
					this.entries.set(token, entry);
				} catch {
					await this.discard(dir, "inflight");
				}
			} else {
				await this.discard(dir, "inflight");
			}
			if (!this.entries.has(token)) this.release(entry);
		}
	}

	private release(entry: Entry<T>) {
		this.bytes -= entry.bytes;
		this.slots--;
	}

	private async retire(entry: Entry<T>) {
		if (!this.entries.delete(entry.preview.token)) return;
		await this.discard(entry.dir, "preview");
		this.release(entry);
	}

	private async expire(now: number) {
		for (const entry of this.entries.values()) {
			if (now - entry.preview.createdAt >= PREVIEW_TTL_MS) await this.retire(entry);
		}
	}

	private async discard(dir: string, state: "upload" | "preview" | "inflight" | "cleanup") {
		try {
			if (state !== "cleanup") await rename(join(dir, state), join(dir, "cleanup"));
			// Keep the marker until all potentially locked SQLite sidecars have gone. Never
			// recursively traverse unknown entries. A later sweep retries a busy directory.
			for (const name of [
				"upload.zip",
				"snapshot.db",
				"snapshot.db-wal",
				"snapshot.db-shm",
				"snapshot.db-journal",
				"cleanup",
			]) {
				await rm(join(dir, name), { force: true });
			}
			await rmdir(dir);
		} catch {
			// Another owner won the marker, or the files are still busy.
		}
	}

	/** One bounded async page per tick. The cursor advances past retained evidence too. */
	async sweep(now = Date.now()): Promise<void> {
		if (this.scanning) return;
		this.scanning = true;
		try {
			await this.expire(now);
			this.cursor ??= await opendir(this.root);
			for (let i = 0; i < MAX_ENTRIES_PER_SWEEP; i++) {
				const child = await this.cursor.read();
				if (!child) {
					await this.cursor.close();
					this.cursor = undefined;
					break;
				}
				const match = stageName.exec(child.name);
				if (!match || !child.isDirectory()) continue;
				const dir = join(this.root, child.name);
				const marker = (name: string) => stat(join(dir, name)).catch(() => null);
				if (await marker("cleanup")) {
					await this.discard(dir, "cleanup");
					continue;
				}
				const ready = await marker("preview");
				if (ready && now - ready.mtimeMs >= PREVIEW_TTL_MS) await this.discard(dir, "preview");
				const upload = !ready && (await marker("upload"));
				if (upload && now - upload.mtimeMs >= PREVIEW_TTL_MS && ownerGone(Number(match[1]))) {
					await this.discard(dir, "upload");
				}
			}
		} catch (error) {
			await this.cursor?.close().catch(() => {});
			this.cursor = undefined;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT")
				logger.warn("Import staging sweep failed", { error: String(error) });
		} finally {
			this.scanning = false;
		}
	}
}
