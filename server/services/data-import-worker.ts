import type { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { openDatabase } from "../db/connection";
import { mergeImportDatabase } from "./data-import-core";
import type { DataImportCommand, DataImportResponse, ImportResult } from "./data-import-protocol";

let connection: Database | undefined;
let pending: { requestId: string; result: ImportResult; deadlineAt: number } | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
function close() {
	clearTimeout(timer);
	if (connection) {
		try {
			connection.run("ROLLBACK");
		} catch {}
		connection.close();
	}
	connection = undefined;
	pending = undefined;
}
parentPort?.on("close", close);
parentPort?.on("message", (message: DataImportCommand) => {
	if (message.action === "ping") {
		parentPort?.postMessage({ ready: true });
		return;
	}
	let committed = false;
	try {
		if (message.action === "prepare") {
			if (connection) throw new Error("Import worker already holds a transaction");
			const request = message.request;
			if (request.deadlineAt <= Date.now()) throw new Error("Import deadline exceeded");
			connection = openDatabase(request.databasePath);
			connection.run("PRAGMA busy_timeout = 50");
			// Large archives may plan millions of history keys and sort windows. Let SQLite
			// spill those temporary tables instead of pinning them all in worker memory.
			connection.run("PRAGMA temp_store = FILE");
			connection.run("PRAGMA foreign_keys = ON");
			connection.run("BEGIN IMMEDIATE");
			if (request.options.requireAdministrator) {
				const user = connection
					.prepare("SELECT role FROM users WHERE id = ? LIMIT 1")
					.get(request.options.importingUserId ?? "") as { role: string } | null;
				if (user?.role !== "admin")
					throw Object.assign(new Error("Import requires current administrator access"), {
						statusCode: 403,
						code: "FORBIDDEN",
					});
			}
			const result = mergeImportDatabase(
				connection,
				request.snapshotPath,
				request.options,
				request.prefixEntries,
			);
			if (request.deadlineAt <= Date.now()) throw new Error("Import deadline exceeded");
			pending = { requestId: message.requestId, result, deadlineAt: request.deadlineAt };
			timer = setTimeout(close, Math.max(1, request.deadlineAt - Date.now()));
			parentPort?.postMessage({
				requestId: message.requestId,
				phase: "prepared",
				result,
			} satisfies DataImportResponse);
		} else {
			if (!pending || pending.requestId !== message.requestId || !connection)
				throw new Error("Import transaction expired");
			if (pending.deadlineAt <= Date.now()) throw new Error("Import deadline exceeded");
			const result = pending.result;
			connection.run("COMMIT");
			committed = true;
			close();
			parentPort?.postMessage({
				requestId: message.requestId,
				phase: "committed",
				result,
			} satisfies DataImportResponse);
		}
	} catch (error) {
		try {
			close();
		} catch {
			committed = true;
		}
		const record = error as { message?: string; code?: string; statusCode?: number };
		parentPort?.postMessage({
			requestId: message.requestId,
			phase: "failed",
			error: committed
				? "Import commit outcome is unknown; inspect data before retrying"
				: (record.message ?? "Import failed"),
			code: committed ? "IMPORT_OUTCOME_UNKNOWN" : (record.code ?? "IMPORT_FAILED"),
			statusCode: committed ? 503 : (record.statusCode ?? 500),
			outcomeUnknown: committed,
		} satisfies DataImportResponse);
	}
});
