import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { narrators } from "../../db/schema";
import { runReadTask } from "../../lib/db-worker/pool";
import { captureWorkerRejection, getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const probe = { kind: "selectRows" as const, sql: "SELECT 1 AS value", params: [], maxRows: 1 };
let first: ReturnType<typeof getNarratorWorkerTestDb> | undefined;
let second: ReturnType<typeof getNarratorWorkerTestDb> | undefined;

// Schema materialization and cold worker startup belong to fixture setup, not cleanup timing.
beforeAll(async () => {
	first = getNarratorWorkerTestDb();
	second = getNarratorWorkerTestDb();
	await Promise.all([first.ready, second.ready]);
}, 30_000);

afterAll(async () => {
	await Promise.all([first?.close(), second?.close()]);
});

test("fixture close removes its WAL directory and refuses subsequent reads without closing another fixture", async () => {
	if (!first || !second) throw new Error("Fixture setup did not finish");
	const directory = dirname(first.sqlite.filename);
	// Exercise Drizzle statement caching and the real native read worker before cleanup.
	first.db.select({ id: narrators.id }).from(narrators).limit(1).all();
	expect(existsSync(directory)).toBe(true);
	const closing = first.close();
	expect(first.close()).toBe(closing);
	await closing;
	expect(existsSync(directory)).toBe(false);
	const rejected = await captureWorkerRejection(runReadTask(first.sqlite.filename, probe));
	// The removed file is unavailable before the reader can reopen its closed generation.
	expect(rejected).toMatchObject({ code: "DB_READ_UNAVAILABLE" });
	expect(await runReadTask(second.sqlite.filename, probe)).toEqual({
		columns: ["value"],
		rows: [[1]],
	});
	await second.close();
	expect(existsSync(dirname(second.sqlite.filename))).toBe(false);
});
