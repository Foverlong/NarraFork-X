import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppError } from "../../lib/errors";
import { ImportStaging, PREVIEW_TTL_MS } from "../data-import-staging";
import {
	applyImport,
	createExportTicket,
	exportData,
	getPreview,
	previewImport,
	previewImportFromStream,
} from "../data-portability";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "data-portability-lifecycle-"));
});
afterEach(async () => {
	await rm(root, { force: true, recursive: true });
});
function build(token: string, size = 1) {
	return async (dir: string, reserve: (amount: number) => void) => {
		const snapshotPath = join(dir, "snapshot.db");
		reserve(size);
		await writeFile(snapshotPath, Buffer.alloc(size));
		await writeFile(join(dir, "snapshot.db-wal"), "");
		return { token, snapshotPath, createdAt: Date.now() };
	};
}

test("abandoned previews expire even without another upload, and reads enforce the exact TTL", async () => {
	const staging = new ImportStaging(root);
	const first = await staging.stage(build("abandoned"));
	await staging.sweep(first.createdAt + PREVIEW_TTL_MS);
	expect(() => staging.get(first.token)).toThrow();
	expect(existsSync(dirname(first.snapshotPath))).toBe(false);
	const second = await staging.stage(build("read"));
	second.createdAt = Date.now() - PREVIEW_TTL_MS;
	expect(() => staging.get(second.token)).toThrow();
	await staging.sweep(Date.now() + PREVIEW_TTL_MS + 1000);
});

test("startup sweep reclaims expired previews only, preserving live owners and evidence", async () => {
	const previous = new ImportStaging(root);
	const old = await previous.stage(build("forgotten"));
	const current = new ImportStaging(root);
	for (const state of ["unknown", "inflight", "upload", "unrecognized"]) {
		const dir = await mkdtemp(join(root, `stage-${process.pid}-`));
		await writeFile(join(dir, state), "");
		await writeFile(join(dir, "snapshot.db"), "retain");
	}
	await mkdir(join(root, "unrelated"));
	await current.sweep();
	expect(existsSync(old.snapshotPath)).toBe(true);
	await current.sweep(Date.now() + PREVIEW_TTL_MS + 1000);
	expect(existsSync(dirname(old.snapshotPath))).toBe(false);
	expect((await readdir(root)).length).toBe(5);
	for (const folder of await readdir(root)) {
		if (folder !== "unrelated")
			expect(await readFile(join(root, folder, "snapshot.db"), "utf8")).toBe("retain");
	}
});

test("preflight is pinned and retryable; confirmed completion releases the directory", async () => {
	const staging = new ImportStaging(root);
	const preview = await staging.stage(build("pending"));
	await expect(
		staging.apply(preview.token, async () => {
			await new ImportStaging(root).sweep(Date.now() + PREVIEW_TTL_MS + 1000);
			expect(existsSync(preview.snapshotPath)).toBe(true);
			throw new Error("admission denied");
		}),
	).rejects.toThrow("admission denied");
	expect(staging.get(preview.token)).toEqual(preview);
	await staging.apply(preview.token, async (_, dispatched) => {
		dispatched();
		await staging.sweep(Date.now() + PREVIEW_TTL_MS + 1000);
		expect(existsSync(preview.snapshotPath)).toBe(true);
	});
	expect(() => staging.get(preview.token)).toThrow();
	expect(await readdir(root)).toEqual([]);
});

test("unknown outcome consumes the token but retains the snapshot across a later sweep", async () => {
	const staging = new ImportStaging(root);
	const preview = await staging.stage(build("unknown"));
	await expect(
		staging.apply(preview.token, async (_, dispatched) => {
			dispatched();
			throw new AppError("unknown", 503, "IMPORT_OUTCOME_UNKNOWN");
		}),
	).rejects.toMatchObject({ code: "IMPORT_OUTCOME_UNKNOWN" });
	await new ImportStaging(root).sweep(Date.now() + PREVIEW_TTL_MS + 1000);
	expect(() => staging.get(preview.token)).toThrow();
	expect(existsSync(preview.snapshotPath)).toBe(true);
	expect(existsSync(join(dirname(preview.snapshotPath), "unknown"))).toBe(true);
});

test("byte and item reservations cover concurrent uploads and release on failure or expiry", async () => {
	const staging = new ImportStaging(root, { count: 2, bytes: 4 });
	const preview = await staging.stage(build("first", 3));
	await expect(staging.stage(build("large", 2))).rejects.toMatchObject({
		code: "IMPORT_STAGING_FULL",
	});
	await staging.stage(async (dir, reserve) => {
		await expect(staging.stage(build("extra"))).rejects.toMatchObject({
			code: "IMPORT_STAGING_FULL",
		});
		return build("second")(dir, reserve);
	});
	expect(await readdir(root)).toHaveLength(2);
	await staging.sweep(preview.createdAt + PREVIEW_TTL_MS + 1000);
	await staging.stage(build("full", 4));
	expect(await readdir(root)).toHaveLength(1);
});

test("real stream preview removes the ZIP and successful apply reclaims all staging files", async () => {
	const include = { sessions: true, requests: false, providers: false };
	const { zipPath } = await exportData(include);
	const bytes = await readFile(zipPath);
	const preview = await previewImportFromStream(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
		bytes.byteLength,
	);
	const dir = dirname(preview.snapshotPath);
	expect(getPreview(preview.token).token).toBe(preview.token);
	expect(existsSync(join(dir, "upload.zip"))).toBe(false);
	await applyImport(preview.token, { include });
	expect(existsSync(dir)).toBe(false);
	await rm(dirname(zipPath), { recursive: true, force: true });
});

test("PostgreSQL refuses database tickets, direct snapshots and import before opening SQLite; provider-only export works", async () => {
	const database = { ...(await import("../../db")) };
	mock.module("../../db", () => ({ ...database, activeDatabaseBackend: "postgres" }));
	const unsupported = { statusCode: 501, code: "DATA_TRANSFER_UNSUPPORTED" };
	try {
		for (const sessions of [true, false]) {
			const selection = { sessions, requests: !sessions, providers: false };
			await expect(exportData(selection)).rejects.toMatchObject(unsupported);
			expect(() => createExportTicket(selection)).toThrow(/PostgreSQL/);
		}
		await expect(previewImport(new ArrayBuffer(0), "test.zip")).rejects.toMatchObject(unsupported);
		await expect(applyImport("unused", {})).rejects.toMatchObject(unsupported);
		const providers = await exportData({ sessions: false, requests: false, providers: true });
		expect(providers.counts).toMatchObject({ sessions: 0, requests: 0 });
		await rm(dirname(providers.zipPath), { recursive: true, force: true });
	} finally {
		mock.module("../../db", () => database);
	}
});
