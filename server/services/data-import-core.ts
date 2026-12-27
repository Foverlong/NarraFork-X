import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
	COMMUNICATION_LIMITS,
	type CommunicationImportReport,
} from "@shared/narrator-communication";
import { foldHandle, MAX_HANDLE_LENGTH } from "@shared/narrator-handle";
import { recomputeNarratorAliasSelectors } from "../db/alias-selector-backfill";
import { AppError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import type { ImportOptions, ImportResult } from "./data-import-protocol";
import { communicationWritePredicate } from "./narrator-communication/predicates";
import { addImportedRequestsToUsageDaily } from "./usage-daily-import";

type CommunicationImportResult = CommunicationImportReport;
type NarratorPrincipal = { userId: string; isAdmin: boolean };

/** Pure database half. The caller owns BEGIN/COMMIT and supplies an isolated connection. */
export function mergeImportDatabase(
	sqlite: Database,
	snapshotPath: string,
	options: ImportOptions,
	prefixEntries: Array<[string, string]>,
): ImportResult {
	const ALL_DATA_KINDS = { requests: true, sessions: true, providers: true };
	const prefixRemaps = new Map(prefixEntries);
	function emptyCommunicationImportResult(): CommunicationImportResult {
		return {
			nodesInserted: 0,
			nodesPreserved: 0,
			parentsDetachedMissingEndpoints: 0,
			parentsDetachedUnauthorized: 0,
			peersRestored: 0,
			peersSkipped: 0,
			peersMissingEndpoints: 0,
			peersUnauthorized: 0,
			peersInvalid: 0,
			peersAlreadyPresent: 0,
		};
	}
	function changesOf(run: { changes?: number }): number {
		return Number(run.changes ?? 0);
	}

	/** 读取某库某表的列名（schema 为 "main" 或 ATTACH 别名）。 */
	function tableColumns(schema: string, table: string): string[] {
		return (
			sqlite.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>
		).map((row) => row.name);
	}

	/** 导出包携带的表；其余表（projects/users/…）在目标库的存在性无法由导入保证。 */
	const IMPORTED_TABLES = [
		"narrators",
		"narrator_communication_nodes",
		"narrator_communication_peers",
		"narrator_messages",
		"narrator_message_refs",
		"narrator_tool_calls",
		"narrator_blocks",
		"narrator_text_snapshots",
		"recent_tab_archive_marks",
		"folder_git_identity_bindings",
		"api_requests",
	] as const;

	/** 单条 SQL 的占位符上限按 400 切段，避免顶到 SQLite 的变量个数限制。 */
	const SQL_PARAM_CHUNK = 400;

	function chunkedInLists(ids: string[]): { groups: string[]; params: string[] } {
		const groups: string[] = [];
		const params: string[] = [];
		for (let offset = 0; offset < ids.length; offset += SQL_PARAM_CHUNK) {
			const chunk = ids.slice(offset, offset + SQL_PARAM_CHUNK);
			groups.push(`(${chunk.map(() => "?").join(", ")})`);
			params.push(...chunk);
		}
		return { groups, params };
	}

	/**
	 * 该表指向「未导入表」的外键列 → 目标表。
	 *
	 * 由 schema 推导而不是手工维护清单：漏一张表就会在提交时炸成
	 * `FOREIGN KEY constraint failed`，这份清单以前确实漏过两次。
	 */
	function absentForeignKeyColumns(table: string): Record<string, string> {
		const absent: Record<string, string> = {};
		const rows = sqlite.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
			from: string;
			table: string;
		}>;
		for (const fk of rows) {
			if (!(IMPORTED_TABLES as readonly string[]).includes(fk.table)) absent[fk.from] = fk.table;
		}
		return absent;
	}

	/** 列值表达式：被引用行存在则保留原值，否则置 NULL（NULL 本身也走 ELSE）。 */
	function columnValue(name: string, absentFks?: Record<string, string>): string {
		const referencedTable = absentFks?.[name];
		return referencedTable
			? `CASE WHEN "${name}" IN (SELECT id FROM main."${referencedTable}") THEN "${name}" ELSE NULL END`
			: `"${name}"`;
	}

	/**
	 * 提交前自检：只处理**本次新增**的行（rowid 高于导入前的最大值）。
	 *
	 * 目标库可能本来就存在历史悬空引用，那不是这次导入造成的，绝不能顺手改掉。新增行里
	 * 仍指向缺失目标的：可空列置 NULL，NOT NULL 列删行——引用目标不存在时它本身没有意义。
	 */
	function repairDanglingReferences(baselines: Map<string, number>): void {
		const pendingViolations = () =>
			IMPORTED_TABLES.flatMap((table) =>
				(
					sqlite.prepare(`PRAGMA foreign_key_check(${table})`).all() as Array<{
						rowid: number;
						parent: string;
						fkid: number;
					}>
				)
					.filter((row) => row.rowid > (baselines.get(table) ?? 0))
					.map((row) => ({ ...row, table })),
			);

		for (let round = 0; round < 3; round += 1) {
			const violations = pendingViolations();
			if (violations.length === 0) return;

			let repaired = 0;
			for (const violation of violations) {
				const fks = sqlite.prepare(`PRAGMA foreign_key_list(${violation.table})`).all() as Array<{
					id: number;
					from: string;
				}>;
				const column = fks.find((fk) => fk.id === violation.fkid)?.from;
				if (!column) continue;
				// These are part of the promised history, not optional cross-instance metadata.
				if (
					violation.table === "narrator_message_refs" ||
					violation.table === "narrator_messages" ||
					violation.table === "narrator_blocks" ||
					violation.table === "narrator_tool_calls" ||
					column === "fork_message_id" ||
					column === "refs_inherited_from"
				)
					incompleteHistory();
				try {
					repaired += changesOf(
						sqlite.run(`UPDATE main.${violation.table} SET "${column}" = NULL WHERE rowid = ?`, [
							violation.rowid,
						]),
					);
				} catch {
					repaired += changesOf(
						sqlite.run(`DELETE FROM main.${violation.table} WHERE rowid = ?`, [violation.rowid]),
					);
				}
			}
			logger.warn("Import repaired dangling references", {
				tables: [...new Set(violations.map((v) => `${v.table}->${v.parent}`))].slice(0, 20),
				count: violations.length,
				repaired,
			});
			if (repaired === 0) break;
		}

		const remaining = pendingViolations();
		if (remaining.length === 0) return;
		logger.error("Import has unresolvable dangling references", {
			details: [...new Set(remaining.map((v) => `${v.table}->${v.parent}`))].slice(0, 20),
		});
		throw new AppError("Import failed: unresolvable foreign key references (see server log)", 400);
	}

	/**
	 * Team rows are not exported (they record this machine's git branches and worktrees), so an
	 * imported coordinator arrives without its team. A session is a team coordinator exactly when a
	 * local `project_teams` row says so: strip the `team` trait from incoming sessions without one,
	 * and keep it on a local coordinator that an overwrite would otherwise strip. Set-based and
	 * limited to the incoming ids, in the import transaction.
	 */
	function reconcileImportedTeamTraits(incoming: string): void {
		const hasTeamTrait = `EXISTS (SELECT 1 FROM json_each(main.narrators.traits) WHERE value = 'team')`;
		const hasTeamRow = `EXISTS (SELECT 1 FROM main.project_teams WHERE narrator_id = main.narrators.id)`;
		const stripped = changesOf(
			sqlite.run(
				`UPDATE main.narrators
				 SET traits = (SELECT json_group_array(value) FROM json_each(main.narrators.traits)
				               WHERE value <> 'team')
				 WHERE id IN (${incoming}) AND json_valid(traits) AND ${hasTeamTrait} AND NOT ${hasTeamRow}`,
			),
		);
		const kept = changesOf(
			sqlite.run(
				`UPDATE main.narrators SET traits = json_insert(traits, '$[#]', 'team')
				 WHERE id IN (${incoming}) AND json_valid(traits) AND NOT ${hasTeamTrait} AND ${hasTeamRow}`,
			),
		);
		if (stripped + kept > 0)
			logger.info("Import reconciled team coordinator traits", { stripped, kept });
	}

	/**
	 * Folder picks are personal: the two foreign keys alone do not prove that the picked
	 * identity belongs to the binding's user. Drop only newly imported mismatches; existing
	 * local rows are not this import's responsibility. Missing identities are rejected by the
	 * same ownership check; any other dangling references are repaired in this transaction.
	 */
	function removeInvalidFolderIdentityBindings(baseline: number): void {
		const removed = changesOf(
			sqlite.run(
				`DELETE FROM main.folder_git_identity_bindings
				 WHERE rowid > ?
				   AND NOT EXISTS (
				     SELECT 1 FROM main.user_git_identities
				     WHERE user_git_identities.id = folder_git_identity_bindings.identity_id
				       AND user_git_identities.user_id = folder_git_identity_bindings.user_id
				   )`,
				[baseline],
			),
		);
		if (removed > 0) {
			logger.warn("Import skipped folder bindings with missing or cross-user identities", {
				removed,
			});
		}
	}

	/**
	 * 解决 `handle_fold` 唯一冲突：入站会话与本地会话同名时给它换一个后缀。
	 *
	 * 这是跨实例导入最常见的失败点——两个实例里同一个用户用了同名 handle。
	 * `INSERT OR IGNORE` 会静默跳过整个会话，它的消息/引用/请求随后全部悬空，
	 * 提交时表现为一句莫名的 `FOREIGN KEY constraint failed`。改名后数据一条不丢。
	 *
	 * @returns 被改名的 `会话 id → 新 handle`
	 */
	function dedupeIncomingHandles(attachName: string, ids: string[]): Map<string, string> {
		const renamed = new Map<string, string>();
		if (!ids.length || !tableColumns(attachName, "narrators").includes("handle_fold"))
			return renamed;
		const taken = new Map(
			(
				sqlite
					.prepare(`SELECT id, handle_fold FROM main.narrators WHERE handle_fold IS NOT NULL`)
					.all() as Array<{ id: string; handle_fold: string }>
			).map((row) => [row.handle_fold, row.id]),
		);
		for (const id of ids) {
			const row = sqlite
				.prepare(`SELECT handle, handle_fold FROM ${attachName}.narrators WHERE id = ?`)
				.get(id) as { handle: string | null; handle_fold: string | null } | undefined;
			const fold = row?.handle_fold ?? null;
			if (!fold) continue;
			if (!taken.has(fold) || taken.get(fold) === id) {
				taken.set(fold, id);
				continue;
			}
			const base = Array.from(row?.handle?.trim() || fold);
			for (let suffix = 2; suffix < 500; suffix += 1) {
				const ending = `-${suffix}`;
				const candidate = base.slice(0, MAX_HANDLE_LENGTH - ending.length).join("") + ending;
				const candidateFold = foldHandle(candidate);
				if (taken.has(candidateFold) && taken.get(candidateFold) !== id) continue;
				sqlite.run(`UPDATE ${attachName}.narrators SET handle = ?, handle_fold = ? WHERE id = ?`, [
					candidate,
					candidateFold,
					id,
				]);
				taken.set(candidateFold, id);
				renamed.set(id, candidate);
				break;
			}
		}
		return renamed;
	}

	/**
	 * 以「两库列交集」把快照表整体追加进主库（`INSERT OR IGNORE`）。
	 * 用交集而不是 `SELECT *`：快照与当前库可能因迁移进度不同而列数不一致。
	 */
	function copyTable(
		attachName: string,
		table: string,
		options?: {
			where?: { column: string; value: string };
			/** 按 `ABSENT_TARGET_FKS` 把指向未导入表的列置 NULL。 */
			nullAbsentFks?: boolean;
			/** 这些会话没能落库，它们的子行必须一起跳过，否则留下悬空引用。 */
			excludeNarrators?: string[];
			/** 无论目标库有没有对应行都置 NULL 的列（会话整类未导入时用）。 */
			forceNull?: string[];
			/** Worker-built SQL only. Never take expressions or table names from the archive. */
			sourceTable?: string;
			filter?: string;
			values?: Record<string, string>;
		},
	): number {
		const source = options?.sourceTable ?? table;
		const target = new Set(tableColumns("main", table));
		const shared = tableColumns(attachName, source).filter((name) => target.has(name));
		for (const name of Object.keys(options?.values ?? {})) {
			if (target.has(name) && !shared.includes(name)) shared.push(name);
		}
		if (shared.length === 0) return 0;
		const cols = shared.map((name) => `"${name}"`).join(", ");
		const absentFks = options?.nullAbsentFks ? absentForeignKeyColumns(table) : undefined;
		const forcedNull = new Set(options?.forceNull ?? []);
		const select = shared
			.map(
				(name) =>
					options?.values?.[name] ?? (forcedNull.has(name) ? "NULL" : columnValue(name, absentFks)),
			)
			.join(", ");
		const where = options?.where;
		const excluded = options?.excludeNarrators ?? [];
		const filters: string[] = [];
		const params: string[] = [];
		if (where) {
			filters.push(`"${where.column}" = ?`);
			params.push(where.value);
		}
		if (excluded.length > 0 && shared.includes("narrator_id")) {
			const { groups, params: chunkParams } = chunkedInLists(excluded);
			const absent = groups.map((group) => `narrator_id NOT IN ${group}`).join(" AND ");
			filters.push(`(narrator_id IS NULL OR (${absent}))`);
			params.push(...chunkParams);
		}
		if (options?.filter) filters.push(options.filter);
		const clause = filters.length > 0 ? ` WHERE ${filters.join(" AND ")}` : "";
		return changesOf(
			sqlite.run(
				`INSERT OR IGNORE INTO main.${table} (${cols}) SELECT ${select} FROM ${attachName}.${source} AS src${clause}`,
				params,
			),
		);
	}

	function incompleteHistory(): never {
		throw new AppError(
			"Cannot restore all session history dependencies. Check the archive and parent sessions before retrying.",
			409,
			"IMPORT_HISTORY_INCOMPLETE",
		);
	}

	function historyConflict(): never {
		throw new AppError(
			"Session histories have conflicting message positions. Skip the conflicting session or restore into an empty instance.",
			409,
			"IMPORT_HISTORY_CONFLICT",
		);
	}

	// A skipped parent may have an older or unrelated local prefix. Materialize the source
	// window into the accepted fork, never into that parent. Mirror narrator-refs-backfill:
	// shrinking upper bounds, no segment-hidden refs, no inherited delivery receipts.
	function materializeSkippedPrefixes(accepted: string, owners: string, refs: string): void {
		if (
			sqlite
				.prepare(`SELECT 1 FROM main.narrators WHERE id IN (${accepted}) AND (
			(refs_inherited_from IS NULL) <> (refs_backfill_cursor IS NULL) OR
			(refs_backfill_cursor IS NOT NULL AND (typeof(refs_backfill_cursor) <> 'integer' OR refs_backfill_cursor < 0))) LIMIT 1`)
				.get()
		)
			incompleteHistory();
		const roots = `SELECT id, refs_inherited_from, refs_backfill_cursor FROM main.narrators
			WHERE id IN (${accepted}) AND refs_inherited_from NOT IN (${accepted})`;
		if (!sqlite.prepare(`SELECT 1 FROM (${roots}) LIMIT 1`).get()) return;
		const lineage = `temp.${attachName}_lineage`;
		sqlite.run(`CREATE TEMP TABLE ${lineage} AS WITH RECURSIVE path(child, parent, ceiling, depth) AS (
			SELECT *, 1 FROM (${roots})
			UNION ALL SELECT p.child, n.refs_inherited_from, MIN(p.ceiling, n.refs_backfill_cursor), p.depth + 1
			FROM path p JOIN ${attachName}.narrators n ON n.id = p.parent
			WHERE n.refs_inherited_from IS NOT NULL AND p.depth <= 32
		) SELECT * FROM path`);
		if (
			sqlite
				.prepare(`SELECT 1 FROM ${lineage} WHERE depth > 32 OR typeof(ceiling) <> 'integer'
			OR ceiling < 0 OR parent NOT IN (SELECT id FROM ${owners}) LIMIT 1`)
				.get()
		)
			incompleteHistory();
		const source = `${attachName}.narrator_message_refs`;
		const columns = tableColumns(attachName, "narrator_message_refs");
		if (!columns.length) incompleteHistory();
		// Avoid unbounded fan-out if many forks share a long prefix.
		const limit = 100_000;
		const copied = sqlite.run(
			`INSERT INTO temp.${refs} (id, narrator_id, message_id, seq, is_compact)
			SELECT ? || '_' || ROW_NUMBER() OVER (), p.child, r.message_id, r.seq,
			${columns.includes("is_compact") ? "r.is_compact" : "0"}
			FROM ${lineage} p JOIN ${source} r ON r.narrator_id = p.parent AND r.seq < p.ceiling
			${columns.includes("segment_compact_id") ? "WHERE r.segment_compact_id IS NULL" : ""}
			LIMIT ${limit + 1}`,
			[generateId()],
		);
		if (copied.changes > limit) incompleteHistory();
		sqlite.run(`UPDATE main.narrators SET refs_inherited_from = NULL, refs_backfill_cursor = NULL
			WHERE id IN (SELECT child FROM ${lineage})`);
		sqlite.run(`DROP TABLE ${lineage}`);
	}

	/** Keep history planning on the import worker. Temp tables contain keys, never bodies. */
	function copyHistory(touchedIds: string[], skippedByChoice: string[], refBaseline: number): void {
		if (touchedIds.length === 0) return;
		const owners = `temp.${attachName}_owners`;
		const accepted = `SELECT id FROM ${owners} WHERE accepted`;
		const authorized = `SELECT id FROM ${owners}`;
		const refs = `${attachName}_refs`;
		const plan = `temp.${attachName}_messages`;
		const source = `${attachName}.narrator_messages`;
		const exists = (query: string) => !!sqlite.prepare(`SELECT 1 FROM ${query} LIMIT 1`).get();
		sqlite.run(`CREATE TEMP TABLE ${owners} (id TEXT PRIMARY KEY, accepted INTEGER)`);
		sqlite.run(
			`INSERT INTO ${owners} SELECT value, 1 FROM json_each(?) UNION ALL SELECT value, 0 FROM json_each(?)`,
			[JSON.stringify(touchedIds), JSON.stringify(skippedByChoice)],
		);
		// Use the destination columns/defaults for old archives, add materialized refs separately.
		const columns = tableColumns(attachName, "narrator_message_refs");
		sqlite.run(`CREATE TEMP TABLE ${refs} (id TEXT, narrator_id TEXT, message_id TEXT, seq INTEGER,
			is_compact INTEGER DEFAULT 0, segment_compact_id TEXT, injection_consumed_at INTEGER)`);
		if (columns.length) {
			const shared = tableColumns("temp", refs)
				.filter((c) => columns.includes(c))
				.join(", ");
			sqlite.run(`INSERT INTO temp.${refs} (${shared}) SELECT ${shared} FROM ${attachName}.narrator_message_refs
				WHERE narrator_id IN (${accepted})`);
		}
		materializeSkippedPrefixes(accepted, owners, refs);
		if (exists(`temp.${refs} WHERE id IS NULL OR message_id IS NULL OR typeof(seq) <> 'integer'`))
			incompleteHistory();

		// Owner and reader are independent. Shared, missing bodies move to ONE accepted holder;
		// inserting with the skipped owner would mutate it through history revision triggers.
		// Protect existing skipped bodies (also when referenced by more than one session).
		sqlite.run(
			`CREATE TEMP TABLE ${plan} (id TEXT PRIMARY KEY, owner TEXT, holder TEXT, protected INTEGER)`,
		);
		sqlite.run(`INSERT INTO ${plan}
			SELECT m.id, m.narrator_id, CASE WHEN m.narrator_id IN (${accepted}) THEN m.narrator_id ELSE r.holder END,
			 old.id IS NOT NULL AND (old.narrator_id NOT IN (${accepted}) OR m.narrator_id NOT IN (${accepted}) OR EXISTS (
				SELECT 1 FROM main.narrator_message_refs h WHERE h.message_id = m.id AND h.narrator_id NOT IN (${accepted})))
			FROM ${source} m LEFT JOIN (
				SELECT message_id, MIN(narrator_id) holder FROM (
					SELECT message_id, narrator_id FROM temp.${refs}
					UNION ALL SELECT fork_message_id, id FROM main.narrators WHERE id IN (${accepted}) AND fork_message_id IS NOT NULL
				) GROUP BY message_id
			) r ON r.message_id = m.id LEFT JOIN main.narrator_messages old ON old.id = m.id
			WHERE r.holder IS NOT NULL OR m.narrator_id IN (${accepted})`);
		const planned = `SELECT id FROM ${plan}`;
		const writable = `${planned} WHERE NOT protected`;
		if (
			exists(`${plan} p LEFT JOIN main.narrator_messages old ON old.id = p.id
			WHERE p.owner NOT IN (${authorized}) OR p.owner IS NULL OR old.narrator_id NOT IN (${authorized})`) ||
			exists(`temp.${refs} WHERE message_id NOT IN (${planned})`) ||
			exists(
				`main.narrators WHERE id IN (${accepted}) AND fork_message_id IS NOT NULL AND fork_message_id NOT IN (${planned})`,
			)
		)
			incompleteHistory();
		const messageColumns = tableColumns(attachName, "narrator_messages");
		const author = messageColumns.includes("author_narrator_id")
			? "src.author_narrator_id"
			: "NULL";
		if (
			exists(`${source} src JOIN ${plan} p ON p.id = src.id JOIN main.narrator_messages old ON old.id = p.id
			WHERE p.protected AND (old.role IS NOT src.role OR old.content_json IS NOT src.content_json OR
			COALESCE(old.author_narrator_id, old.narrator_id) IS NOT COALESCE(${author}, src.narrator_id))`)
		)
			incompleteHistory();
		copyTable(attachName, "narrator_messages", {
			nullAbsentFks: true,
			filter: `src.id IN (${writable})`,
			values: {
				narrator_id: `(SELECT holder FROM ${plan} WHERE id = src.id)`,
				author_narrator_id: `CASE WHEN src.narrator_id IN (${accepted}) THEN ${author} ELSE COALESCE(${author}, src.narrator_id) END`,
			},
		});
		if (exists(`${plan} p LEFT JOIN main.narrator_messages m ON m.id = p.id WHERE m.id IS NULL`))
			incompleteHistory();

		// Insert tools before blocks: an insert trigger reopens an existing bound block.
		const tools = tableColumns(attachName, "narrator_tool_calls");
		if (tools.length) {
			const origin = tools.includes("execution_origin_tool_call_id")
				? "src.execution_origin_tool_call_id"
				: "NULL";
			if (
				exists(`${attachName}.narrator_tool_calls t JOIN ${plan} p ON t.message_id = p.id
				WHERE t.narrator_id NOT IN (${authorized}) OR t.narrator_id IS NULL`)
			)
				incompleteHistory();
			// An existing bound block belongs to the same envelope or the tool INSERT
			// trigger could reopen a completely unrelated (possibly skipped) message.
			if (
				tools.includes("block_id") &&
				exists(`${attachName}.narrator_tool_calls t
				JOIN ${plan} p ON p.id = t.message_id JOIN main.narrator_blocks b ON b.id = t.block_id
				WHERE b.message_id IS NOT t.message_id`)
			)
				incompleteHistory();
			copyTable(attachName, "narrator_tool_calls", {
				nullAbsentFks: true,
				filter: `src.message_id IN (${writable})`,
				values: {
					narrator_id: `CASE WHEN src.narrator_id IN (${accepted}) THEN src.narrator_id ELSE (SELECT holder FROM ${plan} WHERE id = src.message_id) END`,
					// A transferred tool is history, not authority to execute a parent attempt.
					execution_origin_tool_call_id: `CASE WHEN src.narrator_id IN (${accepted}) THEN ${origin} ELSE COALESCE(${origin}, src.id) END`,
				},
			});
		}
		copyTable(attachName, "narrator_blocks", { filter: `src.message_id IN (${writable})` });
		for (const table of ["narrator_blocks", "narrator_tool_calls"]) {
			const fields = tableColumns(attachName, table);
			if (!fields.length) continue;
			// A skipped owner may have additional local rows that were not visible in
			// this archive. Never expose them by reusing its message for another fork.
			if (
				exists(`${plan} WHERE protected`) &&
				exists(`${plan} p JOIN main.${table} d ON p.id = d.message_id
				WHERE p.protected AND (d.id, d.message_id) NOT IN (SELECT id, message_id FROM ${attachName}.${table}
				WHERE id IS NOT NULL AND message_id IS NOT NULL)`)
			)
				incompleteHistory();
			const identity =
				table === "narrator_blocks"
					? ["ordinal", "kind", "subtype", "wire_id", "model_text", "payload"]
					: ["tool_use_id", "block_id", "tool_name", "input_json", "output_json", "status"];
			const mismatch = identity
				.filter((c) => fields.includes(c))
				.map((c) => `d.${c} IS NOT s.${c}`);
			if (
				exists(`${attachName}.${table} s JOIN ${plan} p ON p.id = s.message_id
				LEFT JOIN main.${table} d ON d.id = s.id WHERE d.message_id IS NOT s.message_id
				OR (p.protected AND (${mismatch.join(" OR ") || "0"}))`)
			)
				incompleteHistory();
		}
		// Empty assistant envelopes legitimately split into zero rows. Nonempty rows-only
		// bodies must retain their entire advertised byte count, not just one surviving block.
		if (
			exists(`${plan} p JOIN main.narrator_messages m ON m.id = p.id WHERE m.body_rows_only = 1 AND (
				(m.role <> 'assistant' AND NOT EXISTS (SELECT 1 FROM main.narrator_blocks b WHERE b.message_id = p.id)) OR
				(m.body_bytes > 0 AND m.body_bytes IS NOT (SELECT SUM(byte_size) FROM main.narrator_blocks b WHERE b.message_id = p.id)))`) ||
			// Attempt revisions are bumped by the destination's INSERT trigger. Compare
			// the immutable ID plus separator, not the revision or a global wire ID.
			exists(`${plan} p JOIN main.narrator_blocks b ON b.message_id = p.id
			WHERE b.kind = 'tool' AND b.ledger_revision IS NOT NULL AND NOT EXISTS (
				SELECT 1 FROM main.narrator_tool_calls t WHERE t.message_id = b.message_id
				AND t.tool_use_id = b.wire_id AND substr(b.ledger_revision, 1, length(t.id)+1) = t.id || ':')`)
		)
			incompleteHistory();

		// Preserve identical (session, message) refs across restores, even if ref IDs differ.
		// Never renumber an ambiguous merge: compact and inherited boundaries also use seq.
		copyTable("temp", "narrator_message_refs", { sourceTable: refs });
		// Do not reject an idempotent overwrite solely because a historical tie was
		// already present. Check the positions added by this transaction, not old pairs.
		if (
			exists(`temp.${refs} i LEFT JOIN main.narrator_message_refs d
				ON d.narrator_id = i.narrator_id AND d.message_id = i.message_id WHERE d.seq IS NOT i.seq`) ||
			sqlite
				.prepare(`SELECT 1 FROM main.narrator_message_refs i WHERE i.rowid > ? AND EXISTS (
				SELECT 1 FROM main.narrator_message_refs r WHERE r.narrator_id = i.narrator_id
				AND r.seq = i.seq AND r.message_id <> i.message_id) LIMIT 1`)
				.get(refBaseline)
		)
			historyConflict();
		sqlite.run(`UPDATE main.narrators SET next_seq = MAX(next_seq, COALESCE((SELECT MAX(r.seq) + 1
			FROM main.narrator_message_refs r WHERE r.narrator_id = main.narrators.id), 0)) WHERE id IN (${accepted})`);
		reconcileImportedTeamTraits(accepted);
		for (const table of [owners, `temp.${refs}`, plan]) sqlite.run(`DROP TABLE ${table}`);
	}

	/** Hard import budgets, separate from the much smaller topology display budgets. */
	const MAX_COMMUNICATION_IMPORT_NODES = 10_000;
	const MAX_COMMUNICATION_IMPORT_PEERS = 20_000;

	function invalidCommunicationImport(): never {
		throw new AppError(
			"Import contains an invalid communication forest (cycle, missing node, version or depth)",
			400,
			"IMPORT_COMMUNICATION_INVALID",
		);
	}

	function resolveCommunicationImportPrincipal(
		userId: string | undefined,
	): NarratorPrincipal | null {
		if (!userId) return null;
		const user = sqlite.prepare("SELECT id, role FROM users WHERE id = ? LIMIT 1").get(userId) as {
			id: string;
			role: string;
		} | null;
		return user ? { userId: user.id, isAdmin: user.role === "admin" } : null;
	}

	/**
	 * Runs on the same connection and inside the session import transaction. Only successfully
	 * imported sessions are mapped: a coincidentally existing/skipped target id is NOT an endpoint.
	 * Existing nodes are insert-only, including explicit NULL splits. Old archives create roots,
	 * never reconstructing a relationship from historical parent/controller/ACL columns.
	 */
	function restoreImportedCommunication(
		attachName: string,
		excludedNarrators: string[],
		principal: NarratorPrincipal | null,
	): CommunicationImportResult {
		const report = emptyCommunicationImportResult();
		const mapping = `${attachName}_communication_map`;
		const candidates = `${attachName}_communication_peers`;
		const count = (from: string, where = "1 = 1") =>
			Number(
				(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where}`).get() as { n: number })
					.n,
			);
		const enforceBudget = (from: string, limit: number) => {
			if (count(`(SELECT 1 FROM ${from} LIMIT ${limit + 1})`) > limit) {
				throw new AppError(
					"Communication import exceeds the bounded node or peer budget",
					413,
					"IMPORT_COMMUNICATION_TOO_LARGE",
				);
			}
		};

		sqlite.run(`CREATE TEMP TABLE ${mapping} (
			narrator_id TEXT PRIMARY KEY, new_node INTEGER NOT NULL,
			can_write INTEGER NOT NULL DEFAULT 0, source_node INTEGER NOT NULL DEFAULT 0
		)`);
		try {
			const { groups, params } = chunkedInLists(excludedNarrators);
			const excluded = groups.map((group) => `i.id NOT IN ${group}`).join(" AND ");
			sqlite.run(
				`INSERT OR IGNORE INTO temp.${mapping} (narrator_id, new_node)
				 SELECT DISTINCT i.id, NOT EXISTS (SELECT 1 FROM main.narrator_communication_nodes n WHERE n.narrator_id = i.id)
				 FROM ${attachName}.narrators i JOIN main.narrators n ON n.id = i.id
				 ${excluded ? `WHERE ${excluded}` : ""} LIMIT ${MAX_COMMUNICATION_IMPORT_NODES + 1}`,
				params,
			);
			enforceBudget(`temp.${mapping}`, MAX_COMMUNICATION_IMPORT_NODES);

			if (principal) {
				const writable = communicationWritePredicate("n", principal);
				sqlite.run(
					`UPDATE temp.${mapping} SET can_write = EXISTS (
					 SELECT 1 FROM main.narrators n WHERE n.id = ${mapping}.narrator_id AND (${writable.sql})
					)`,
					writable.params,
				);
			}

			const nodeColumns = tableColumns(attachName, "narrator_communication_nodes");
			const hasNodes = nodeColumns.length > 0;
			if (hasNodes) {
				if (!nodeColumns.includes("narrator_id") || !nodeColumns.includes("parent_narrator_id")) {
					invalidCommunicationImport();
				}
				enforceBudget(`${attachName}.narrator_communication_nodes`, MAX_COMMUNICATION_IMPORT_NODES);
				sqlite.run(`UPDATE temp.${mapping} SET source_node = 1 WHERE narrator_id IN (
				 SELECT narrator_id FROM ${attachName}.narrator_communication_nodes)`);
			}
			const original = nodeColumns.includes("original_parent_narrator_id")
				? "i.original_parent_narrator_id"
				: "NULL";
			const version = nodeColumns.includes("version") ? "i.version" : "1";
			if (
				hasNodes &&
				sqlite
					.prepare(`SELECT 1 FROM ${attachName}.narrator_communication_nodes i
					 JOIN temp.${mapping} m ON m.narrator_id = i.narrator_id AND m.new_node = 1
					 GROUP BY i.narrator_id HAVING COUNT(*) > 1 OR
					 MAX(typeof(${version}) <> 'integer' OR ${version} < 1 OR
					 (i.parent_narrator_id IS NOT NULL AND typeof(i.parent_narrator_id) <> 'text') OR
					 (${original} IS NOT NULL AND typeof(${original}) <> 'text') OR
					 i.parent_narrator_id = i.narrator_id OR ${original} = i.narrator_id) = 1 LIMIT 1`)
					.get()
			) {
				invalidCommunicationImport();
			}

			report.nodesPreserved = count(`temp.${mapping}`, "new_node = 0");
			const source = hasNodes
				? `LEFT JOIN ${attachName}.narrator_communication_nodes i ON i.narrator_id = m.narrator_id
				 LEFT JOIN temp.${mapping} p ON p.narrator_id = i.parent_narrator_id
				 LEFT JOIN temp.${mapping} o ON o.narrator_id = ${original}`
				: "";
			if (hasNodes) {
				report.parentsDetachedMissingEndpoints = count(
					`temp.${mapping} m ${source}`,
					"m.new_node = 1 AND i.parent_narrator_id IS NOT NULL AND (p.narrator_id IS NULL OR p.source_node = 0)",
				);
				report.parentsDetachedUnauthorized = count(
					`temp.${mapping} m ${source}`,
					"m.new_node = 1 AND p.source_node = 1 AND NOT (m.can_write AND p.can_write)",
				);
			}
			report.nodesInserted = changesOf(
				sqlite.run(`INSERT INTO main.narrator_communication_nodes
				 (narrator_id, parent_narrator_id, original_parent_narrator_id, version)
				 SELECT m.narrator_id,
				 ${hasNodes ? "CASE WHEN m.can_write AND p.can_write AND p.source_node THEN i.parent_narrator_id ELSE NULL END" : "NULL"},
				 ${hasNodes ? `CASE WHEN m.can_write AND o.can_write THEN ${original} ELSE NULL END` : "NULL"},
				 ${hasNodes ? `COALESCE(${version}, 1)` : "1"}
				 FROM temp.${mapping} m ${source} WHERE m.new_node = 1`),
			);

			// At most sixteen indexed ancestor steps per new node. Cycles, broken retained
			// ancestor chains and a seventeenth node all fail the whole session transaction.
			if (
				sqlite
					.prepare(`WITH RECURSIVE paths(id, parent, depth) AS (
					 SELECT n.narrator_id, n.parent_narrator_id, 1
					 FROM main.narrator_communication_nodes n JOIN temp.${mapping} m
					 ON m.narrator_id = n.narrator_id WHERE m.new_node = 1
					 UNION ALL SELECT n.narrator_id, n.parent_narrator_id, p.depth + 1
					 FROM paths p JOIN main.narrator_communication_nodes n ON n.narrator_id = p.parent
					 WHERE p.depth < ${COMMUNICATION_LIMITS.maxDepth}
				 ) SELECT 1 FROM paths p WHERE p.parent IS NOT NULL AND (
					 p.depth >= ${COMMUNICATION_LIMITS.maxDepth} OR NOT EXISTS (
					 SELECT 1 FROM main.narrator_communication_nodes n WHERE n.narrator_id = p.parent)) LIMIT 1`)
					.get()
			) {
				invalidCommunicationImport();
			}

			const peerColumns = tableColumns(attachName, "narrator_communication_peers");
			if (peerColumns.length === 0) return report;
			const peerTable = `${attachName}.narrator_communication_peers`;
			enforceBudget(peerTable, MAX_COMMUNICATION_IMPORT_PEERS);
			const total = count(peerTable);
			if (
				!["endpoint_lo", "endpoint_hi", "source", "created_at"].every((c) =>
					peerColumns.includes(c),
				)
			) {
				report.peersSkipped = report.peersInvalid = total;
				return report;
			}
			const optional = (name: string) => (peerColumns.includes(name) ? `i.${name}` : "NULL");
			// The archive can even define a column named rowid; use a local, numeric ordinal.
			sqlite.run(`CREATE TEMP TABLE ${candidates} AS SELECT ROW_NUMBER() OVER () AS local_ordinal,
			 i.endpoint_lo, i.endpoint_hi, i.source, i.created_at,
			 ${optional("admission_id")} AS admission_id, ${optional("message_id")} AS message_id,
			 CASE WHEN typeof(i.endpoint_lo) <> 'text' OR typeof(i.endpoint_hi) <> 'text'
			 OR i.endpoint_lo >= i.endpoint_hi OR i.source NOT IN ('manual', 'admission')
			 OR i.source IS NULL OR typeof(i.created_at) <> 'text' THEN 'invalid'
			 WHEN lo.narrator_id IS NULL OR hi.narrator_id IS NULL THEN 'missing'
			 WHEN NOT (lo.can_write AND hi.can_write) THEN 'unauthorized' ELSE 'eligible' END AS reason
			 FROM ${peerTable} i
			 LEFT JOIN temp.${mapping} lo ON lo.narrator_id = i.endpoint_lo
			 LEFT JOIN temp.${mapping} hi ON hi.narrator_id = i.endpoint_hi`);
			report.peersMissingEndpoints = count(`temp.${candidates}`, "reason = 'missing'");
			report.peersUnauthorized = count(`temp.${candidates}`, "reason = 'unauthorized'");
			report.peersInvalid = count(`temp.${candidates}`, "reason = 'invalid'");
			report.peersRestored = changesOf(
				sqlite.run(
					`INSERT OR IGNORE INTO main.narrator_communication_peers
					 (id, endpoint_lo, endpoint_hi, created_by, source, admission_id, message_id, created_at)
					 SELECT ? || '_' || local_ordinal, endpoint_lo, endpoint_hi, ?, source, admission_id, message_id, created_at
					 FROM temp.${candidates} WHERE reason = 'eligible'`,
					// Never reuse a source relation ID for an imported peer.
					[generateId(), principal?.userId ?? null],
				),
			);
			report.peersAlreadyPresent =
				count(`temp.${candidates}`, "reason = 'eligible'") - report.peersRestored;
			report.peersSkipped = total - report.peersRestored;
			return report;
		} finally {
			sqlite.run(`DROP TABLE IF EXISTS temp.${candidates}`);
			sqlite.run(`DROP TABLE temp.${mapping}`);
		}
	}
	function rewritePrefixedModelKey(value: string, remaps: Map<string, string>): string {
		if (value.startsWith("__agg__:")) {
			const rest = value.slice("__agg__:".length);
			const colon = rest.indexOf(":");
			if (colon < 0) return value;
			const next = remaps.get(rest.slice(0, colon));
			if (!next) return value;
			return `__agg__:${next}:${rest.slice(colon + 1)}`;
		}
		const colon = value.indexOf(":");
		if (colon < 0) return value;
		const next = remaps.get(value.slice(0, colon));
		if (!next) return value;
		return `${next}:${value.slice(colon + 1)}`;
	}
	/** Session columns that hold a model value (`<prefix>:<model>`, `__agg__:<prefix>:<model>`, …). */
	const NARRATOR_MODEL_COLUMNS = ["model", "pending_model_restore"] as const;

	/**
	 * Point imported sessions at the providers' new prefixes.
	 *
	 * A provider that came in renamed (`openai` → `openai-2`) leaves the sessions that used it
	 * naming the local `openai`, which is a different service. Only the rows this import wrote
	 * are touched. Each value is rewritten once with the same rule as the model settings, so a
	 * chain of renames (`a` → `a-2` while `a-2` → `a-3`) cannot apply twice. Reads only the two
	 * short model columns of the imported sessions.
	 */
	function remapImportedNarratorModels(ids: readonly string[], remaps: Map<string, string>): void {
		if (remaps.size === 0 || ids.length === 0) return;
		const present = tableColumns("main", "narrators");
		const columns = NARRATOR_MODEL_COLUMNS.filter((column) => present.includes(column));
		if (columns.length === 0) return;
		const select = sqlite.prepare(
			`SELECT id, ${columns.map((column) => `"${column}"`).join(", ")}
			 FROM main.narrators WHERE id IN (SELECT value FROM json_each(?))`,
		);
		const updates = columns.map((column) =>
			sqlite.prepare(`UPDATE main.narrators SET "${column}" = ? WHERE id = ?`),
		);
		const rows = select.all(JSON.stringify(ids)) as Array<Record<string, string | null>>;
		for (const row of rows) {
			columns.forEach((column, index) => {
				const value = row[column];
				if (!value) return;
				const next = rewritePrefixedModelKey(value, remaps);
				if (next !== value) updates[index]?.run(next, row.id as string);
			});
		}
	}
	const attachName = `imp_${randomBytes(4).toString("hex")}`;
	sqlite.run(`ATTACH DATABASE ? AS ${attachName}`, [snapshotPath]);
	try {
		// 覆盖列同样取交集（快照与主库可能列数不同）
		const incomingNarratorColumns = tableColumns(attachName, "narrators");
		const narratorColumns = tableColumns("main", "narrators").filter(
			(name) => name !== "id" && incomingNarratorColumns.includes(name),
		);
		const absentNarratorFks = absentForeignKeyColumns("narrators");
		const columnAssignments = narratorColumns
			.map((name) => {
				const value = columnValue(name, absentNarratorFks);
				const incoming = `(SELECT ${value} FROM ${attachName}.narrators WHERE id = main.narrators.id)`;
				// Imported history may be older than a local reservation or removed tail.
				return `"${name}" = ${name === "next_seq" ? `MAX(next_seq, ${incoming})` : incoming}`;
			})
			.join(", ");

		const transaction = sqlite.transaction(() => {
			const counts: ImportResult = {
				requestsInserted: 0,
				sessionsInserted: 0,
				sessionsOverwritten: 0,
				sessionsSkipped: 0,
				sessionsRejected: 0,
				providersAdded: 0,
				providersRenamed: 0,
				keysImported: 0,
				keysFailed: 0,
				communication: emptyCommunicationImportResult(),
			};
			// 批内互相引用（会话父子、消息↔引用）无法靠行序满足，统一延到提交时校验：
			// 提交仍失败就整批回滚，主库不会被改坏。
			sqlite.run("PRAGMA defer_foreign_keys = ON");

			const include = { ...ALL_DATA_KINDS, ...options.include };

			// 1) 会话：先解决 handle 重名。`INSERT OR IGNORE` 遇到 `idx_narrators_handle_fold`
			//    冲突会静默跳过整个会话，它的消息/引用/请求随后全部悬空——跨实例导入时两个
			//    实例里的同名 handle 极常见，改名后数据一条不丢。
			const incomingIds = include.sessions
				? (
						sqlite.prepare(`SELECT id FROM ${attachName}.narrators`).all() as Array<{ id: string }>
					).map((row) => row.id)
				: [];

			// 自检只修本次新增的行：库里原有的悬空引用不是这次导入造成的，不能顺手动它们。
			const baselines = new Map<string, number>();
			for (const table of IMPORTED_TABLES) {
				const row = sqlite
					.prepare(`SELECT COALESCE(MAX(rowid), 0) AS baseline FROM main.${table}`)
					.get() as { baseline: number };
				baselines.set(table, Number(row.baseline));
			}

			const rejected: string[] = [];
			const skipped: string[] = [];
			const skippedByChoice: string[] = [];
			const touchedNarratorIds: string[] = [];
			const principal = include.sessions
				? resolveCommunicationImportPrincipal(options.importingUserId)
				: null;
			if (include.sessions) {
				const writable =
					principal && !principal.isAdmin ? communicationWritePredicate("n", principal) : null;
				// Evaluate all colliding rows against the original ACL; an earlier overwrite must
				// not change the ACL root used to authorize a later subagent overwrite.
				const writableBeforeImport = writable
					? new Set(
							(
								sqlite
									.prepare(`SELECT n.id FROM main.narrators n
									 WHERE n.id IN (SELECT id FROM ${attachName}.narrators) AND (${writable.sql})`)
									.all(...writable.params) as Array<{ id: string }>
							).map(({ id }) => id),
						)
					: null;
				const existing = new Set(
					(sqlite.prepare(`SELECT id FROM main.narrators`).all() as Array<{ id: string }>).map(
						(row) => row.id,
					),
				);
				const accepted = incomingIds.filter((id) => {
					if (!existing.has(id)) return true;
					const decision = options.conflictById?.[id] ?? options.conflictDefault ?? "skip";
					const authorized =
						options.importingUserId === undefined ||
						(principal && (!writableBeforeImport || writableBeforeImport.has(id)));
					if (authorized && decision === "overwrite") return true;
					if (authorized) skippedByChoice.push(id);
					skipped.push(id);
					return false;
				});
				counts.sessionsSkipped = skipped.length;
				const renamedHandles = dedupeIncomingHandles(attachName, accepted);
				if (renamedHandles.size > 0) {
					logger.info("Import renamed conflicting narrator handles", {
						count: renamedHandles.size,
						samples: [...renamedHandles].slice(0, 5),
					});
				}
				for (const id of accepted) {
					if (!existing.has(id)) {
						copyTable(attachName, "narrators", {
							where: { column: "id", value: id },
							nullAbsentFks: true,
						});
						// 仍被其它唯一约束挡住时，会话进不来，它的子行必须一起跳过。
						if (sqlite.prepare(`SELECT 1 FROM main.narrators WHERE id = ?`).get(id)) {
							counts.sessionsInserted += 1;
							touchedNarratorIds.push(id);
						} else {
							rejected.push(id);
						}
						continue;
					}
					// 覆盖只更新会话行本身：删掉本地 refs/tool_calls 会级联抹掉其它表对它们的引用，
					// 也会丢掉导出之后本地新增的历史。合并语义不删除本地数据。
					const backendBefore = (
						sqlite.prepare(`SELECT task_backend FROM main.narrators WHERE id = ?`).get(id) as
							| { task_backend: string | null }
							| undefined
					)?.task_backend;
					sqlite.run(`UPDATE main.narrators SET ${columnAssignments} WHERE id = ?`, [id]);
					// The Dynamic Spec import's state (outline P2 PR 12b2) is not exported: it relates
					// this machine's spec rows to its outline content. Kept while the incoming row keeps
					// the session's task backend (an administrator's move back stays decided); dropped
					// when it brings another one, derived again by the next attempt.
					sqlite.run(
						`DELETE FROM main.outline_spec_imports WHERE narrator_id = ?
						AND (SELECT task_backend FROM main.narrators WHERE id = ?) IS NOT ?`,
						[id, id, backendBefore ?? null],
					);
					// Workspaces are local UI state, not snapshot tables. Imported session titles
					// still invalidate any candidate generated from their previous metadata.
					sqlite.run(
						`UPDATE main.workspaces SET title_revision = title_revision + 1
						WHERE id IN (SELECT workspace_id FROM main.workspace_panels WHERE narrator_id = ?)`,
						[id],
					);
					counts.sessionsOverwritten += 1;
					touchedNarratorIds.push(id);
				}
				counts.sessionsRejected = rejected.length;
				if (rejected.length > 0) {
					logger.warn("Import skipped narrators blocked by unique constraints", {
						count: rejected.length,
						ids: rejected.slice(0, 10),
					});
				}
			}

			// 跳过或被唯一约束挡住的会话：子行和指向它的请求都不进来。
			const excludedNarrators = [...rejected, ...skipped];

			// 2) 消息、引用、工具调用、消息块：按主键追加。
			//    `body_rows_only = 1` 时正文只在块行里，漏掉块就等于丢了会话内容。
			if (include.sessions) {
				copyHistory(
					touchedNarratorIds,
					skippedByChoice,
					baselines.get("narrator_message_refs") ?? 0,
				);
				copyTable(attachName, "recent_tab_archive_marks", {
					excludeNarrators: excludedNarrators,
				});
				// A legacy archive can change a title without sending selector columns.
				// Leave all skipped rows alone, including uninitialized selectors.
				recomputeNarratorAliasSelectors(sqlite, touchedNarratorIds);
				copyTable(attachName, "folder_git_identity_bindings");
				removeInvalidFolderIdentityBindings(baselines.get("folder_git_identity_bindings") ?? 0);
				if (
					counts.sessionsInserted + counts.sessionsOverwritten > 0 &&
					tableColumns(attachName, "narrator_text_snapshots").includes("sha256")
				) {
					// Shared content store: copy complete manifests and their children without
					// parsing potentially large JSON bodies on the application thread.
					copyTable(attachName, "narrator_text_snapshots");
					// A collector may already have marked roots before this import. Renew the
					// publication grace in the SAME transaction, including reused orphan hashes;
					// INSERT OR IGNORE alone would leave their old timestamps sweepable.
					sqlite.run(
						`UPDATE main.narrator_text_snapshots SET created_at = MAX(created_at, ?)
						 WHERE sha256 IN (SELECT sha256 FROM ${attachName}.narrator_text_snapshots)`,
						[new Date().toISOString()],
					);
				}
			}

			// 3) 请求历史最后：它同时引用会话与消息，必须在两者就位后插入
			if (include.requests) {
				counts.requestsInserted = copyTable(attachName, "api_requests", {
					excludeNarrators: excludedNarrators,
					// 会话整类没有导入时，请求上的会话/消息引用必然悬空
					forceNull: include.sessions ? [] : ["narrator_id", "message_id"],
				});
			}

			// 4) 自检：只处理本次新增行，兜住无法预见的悬空引用（日志会写明表与数量）
			repairDanglingReferences(baselines);
			if (include.sessions) {
				// Map only sessions still present after FK repair, never a rejected/deleted endpoint.
				counts.communication = restoreImportedCommunication(
					attachName,
					excludedNarrators,
					principal,
				);
			}
			// 本次新增的请求计入用量日账本（按 rowid 基线，重复导入被主键跳过的行不会重复计数）
			if (include.requests)
				addImportedRequestsToUsageDaily(sqlite, baselines.get("api_requests") ?? 0);

			if (include.sessions) remapImportedNarratorModels(touchedNarratorIds, prefixRemaps);
			return counts;
		});
		return transaction();
	} finally {
		// ATTACH is retained until the worker commits or rolls back its outer transaction.
	}
}
