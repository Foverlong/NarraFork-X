import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { sqlite } from "../../db";
import { applyImport, exportData, previewImport } from "../data-portability";

const include = { sessions: true, requests: true, providers: false };
const now = "2026-01-01T00:00:00Z";
function session(id: string, handle?: string) {
	sqlite.run(
		`INSERT INTO narrators (id,type,title,handle,handle_fold,created_at,updated_at)
		VALUES (?, 'primary', ?, ?, ?, ?, ?)`,
		[id, id, handle ?? null, handle?.toLowerCase() ?? null, now, now],
	);
}
function message(id: string, owner: string) {
	sqlite.run(
		`INSERT INTO narrator_messages (id,narrator_id,role,content_json,created_at)
		VALUES (?, ?, 'assistant', ?, ?)`,
		[id, owner, JSON.stringify([{ type: "text", text: id }]), now],
	);
}
function ref(owner: string, id: string, seq: number) {
	sqlite.run(
		"INSERT INTO narrator_message_refs (id,narrator_id,message_id,seq) VALUES (?, ?, ?, ?)",
		[`${owner}:${id}`, owner, id, seq],
	);
}
function refs(id: string) {
	return sqlite
		.query("SELECT message_id, seq FROM narrator_message_refs WHERE narrator_id = ? ORDER BY seq")
		.all(id);
}
async function archive() {
	const { zipPath } = await exportData(include);
	try {
		const bytes = await readFile(zipPath);
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
	} finally {
		await rm(dirname(zipPath), { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
	}
}
function alter(snapshotPath: string, sql: string) {
	const snapshot = new Database(snapshotPath);
	try {
		snapshot.exec(sql);
	} finally {
		snapshot.close();
	}
}

beforeEach(() => {
	sqlite.run("DELETE FROM api_requests");
	sqlite.run(
		"UPDATE narrators SET fork_message_id = NULL, refs_inherited_from = NULL, refs_backfill_cursor = NULL",
	);
	sqlite.run("DELETE FROM narrator_message_refs");
	sqlite.run("DELETE FROM narrator_tool_calls");
	sqlite.run("DELETE FROM narrator_messages");
	sqlite.run("DELETE FROM narrators");
});

async function forkArchive(lazy = false) {
	session("parent", "KeepMe");
	session("fork");
	for (const [seq, id] of ["shared", "new", "parent-only"].entries()) {
		message(id, "parent");
		ref("parent", id, seq);
		if (seq < 2 && (!lazy || seq > 0)) ref("fork", id, seq);
	}
	sqlite.run(
		"UPDATE narrators SET fork_message_id = 'new', parent_narrator_id = 'parent' WHERE id = 'fork'",
	);
	if (lazy)
		sqlite.run(
			"UPDATE narrators SET refs_inherited_from = 'parent', refs_backfill_cursor = 1 WHERE id = 'fork'",
		);
	sqlite.run(
		"UPDATE narrator_messages SET body_format = 2, body_rows_only = 1, content_json = '[]' WHERE id = 'new'",
	);
	sqlite.run(
		`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, block_id, status, output_json, created_at)
		VALUES ('tool', 'parent', 'new', 'wire', 'Read', NULL, 'success', '{"result":"read"}', ?),
		('other-tool', 'parent', 'parent-only', 'wire', 'Read', NULL, 'success', '{}', ?)`,
		[now, now],
	);
	sqlite.run(
		`INSERT INTO narrator_blocks (id, message_id, ordinal, kind, subtype, wire_id, created_at, payload)
		VALUES ('tool-block', 'new', 0, 'tool', 'Read', 'wire', ?, '{"body":"tool"}'),
		('output-block', 'new', 1, 'output', NULL, NULL, ?, '{"body":"response"}')`,
		[now, now],
	);
	sqlite.run("UPDATE narrator_tool_calls SET block_id = 'tool-block' WHERE id = 'tool'");
	sqlite.run(
		"INSERT INTO api_requests (id, narrator_id, message_id, created_at) VALUES ('request', 'parent', 'new', ?)",
		[now],
	);
	const bytes = await archive();
	sqlite.run("DELETE FROM api_requests");
	sqlite.run(
		"DELETE FROM narrator_message_refs WHERE narrator_id = 'fork' OR message_id <> 'shared'",
	);
	sqlite.run("DELETE FROM narrators WHERE id = 'fork'");
	sqlite.run("DELETE FROM narrator_tool_calls");
	sqlite.run("DELETE FROM narrator_messages WHERE id <> 'shared'");
	sqlite.run(
		`UPDATE narrators SET title = 'local', traits = '["team"]', title_slug = NULL WHERE id = 'parent'`,
	);
	return previewImport(bytes, "fork.zip");
}

for (const lazy of [false, true]) {
	test(`new fork restores shared rows-only bodies and tools without mutating skipped parent (lazy=${lazy})`, async () => {
		const preview = await forkArchive(lazy);
		const parent = () => sqlite.query("SELECT * FROM narrators WHERE id = 'parent'").get();
		const before = parent();
		const result = await applyImport(preview.token, { include, conflictDefault: "skip" });
		expect(result).toMatchObject({ sessionsInserted: 1, sessionsSkipped: 1, requestsInserted: 0 });
		expect(refs("fork")).toEqual([
			{ message_id: "shared", seq: 0 },
			{ message_id: "new", seq: 1 },
		]);
		expect(refs("parent")).toEqual([{ message_id: "shared", seq: 0 }]);
		expect(parent()).toEqual(before);
		expect(
			sqlite
				.query(
					"SELECT narrator_id,author_narrator_id,body_rows_only FROM narrator_messages WHERE id = 'new'",
				)
				.get(),
		).toEqual({ narrator_id: "fork", author_narrator_id: "parent", body_rows_only: 1 });
		expect(
			sqlite.query("SELECT id FROM narrator_messages WHERE id='parent-only'").get(),
		).toBeNull();
		expect(
			sqlite.query("SELECT id, phase, payload FROM narrator_blocks ORDER BY ordinal").all(),
		).toEqual([
			{ id: "tool-block", phase: "done", payload: '{"body":"tool"}' },
			{ id: "output-block", phase: "done", payload: '{"body":"response"}' },
		]);
		expect(
			sqlite
				.query(
					"SELECT id, narrator_id, block_id, execution_origin_tool_call_id FROM narrator_tool_calls",
				)
				.all(),
		).toEqual([
			{
				id: "tool",
				narrator_id: "fork",
				block_id: "tool-block",
				execution_origin_tool_call_id: "tool",
			},
		]);
		expect(
			sqlite
				.query(
					"SELECT refs_inherited_from, refs_backfill_cursor, next_seq FROM narrators WHERE id='fork'",
				)
				.get(),
		).toEqual({ refs_inherited_from: null, refs_backfill_cursor: null, next_seq: 2 });
	});
}

for (const [kind, sql] of [
	["missing body", "DELETE FROM narrator_messages WHERE id = 'new'"],
	["missing block", "DELETE FROM narrator_blocks WHERE id = 'tool-block'"],
	[
		"partial rows-only body",
		"UPDATE narrator_messages SET body_bytes = 40 WHERE id = 'new'; UPDATE narrator_blocks SET byte_size = 20 WHERE message_id = 'new'; DELETE FROM narrator_blocks WHERE id = 'output-block'",
	],
	[
		"missing ledger attempt",
		"UPDATE narrator_blocks SET ledger_revision = 'tool:3' WHERE id = 'tool-block'; DELETE FROM narrator_tool_calls WHERE id = 'tool'",
	],
	["incomplete inherited state", "UPDATE narrators SET refs_backfill_cursor = 1 WHERE id = 'fork'"],
	[
		"conflicting existing body",
		`UPDATE narrator_messages SET content_json = '[1]' WHERE id = 'shared'`,
	],
	[
		"conflicting ref id",
		"UPDATE narrator_message_refs SET id = 'parent:shared' WHERE narrator_id = 'fork' AND message_id = 'new'",
	],
]) {
	test(`an incomplete fork rolls the whole import back: ${kind}`, async () => {
		const preview = await forkArchive();
		alter(preview.snapshotPath, sql);
		await expect(applyImport(preview.token, { include })).rejects.toMatchObject({
			statusCode: 409,
		});
		expect(sqlite.query("SELECT id FROM narrators").all()).toEqual([{ id: "parent" }]);
		expect(sqlite.query("SELECT id FROM narrator_messages").all()).toEqual([{ id: "shared" }]);
		expect(refs("parent")).toEqual([{ message_id: "shared", seq: 0 }]);
	});
}

test("a local tool added to a skipped shared body cannot leak through the new fork", async () => {
	const preview = await forkArchive();
	sqlite.run(
		`INSERT INTO narrator_tool_calls (id,narrator_id,message_id,tool_use_id,tool_name,output_json,created_at)
		VALUES ('local-tool','parent','shared','wire','Read','{"result":"only here"}',?)`,
		[now],
	);
	await expect(applyImport(preview.token, { include })).rejects.toMatchObject({
		code: "IMPORT_HISTORY_INCOMPLETE",
	});
	expect(refs("fork")).toEqual([]);
	expect(sqlite.query("SELECT id FROM narrator_tool_calls").all()).toEqual([{ id: "local-tool" }]);
});

test("an ACL-denied parent is not an implicit history source", async () => {
	const preview = await forkArchive();
	sqlite.run(
		"INSERT INTO users (id,username,password_hash,role,created_at) VALUES ('reader','reader','x','user',?), ('owner','owner','x','user',?)",
		[now, now],
	);
	sqlite.run("UPDATE narrators SET owner_user_id='owner' WHERE id='parent'");
	await expect(
		applyImport(preview.token, {
			include,
			conflictDefault: "overwrite",
			importingUserId: "reader",
		}),
	).rejects.toMatchObject({ code: "IMPORT_HISTORY_INCOMPLETE" });
	expect(sqlite.query("SELECT id,owner_user_id FROM narrators").all()).toEqual([
		{ id: "parent", owner_user_id: "owner" },
	]);
});

test("divergent same-seq appends abort metadata and history; the source can still be imported after resolution", async () => {
	session("both");
	message("shared", "both");
	ref("both", "shared", 1);
	message("incoming", "both");
	ref("both", "incoming", 2);
	const bytes = await archive();
	sqlite.run("DELETE FROM narrator_message_refs WHERE message_id='incoming'");
	sqlite.run("DELETE FROM narrator_messages WHERE id='incoming'");
	sqlite.run("UPDATE narrators SET title='local title', next_seq=14");
	message("local", "both");
	ref("both", "local", 2);
	const overwrite = async () =>
		applyImport((await previewImport(bytes, "seq.zip")).token, {
			include,
			conflictDefault: "overwrite",
		});
	await expect(overwrite()).rejects.toMatchObject({
		code: "IMPORT_HISTORY_CONFLICT",
		statusCode: 409,
	});
	expect(refs("both")).toEqual([
		{ message_id: "shared", seq: 1 },
		{ message_id: "local", seq: 2 },
	]);
	expect(sqlite.query("SELECT title FROM narrators").get()).toEqual({ title: "local title" });
	expect(sqlite.query("SELECT id FROM narrator_messages WHERE id='incoming'").get()).toBeNull();
	sqlite.run("UPDATE narrator_message_refs SET seq = 8 WHERE message_id='local'");
	sqlite.run("UPDATE narrator_message_refs SET id = 'different-id' WHERE message_id='shared'");
	await overwrite();
	await overwrite();
	expect(refs("both")).toEqual([
		{ message_id: "shared", seq: 1 },
		{ message_id: "incoming", seq: 2 },
		{ message_id: "local", seq: 8 },
	]);
	expect(sqlite.query("SELECT next_seq FROM narrators").get()).toEqual({ next_seq: 14 });
});

test("an empty assistant envelope can legitimately have no block rows", async () => {
	session("empty");
	message("empty-body", "empty");
	ref("empty", "empty-body", 0);
	sqlite.run("UPDATE narrator_messages SET body_format=2, body_rows_only=1, content_json='[]'");
	const preview = await previewImport(await archive(), "empty.zip");
	sqlite.run("DELETE FROM narrator_message_refs");
	sqlite.run("DELETE FROM narrator_messages");
	await applyImport(preview.token, { include, conflictDefault: "overwrite" });
	expect(refs("empty")).toEqual([{ message_id: "empty-body", seq: 0 }]);
});

test("an identical historical tie does not block a metadata-only overwrite", async () => {
	session("old");
	for (const id of ["a", "b"]) {
		message(id, "old");
		ref("old", id, 1);
	}
	const preview = await previewImport(await archive(), "legacy.zip");
	sqlite.run("UPDATE narrators SET title = 'local'");
	const result = await applyImport(preview.token, { include, conflictDefault: "overwrite" });
	expect(result.sessionsOverwritten).toBe(1);
	expect(refs("old")).toHaveLength(2);
	expect(sqlite.query("SELECT title FROM narrators").get()).toEqual({ title: "old" });
});

test("a narrator keeps its own folded handle, but a real collision still gets a stable suffix", async () => {
	session("same", "Alpha");
	session("other", "Beta");
	const bytes = await archive();
	sqlite.run("DELETE FROM narrators WHERE id='other'");
	session("local", "bETA");
	for (let i = 0; i < 2; i++) {
		const preview = await previewImport(bytes, "handles.zip");
		await applyImport(preview.token, { include, conflictDefault: "overwrite" });
		expect(sqlite.query("SELECT id,handle,handle_fold FROM narrators ORDER BY id").all()).toEqual([
			{ id: "local", handle: "bETA", handle_fold: "beta" },
			{ id: "other", handle: "Beta-2", handle_fold: "beta-2" },
			{ id: "same", handle: "Alpha", handle_fold: "alpha" },
		]);
	}
});
