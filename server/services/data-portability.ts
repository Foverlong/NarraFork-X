/**
 * 数据可移植性：导出 / 导入预览 / 导入 / 清空。
 *
 * 性能取向：导出在子进程里把固定的几张表复制成 SQLite 快照，导入用 `ATTACH` + 纯 SQL 合并
 * （`INSERT OR IGNORE ... SELECT`、行值 `UPDATE`），全程不把表数据搬进 JS 再逐行写回——
 * 请求历史与消息表可能有数十万行，SQLite 引擎内部完成合并比 JSON 往返快几个数量级。
 *
 * ZIP 内容：snapshot.db（原生快照）、providers.json（配置，非表）、manifest.json。
 * 会话冲突：预览阶段用 ATTACH 联查检出重复 id，由调用方决定覆盖或跳过。
 * 覆盖时保留会话行、用导入行更新列（messages.narrator_id 为 NOT NULL，删行会失败）。
 * 清空：分项（requests / sessions / providers）与全量；调用方先校验当前用户密码。
 *
 * ⚠️ 维护约定（修改 server/db/schema.ts 时必读）：
 * - 导出 = `SNAPSHOT_TABLES` 里的表。新增需要跨机迁移的表必须加进那份清单，否则不会进 ZIP；
 * - 导入 = 只合并 `copyTable` 里显式列举的表。同一张表还要在 `applyImport` 里补 `copyTable`，
 *   否则导入会静默丢数据；
 * - 新增 NOT NULL 且无默认值的列会让旧快照导入缺列（列交集只能拷贝双方都有的列），
 *   需要补默认值或拒绝旧版本；
 * - 新增需要「清空」的数据需在 `clearData` 对应分支处理；
 * - 不导出的会话附属表（如 `outline_spec_imports`）：覆盖会话改了 task_backend 时删掉它的行，清空会话时一起清；
 * - 被吞内容排查的两张表（`outline_spec_loss_findings` / `outline_spec_loss_scans`，12c）也不导出：
 *   说的是本机 spec 修订的事（spec 表不导出），覆盖会话不动它们，清空会话时一起清；
 * - team 的四张表（`project_teams` / `team_work_items` / `team_work_item_dependencies` /
 *   `team_work_events`）不导出：它们记的是
 *   本机的 git 分支和 worktree。导入后会话的 `team` trait 以本机有没有 team 行为准
 *   （`reconcileImportedTeamTraits`）；清空会话时先删 team 表（team 行 RESTRICT 会话删除）；
 * - 改完跑 `bun test --isolate server/services/__tests__/data-portability*.test.ts`。
 * 详见 docs/DATA_PORTABILITY.md。
 */

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, type FileHandle, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, inflateRawSync } from "node:zlib";
import { getCredentialStore } from "@server/lib/credential-store";
import { BundleError, bundleCatalogError } from "@server/lib/credential-transfer/bundle";
import type { CredentialTransferData } from "@server/lib/credential-transfer/kinds";
import { AppError, catalogError } from "@server/lib/errors";
import { invalidateGitIdentityCache } from "@server/lib/git-identity";
import { logger } from "@server/lib/logger";
import { exportModelCatalogSettings, importModelCatalogSettings } from "@server/lib/model-catalog";
import { getProviderKeyStore } from "@server/lib/provider-keys";
import { getSettingsRevision, saveSettings, settings } from "@server/lib/settings";
import type { NarraForkSettings } from "@server/lib/settings/types";
import { settingsUpdateLock } from "@server/lib/settings/write-lock";
import { createGroupAllocator } from "@server/lib/sourcing/allocate-group";
import type { ServiceTemplateId } from "@server/lib/sourcing/templates";
import {
	openProviderTransferItems,
	SEALED_KEYS_ENTRY,
	sealProviderTransferItems,
	withoutKeys,
} from "@server/services/data-portability-keys";
import { resetSpecImportStateCache } from "@server/services/outline/spec-import/state";
import { invalidateTaskBackend } from "@server/services/task-source/backend";
import { forgetTeamSessions } from "@server/services/teams/team-session-memo";
import { identifyService } from "@shared/sourcing/identify";
import {
	MAX_IMPORT_BYTES,
	MAX_IMPORT_LABEL,
	MAX_SNAPSHOT_LABEL,
	MAX_SNAPSHOT_UNCOMPRESSED_BYTES,
} from "@shared/storage-transfer";
import archiver from "archiver";
import { activeDatabaseBackend, sqlite } from "../db";
import { getDbPath } from "../db/connection";
import { buildSnapshotInSubprocess } from "../db/snapshot-build";
import { SNAPSHOT_TABLES } from "../db/snapshot-protocol";
import { eventBus } from "../lib/event-bus";
import { hotSafe, hotTimer } from "../lib/hot-safe";
import { runDataImport } from "./data-import-client";
import {
	type CommunicationImportResult,
	DataImportError,
	type ImportOptions,
	type ImportResult,
	type TransferSelection,
} from "./data-import-protocol";
import { ImportStaging } from "./data-import-staging";

export type {
	CommunicationImportResult,
	ConflictDecision,
	ImportOptions,
	ImportResult,
	TransferSelection,
} from "./data-import-protocol";

/** Archives without sealed provider keys; every version of this importer reads them. */
const PLAIN_EXPORT_VERSION = 1;
/** Archives whose unified credentials are sealed in `provider-keys.sealed.json`. */
const SEALED_KEYS_EXPORT_VERSION = 3;
/** The newest version this importer reads. */
const EXPORT_VERSION = SEALED_KEYS_EXPORT_VERSION;

function requireSqliteTransfer(): void {
	if (activeDatabaseBackend !== "sqlite") {
		throw new AppError(
			"Database snapshot transfer is not supported on PostgreSQL. Provider-only exports are still available.",
			501,
			"DATA_TRANSFER_UNSUPPORTED",
		);
	}
}

/** 供应商配置里参与导出/导入的顶层字段。 */
const PROVIDER_KEYS = [
	"customApiProviders",
	"nugProviders",
	"codex",
	"tokendance",
	"commandCode",
] as const;

/**
 * 挂在 `agent` 下、但语义上属于供应商配置的字段。
 *
 * 导出包按顶层键平铺，导入/清空时再放回 `agent`，这样没有平台实例功能的版本读到的仍是
 * 同一份 providers.json 结构。
 *
 * 除实例清单外，逐模型的设置（隐藏、协议、自定义模型、上下文等元数据）也在这里：它们以
 * `<前缀>:<模型>` 为键，换一份设置就全部对不上，必须跟供应商一起搬。
 */
const AGENT_PROVIDER_KEYS = [
	"platformInstances",
	"hiddenModels",
	// Provider prefixes left out of auto:<model> routing; follows prefix renames on import.
	"autoExcludedProviders",
	"modelProtocols",
	"modelProtocolOverrides",
	"customModels",
	"modelCatalog",
] as const;

type ProviderKey = (typeof PROVIDER_KEYS)[number] | (typeof AGENT_PROVIDER_KEYS)[number];
const transferGroupKey = (templateId: ServiceTemplateId, groupId: string) =>
	`${templateId}:${groupId}`;
type ClearTarget = "requests" | "sessions" | "providers" | "all";

interface ImportPreview {
	token: string;
	snapshotPath: string;
	createdAt: number;
	/** 导出包里的供应商配置（小体量，直接随预览保存在内存）。 */
	providers: Partial<Record<ProviderKey, unknown>>;
	counts: { requests: number; sessions: number; providers: number };
	conflicts: Array<{ id: string; name: string; importedMessages: number }>;
	exportedAt?: string;
	version?: number;
	/** `provider-keys.sealed.json` as found in the archive; opened at import with a passphrase. */
	sealedKeys?: string;
	/** Owners in the sealed file, from its plaintext header; for the preview only. */
	sealedKeyCount?: number;
}

const previews = hotSafe("narrafork.importPreviews.v1", () => new ImportStaging<ImportPreview>());
void previews.sweep();
hotTimer("narrafork.importPreviews.sweep", () =>
	setInterval(() => void previews.sweep(), 60_000),
).unref();

// ── ZIP 读取（只读实现，避免引入额外依赖）─────────────────────────────────

/**
 * 条目索引：只记录位置与压缩方式，不读数据。
 *
 * 导出包里的 snapshot.db 可以有 GB 级，整份读进 Buffer 会把主线程内存打满，
 * 所以索引与数据分开：小条目（manifest/providers）整份读，快照流式解压到磁盘。
 */
interface ZipEntryIndex {
	method: number;
	compressedSize: number;
	dataStart: number;
}

const EOCD_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
/** 中央目录本身的上限：条目再多也不该到这个量级，超过即视为构造异常。 */
const MAX_ZIP_DIRECTORY_BYTES = 16 * 1024 * 1024;
/** manifest / providers 这类小条目允许整份读的上限。 */
const MAX_SMALL_ENTRY_BYTES = 16 * 1024 * 1024;

/** 读满缓冲区：`FileHandle.read` 与 write 一样可能只返回一部分字节。 */
async function readFully(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
	let filled = 0;
	while (filled < buffer.byteLength) {
		const { bytesRead } = await handle.read(
			buffer,
			filled,
			buffer.byteLength - filled,
			position + filled,
		);
		if (bytesRead <= 0) throw catalogError("IMPORT_ZIP_INVALID");
		filled += bytesRead;
	}
}

/** 解析 ZIP 中央目录，返回 `条目名 → 位置`（支持 store / deflate）。 */
async function readZipIndex(zipPath: string): Promise<Map<string, ZipEntryIndex>> {
	const handle = await open(zipPath, "r");
	try {
		const { size } = await handle.stat();
		if (size < 22) throw catalogError("IMPORT_ZIP_INVALID");
		const tailSize = Math.min(size, 66_000);
		const tail = Buffer.allocUnsafe(tailSize);
		await readFully(handle, tail, size - tailSize);
		const eocdIndex = tail.lastIndexOf(EOCD_SIGNATURE);
		if (eocdIndex < 0) throw catalogError("IMPORT_ZIP_INVALID");
		const entryCount = tail.readUInt16LE(eocdIndex + 10);
		const dirOffset = tail.readUInt32LE(eocdIndex + 16);
		const dirLength = size - tailSize + eocdIndex - dirOffset;
		if (dirLength <= 0 || dirLength > MAX_ZIP_DIRECTORY_BYTES) {
			throw catalogError("IMPORT_ZIP_INVALID");
		}

		const directory = Buffer.allocUnsafe(dirLength);
		await readFully(handle, directory, dirOffset);

		const index = new Map<string, ZipEntryIndex>();
		let offset = 0;
		for (let i = 0; i < entryCount; i += 1) {
			if (directory.readUInt32LE(offset) !== CENTRAL_HEADER_SIGNATURE) break;
			const method = directory.readUInt16LE(offset + 10);
			const compressedSize = directory.readUInt32LE(offset + 20);
			const nameLength = directory.readUInt16LE(offset + 28);
			const extraLength = directory.readUInt16LE(offset + 30);
			const commentLength = directory.readUInt16LE(offset + 32);
			const localOffset = directory.readUInt32LE(offset + 42);
			const name = directory.toString("utf8", offset + 46, offset + 46 + nameLength);
			offset += 46 + nameLength + extraLength + commentLength;
			if (name.endsWith("/")) continue;

			// 本地头的名字/extra 长度可能与中央目录不同，必须读它自己的那 30 字节
			const header = Buffer.allocUnsafe(30);
			await readFully(handle, header, localOffset);
			const localNameLength = header.readUInt16LE(26);
			const localExtraLength = header.readUInt16LE(28);
			index.set(name, {
				method,
				compressedSize,
				dataStart: localOffset + 30 + localNameLength + localExtraLength,
			});
		}
		return index;
	} finally {
		await handle.close();
	}
}

/** 读一个小条目（manifest.json / providers.json）并解压。 */
async function readSmallEntry(zipPath: string, entry: ZipEntryIndex): Promise<Buffer> {
	if (entry.compressedSize > MAX_SMALL_ENTRY_BYTES) throw catalogError("IMPORT_ZIP_INVALID");
	const handle = await open(zipPath, "r");
	try {
		const raw = Buffer.allocUnsafe(entry.compressedSize);
		await readFully(handle, raw, entry.dataStart);
		let inflated: Buffer;
		try {
			inflated =
				entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_SMALL_ENTRY_BYTES });
		} catch {
			throw catalogError("IMPORT_ZIP_INVALID");
		}
		if (inflated.byteLength > MAX_SMALL_ENTRY_BYTES) throw catalogError("IMPORT_ZIP_INVALID");
		return inflated;
	} finally {
		await handle.close();
	}
}

/** 把条目流式解压到目标文件：内存占用与快照大小无关。 */
async function extractEntryToFile(
	zipPath: string,
	entry: ZipEntryIndex,
	destination: string,
	reserve: (bytes: number) => void,
): Promise<void> {
	const source = createReadStream(zipPath, {
		start: entry.dataStart,
		end: entry.dataStart + entry.compressedSize - 1,
	});
	const target = createWriteStream(destination);
	// 解压后的字节数才是磁盘占用。压缩包停在 4 GB，展开后仍可能把磁盘写满。
	let seen = 0;
	const limited = new Transform({
		transform(chunk, _encoding, callback) {
			const bytes = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
			seen += bytes;
			if (seen > MAX_SNAPSHOT_UNCOMPRESSED_BYTES) {
				callback(catalogError("IMPORT_FILE_TOO_LARGE", { limit: MAX_SNAPSHOT_LABEL }));
				return;
			}
			try {
				reserve(bytes);
			} catch (error) {
				callback(error as Error);
				return;
			}
			callback(null, chunk);
		},
	});
	if (entry.method === 0) await pipeline(source, limited, target);
	else await pipeline(source, createInflateRaw(), limited, target);
}

// ── 导出 ─────────────────────────────────────────────────────────────────

export interface ExportCounts {
	requests: number;
	sessions: number;
	providers: number;
}

function countRowsIn(path: string | null, table: string): number {
	if (!path) {
		const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
		return Number(row.n);
	}
	const probe = new Database(path, { readonly: true });
	try {
		// Cached statements are finalized by close(); a live prepare() keeps the WAL and
		// snapshot open until GC and prevents immediate staging cleanup on Windows.
		const row = probe.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
		return Number(row.n);
	} finally {
		probe.close();
	}
}

/** 导出/导入的类别选择。缺省即全选。 */

export const ALL_DATA_KINDS: TransferSelection = {
	requests: true,
	sessions: true,
	providers: true,
};

/**
 * 没有 File System Access API 的浏览器不能把 fetch 流直接存成用户文件。
 * 管理员会话换一张短期票据，浏览器再用普通导航下载，下载管理器自己写盘。
 * 票据挂在全局会话认证之前，本身就是凭证，所以必须短、一次有效、数量有上限。
 */
export const EXPORT_TICKET_TTL_MS = 2 * 60 * 1000;
const EXPORT_TICKET_LIMIT = 32;

interface ExportTicket {
	selection: TransferSelection;
	expiresAt: number;
	/**
	 * Seals provider keys. Kept only in memory, for one download, so it never appears in the
	 * download URL. Step-up was consumed when the ticket was issued.
	 */
	passphrase?: string;
}

const exportTickets = new Map<string, ExportTicket>();

function copySelection(selection: TransferSelection): TransferSelection {
	return {
		requests: selection.requests,
		sessions: selection.sessions,
		providers: selection.providers,
	};
}

function pruneExportTickets(now: number) {
	for (const [token, ticket] of exportTickets) {
		if (now >= ticket.expiresAt) exportTickets.delete(token);
	}
	while (exportTickets.size >= EXPORT_TICKET_LIMIT) {
		const oldest = exportTickets.keys().next().value;
		if (oldest === undefined) break;
		exportTickets.delete(oldest);
	}
}

/** 签发一张导出下载票据。`now` 只给测试注入时钟。 */
export function createExportTicket(
	selection: TransferSelection,
	now = Date.now(),
	passphrase?: string,
): string {
	if (selection.requests || selection.sessions) requireSqliteTransfer();
	pruneExportTickets(now);
	const token = randomBytes(18).toString("base64url");
	exportTickets.set(token, {
		selection: copySelection(selection),
		expiresAt: now + EXPORT_TICKET_TTL_MS,
		...(passphrase ? { passphrase } : {}),
	});
	return token;
}

/**
 * 取出并作废一张票据。过期、伪造、用过第二次都返回 null。
 * 先删除再判断过期，避免时钟回拨后同一张票据还能用。
 */
export function consumeExportTicket(token: string, now = Date.now()): TransferSelection | null {
	return redeemExportTicket(token, now)?.selection ?? null;
}

/** Like consumeExportTicket, with the passphrase a providers export was issued with. */
export function redeemExportTicket(
	token: string,
	now = Date.now(),
): { selection: TransferSelection; passphrase?: string } | null {
	const ticket = exportTickets.get(token);
	if (!ticket) return null;
	exportTickets.delete(token);
	if (now >= ticket.expiresAt) return null;
	return {
		selection: ticket.selection,
		...(ticket.passphrase ? { passphrase: ticket.passphrase } : {}),
	};
}

/**
 * 导出一份 ZIP：先在子进程里把导入需要的表复制成原生 SQLite 快照，再压缩进 ZIP。
 * 供应商配置与清单是小的 JSON 文件。
 */
/**
 * Provider keys never go into `providers.json`. With `options.passphrase` they are sealed
 * into `provider-keys.sealed.json` (data-portability-keys.ts); without it the providers are
 * exported without keys. The route requires step-up before it passes a passphrase.
 */
export async function exportData(
	selection: TransferSelection = ALL_DATA_KINDS,
	options: { passphrase?: string } = {},
): Promise<{ zipPath: string; counts: ExportCounts }> {
	// getDbPath() always names SQLite, even when PostgreSQL is active and an old file remains.
	const needsSnapshot = selection.requests || selection.sessions;
	if (needsSnapshot) requireSqliteTransfer();
	const dir = await mkdtemp(join(tmpdir(), "narrafork-export-"));
	const snapshotPath = join(dir, "snapshot.db");
	const zipPath = join(dir, "narrafork-export.zip");
	const output = createWriteStream(zipPath);
	const archive = archiver("zip", { zlib: { level: 1 } });
	// 只导出供应商时不建快照：供应商配置在 settings.json 里。快照会把
	// 与选择无关的会话和请求历史一起带走。
	try {
		if (needsSnapshot) {
			// 只把导入需要的表复制进快照，且整段 O(数据量) 的工作放在子进程里，
			// 不让 INSERT…SELECT / VACUUM 占住服务器的单一线程。
			await buildSnapshotInSubprocess({
				sourcePath: getDbPath(),
				outputPath: snapshotPath,
				requests: selection.requests,
				sessions: selection.sessions,
			});
		}

		const collected = selection.providers
			? collectProviders(settings)
			: ({} as Partial<Record<ProviderKey, unknown>>);
		// Keys leave providers.json and travel sealed. Sealing (async scrypt) is done before
		// archiving starts, so a failure leaves no half-written ZIP.
		const sealedKeys =
			selection.providers && options.passphrase
				? await sealProviderTransferItems(
						(await import("@server/lib/credential-transfer/kinds")).collectProviderTransferItems(
							collected,
						),
						options.passphrase,
					)
				: null;
		const providers = selection.providers ? withoutKeys(collected) : collected;
		// 计数从快照读，与实际导出的内容一致；没有快照时这两类必然是 0。
		const counts: ExportCounts = {
			requests: needsSnapshot ? countRowsIn(snapshotPath, "api_requests") : 0,
			sessions: needsSnapshot ? countRowsIn(snapshotPath, "narrators") : 0,
			providers: countProviders(providers),
		};

		const done = new Promise<void>((resolve, reject) => {
			output.on("close", () => resolve());
			output.on("error", reject);
			archive.on("error", reject);
		});
		archive.pipe(output);
		if (needsSnapshot) archive.file(snapshotPath, { name: "snapshot.db" });
		archive.append(JSON.stringify(providers, null, 2), {
			name: "providers.json",
		});
		if (sealedKeys) archive.append(sealedKeys, { name: SEALED_KEYS_ENTRY });
		// Only an archive with sealed keys is version 2: an older instance cannot read them and
		// must refuse it, while archives without providers stay importable there.
		archive.append(
			JSON.stringify(
				{
					version: sealedKeys ? SEALED_KEYS_EXPORT_VERSION : PLAIN_EXPORT_VERSION,
					exportedAt: new Date().toISOString(),
					counts,
				},
				null,
				2,
			),
			{ name: "manifest.json" },
		);
		await archive.finalize();
		await done;
		// 快照本体已进 ZIP，无需保留
		void rm(snapshotPath, { force: true }).catch(() => {});
		return { zipPath, counts };
	} catch (error) {
		// 失败不留半成品：先断开输出流（Windows 上文件否则仍被占用），再整份清掉临时目录。
		try {
			archive.abort();
		} catch {
			// 已结束的归档 abort 会抛错
		}
		output.destroy();
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

function collectProviders(source: NarraForkSettings): Partial<Record<ProviderKey, unknown>> {
	const out: Partial<Record<ProviderKey, unknown>> = {};
	for (const key of PROVIDER_KEYS) {
		const value = source[key];
		if (value !== undefined) (out as Record<string, unknown>)[key] = value;
	}
	const agent = source.agent as unknown as Record<string, unknown> | undefined;
	for (const key of AGENT_PROVIDER_KEYS) {
		const value = agent?.[key];
		if (value !== undefined) (out as Record<string, unknown>)[key] = value;
	}
	// Model overrides live beside settings.json, not in it.
	out.modelCatalog = exportModelCatalogSettings();
	return out;
}

function countProviders(providers: Partial<Record<ProviderKey, unknown>>): number {
	let total = 0;
	if (Array.isArray(providers.customApiProviders)) total += providers.customApiProviders.length;
	if (Array.isArray(providers.nugProviders)) total += providers.nugProviders.length;
	if (Array.isArray(providers.platformInstances)) total += providers.platformInstances.length;
	for (const single of ["codex", "tokendance", "commandCode"] as const) {
		if (providers[single] !== undefined) total += 1;
	}
	return total;
}

// ── 导入预览 ─────────────────────────────────────────────────────────────

/** 校验导出的 manifest 版本是否可导入。 */
function assertVersion(manifest: Record<string, unknown> | undefined) {
	if (!manifest) return;
	const version = Number(manifest.version ?? 0);
	if (version > EXPORT_VERSION) {
		throw catalogError("IMPORT_VERSION_TOO_NEW", { version, supported: EXPORT_VERSION });
	}
}

/** 上传体边写盘边校验大小：GB 级导出包不进内存，超限立刻中断。 */
/**
 * 上传体边写盘边校验大小。
 *
 * `FileHandle.write` 可能只写入一部分字节，必须循环到写完——大包（数百 MB）里漏掉
 * 这一点会静默产出截断的 ZIP，随后表现为"缺少 snapshot.db"这种误导性错误。
 */
async function writeUploadToFile(
	stream: ReadableStream<Uint8Array>,
	path: string,
	reserve: (bytes: number) => void,
	expectedBytes?: number,
): Promise<number> {
	const handle = await open(path, "w");
	let total = 0;
	try {
		for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
			total += chunk.byteLength;
			if (total > MAX_IMPORT_BYTES) {
				throw catalogError("IMPORT_FILE_TOO_LARGE", { limit: MAX_IMPORT_LABEL });
			}
			reserve(chunk.byteLength);
			const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			let written = 0;
			while (written < view.byteLength) {
				const result = await handle.write(view, written, view.byteLength - written);
				if (result.bytesWritten <= 0) throw new Error("Import upload write stalled");
				written += result.bytesWritten;
			}
		}
	} finally {
		await handle.close();
	}
	// 传输被中断时长度会短于声明值；此时不能拿截断的包去解析。
	if (expectedBytes !== undefined && total !== expectedBytes) {
		throw catalogError("IMPORT_ZIP_INVALID");
	}
	return total;
}

/**
 * 预检上传的导出 ZIP：只读中央目录，快照流式解压到磁盘，再用 ATTACH 联查冲突。
 * 快照留在临时目录，token 30 分钟内可用于执行导入。
 */
export async function previewImportFromStream(
	stream: ReadableStream<Uint8Array>,
	expectedBytes?: number,
): Promise<ImportPreview> {
	requireSqliteTransfer();
	return previews.stage(async (dir, reserve) => {
		const zipPath = join(dir, "upload.zip");
		const bytes = await writeUploadToFile(stream, zipPath, reserve, expectedBytes);
		// 排障线索：真实落地字节数是判断"前端上传格式/传输中断"的第一手证据。
		logger.info("Import upload received", {
			bytes,
			declared: expectedBytes ?? null,
		});
		return buildImportPreview(zipPath, dir, reserve);
	});
}

/** 内存字节路径（测试与 CLI 使用）；大包走 `previewImportFromStream`。 */
export async function previewImport(upload: ArrayBuffer, fileName: string): Promise<ImportPreview> {
	if (!fileName.toLowerCase().endsWith(".zip")) {
		throw catalogError("IMPORT_FILE_REQUIRED");
	}
	const bytes = new Uint8Array(upload);
	if (bytes.byteLength > MAX_IMPORT_BYTES) {
		throw catalogError("IMPORT_FILE_TOO_LARGE", { limit: MAX_IMPORT_LABEL });
	}
	requireSqliteTransfer();
	return previews.stage(async (dir, reserve) => {
		const zipPath = join(dir, "upload.zip");
		reserve(bytes.byteLength);
		await writeFile(zipPath, bytes);
		return buildImportPreview(zipPath, dir, reserve);
	});
}

/**
 * 只导出供应商的包里没有快照：造一个只有列结构的空库顶替。
 *
 * 这样 ATTACH 与合并语句照常执行、结果为空，导入流程不需要为「无快照」再分叉一条路径。
 */
function createEmptySnapshot(snapshotPath: string): void {
	const attachName = `empty_${randomBytes(4).toString("hex")}`;
	sqlite.run(`ATTACH DATABASE ? AS ${attachName}`, [snapshotPath]);
	try {
		for (const table of [...SNAPSHOT_TABLES.requests, ...SNAPSHOT_TABLES.sessions]) {
			sqlite.run(`CREATE TABLE ${attachName}.${table} AS SELECT * FROM main.${table} LIMIT 0`);
		}
	} finally {
		sqlite.run(`DETACH DATABASE ${attachName}`);
	}
}

async function buildImportPreview(
	zipPath: string,
	dir: string,
	reserve: (bytes: number) => void,
): Promise<ImportPreview> {
	const index = await readZipIndex(zipPath);
	const snapshotEntry = index.get("snapshot.db");
	const providersEntry = index.get("providers.json");
	const snapshotPath = join(dir, "snapshot.db");
	if (snapshotEntry) {
		await extractEntryToFile(zipPath, snapshotEntry, snapshotPath, reserve);
	} else if (providersEntry) {
		// 只导出了供应商的包：包里本来就没有快照。用一个空库顶替，让后面的
		// ATTACH/合并逻辑自然空跑，只应用 providers.json。
		createEmptySnapshot(snapshotPath);
	} else {
		// 空索引通常意味着请求体不是 ZIP（例如旧前端发的 multipart 包装）。
		logger.warn("Import archive has neither snapshot.db nor providers.json", {
			entries: [...index.keys()].slice(0, 10),
			entryCount: index.size,
		});
		throw catalogError("IMPORT_ENTRY_MISSING", { name: "snapshot.db" });
	}

	const manifestEntry = index.get("manifest.json");
	const manifest = manifestEntry
		? (JSON.parse((await readSmallEntry(zipPath, manifestEntry)).toString("utf8")) as Record<
				string,
				unknown
			>)
		: undefined;
	assertVersion(manifest);
	const providers = providersEntry
		? (JSON.parse((await readSmallEntry(zipPath, providersEntry)).toString("utf8")) as Partial<
				Record<ProviderKey, unknown>
			>)
		: {};
	// Opened only at import, with the passphrase; the preview just says the keys are there.
	const sealedEntry = index.get(SEALED_KEYS_ENTRY);
	const sealedKeys = sealedEntry
		? (await readSmallEntry(zipPath, sealedEntry)).toString("utf8")
		: undefined;

	// ATTACH 快照到主库连接，联查冲突（单条 SQL，不把 id 集合搬进 JS）
	const attachName = `imp_${randomBytes(4).toString("hex")}`;
	sqlite.run(`ATTACH DATABASE ? AS ${attachName}`, [snapshotPath]);
	try {
		// 快照可能来自残缺/手工构造的包：先确认三类核心表存在，给可读错误
		for (const table of ["api_requests", "narrators", "narrator_messages"]) {
			const exists = sqlite
				.prepare(
					`SELECT 1 FROM ${attachName}.sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
				)
				.get(table);
			if (!exists) {
				throw catalogError("IMPORT_TABLE_MISSING", { table });
			}
		}
		const conflicts = sqlite
			.prepare(
				`SELECT i.id AS id, i.title AS title, i.message_count AS messageCount
				   FROM ${attachName}.narrators i
				   JOIN main.narrators m ON m.id = i.id`,
			)
			.all() as Array<{ id: string; title: string | null; messageCount: number | null }>;

		const counts = {
			requests: countRowsIn(snapshotPath, "api_requests"),
			sessions: countRowsIn(snapshotPath, "narrators"),
			providers: countProviders(providers),
		};
		const token = randomBytes(18).toString("base64url");
		const preview: ImportPreview = {
			token,
			snapshotPath,
			createdAt: Date.now(),
			providers,
			counts,
			conflicts: conflicts.map((row) => ({
				id: row.id,
				name: row.title || "(未命名会话)",
				importedMessages: Number(row.messageCount ?? 0),
			})),
			exportedAt: typeof manifest?.exportedAt === "string" ? manifest.exportedAt : undefined,
			version: manifest ? Number(manifest.version ?? PLAIN_EXPORT_VERSION) : undefined,
			...(sealedKeys ? { sealedKeys, sealedKeyCount: sealedHeaderCount(sealedKeys) } : {}),
		};
		return preview;
	} finally {
		try {
			sqlite.run(`DETACH DATABASE ${attachName}`);
		} catch {
			// 连接可能已关闭；忽略
		}
	}
}

/** The plaintext `count` of a sealed bundle; 0 when it cannot be read. */
function sealedHeaderCount(text: string): number {
	try {
		const count = Number((JSON.parse(text) as { count?: unknown }).count);
		return Number.isSafeInteger(count) && count > 0 ? count : 0;
	} catch {
		return 0;
	}
}

export function getPreview(token: string): ImportPreview {
	return previews.get(token);
}

// ── 导入执行 ─────────────────────────────────────────────────────────────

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

/**
 * 按预览 token 执行导入：全程用 SQLite 原生 SQL 合并。
 *
 * 请求历史按主键 `INSERT OR IGNORE` 追加；会话按冲突决策「UPDATE 现有行」或「跳过」，
 * 新会话直接插入；消息、引用、工具调用和消息块都按主键合并，不删除本地行。
 * 跳过的会话保留本地状态；新分叉仍需的共享消息由接纳的会话持有。
 * 整个数据合并在一个事务里完成。
 */
export async function applyImport(token: string, options: ImportOptions): Promise<ImportResult> {
	requireSqliteTransfer();
	return settingsUpdateLock.acquire("settings", () =>
		previews.apply(token, (preview, onDispatched) =>
			applyImportLocked(preview, options, onDispatched),
		),
	);
}

async function applyImportLocked(
	preview: ImportPreview,
	options: ImportOptions,
	onDispatched: () => void,
): Promise<ImportResult> {
	options.signal?.throwIfAborted();
	const result: ImportResult = {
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

	await access(preview.snapshotPath).catch(() => {
		throw catalogError("IMPORT_SNAPSHOT_EXPIRED");
	});

	// Sealed credentials are opened before the transaction: scrypt is async and a wrong
	// passphrase must stop here, before any database, settings or credential write.
	const importProviders = options.include?.providers ?? true;
	let transferItems: CredentialTransferData[] = [];
	if (importProviders && (preview.version ?? PLAIN_EXPORT_VERSION) === PLAIN_EXPORT_VERSION) {
		transferItems = (
			await import("@server/lib/sourcing/legacy-transfer")
		).legacyProviderTransferItems(preview.providers);
	}
	if (preview.sealedKeys && importProviders) {
		if (!options.passphrase) throw catalogError("IMPORT_PASSPHRASE_REQUIRED");
		try {
			transferItems = await openProviderTransferItems(
				preview.sealedKeys,
				options.passphrase,
				preview.providers,
			);
		} catch (error) {
			if (error instanceof BundleError) bundleCatalogError(error);
			throw error;
		}
	}
	const incomingProviders = withoutKeys(preview.providers) as Partial<Record<ProviderKey, unknown>>;
	/** Exporting template/id → the local group created by this import. */
	let addedGroups: ReadonlyMap<string, { id: string }> = new Map();

	const beforeSettings = structuredClone(settings) as NarraForkSettings;
	const revision = getSettingsRevision();
	const merge = importProviders ? mergeProviders(incomingProviders, transferItems) : null;
	const next = structuredClone(beforeSettings) as NarraForkSettings;
	if (merge) {
		addedGroups = merge.addedGroups;
		for (const key of PROVIDER_KEYS) {
			if (merge.merged[key] !== undefined)
				(next as unknown as Record<string, unknown>)[key] = merge.merged[key];
		}
		for (const key of AGENT_PROVIDER_KEYS) {
			if (key === "modelCatalog") continue;
			if (merge.merged[key] !== undefined)
				(next.agent as unknown as Record<string, unknown>)[key] = merge.merged[key];
		}
	}
	const databasePath = (
		sqlite.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>
	).find((row) => row.name === "main")?.file;
	if (!databasePath)
		throw new AppError(
			"Import requires a file-backed database for worker isolation",
			503,
			"IMPORT_WORKER_REQUIRED",
		);
	let savedRevision: number | undefined;
	try {
		Object.assign(
			result,
			await runDataImport(
				{
					databasePath,
					snapshotPath: preview.snapshotPath,
					options: {
						conflictDefault: options.conflictDefault,
						conflictById: options.conflictById,
						include: options.include,
						importingUserId: options.importingUserId,
						requireAdministrator: options.requireAdministrator,
					},
					prefixEntries: [...(merge?.prefixRemaps ?? new Map<string, string>())],
					deadlineAt: Date.now() + 120_000,
				},
				{
					onDispatched,
					beforeCommit: () => {
						options.signal?.throwIfAborted();
						if (getSettingsRevision() !== revision)
							throw new AppError(
								"Settings changed during import; create a new preview",
								409,
								"IMPORT_SETTINGS_CHANGED",
							);
						if (merge?.changed) {
							saveSettings(next);
							savedRevision = getSettingsRevision();
						}
					},
				},
				options.signal,
			),
		);
		if (merge?.changed) {
			result.providersAdded = merge.added;
			result.providersRenamed = merge.renamed;
		}
		if (result.sessionsInserted || result.sessionsOverwritten)
			eventBus.emit({ type: "narrator:imported" });
	} catch (error) {
		const unknown = error instanceof DataImportError && error.outcomeUnknown;
		if (!unknown && savedRevision !== undefined && getSettingsRevision() === savedRevision)
			saveSettings(beforeSettings);
		if (error instanceof DataImportError)
			throw new AppError(
				error.message,
				error.statusCode,
				unknown ? "IMPORT_OUTCOME_UNKNOWN" : error.code,
			);
		throw error;
	}
	if (options.include?.sessions ?? true) {
		invalidateGitIdentityCache();
		// Overwritten sessions may bring another task backend; their import state was dropped.
		invalidateTaskBackend();
		resetSpecImportStateCache();
		// An overwritten id may now be another kind of session (team or not).
		forgetTeamSessions();
	}

	if (merge?.merged.modelCatalog) {
		try {
			importModelCatalogSettings(merge.merged.modelCatalog);
		} catch {
			throw new AppError(
				"Database import committed, but model catalog settings could not be restored",
				500,
				"IMPORT_SETTINGS_PARTIAL",
			);
		}
	}

	// Credential files live outside the SQLite transaction. Restore them only after the
	// configuration and sessions committed, under the ids chosen by the shared allocator.
	if (transferItems.length) {
		const restored = (
			await import("@server/lib/credential-transfer/kinds")
		).restoreProviderTransferItems(transferItems, addedGroups);
		result.keysImported = restored.imported;
		result.keysFailed = restored.failed;
		if (restored.failed > 0) {
			logger.warn("Import could not restore some provider credentials", restored);
		}
	}

	return result;
}

// ── 供应商合并 ───────────────────────────────────────────────────────────

/** 同一端点判定：同 apiKey + 同 baseUrl 即视为同一供应商（忽略结尾斜杠）。 */
function sameProvider(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
	keyA: string | undefined,
	keyB: string | undefined,
): boolean {
	if (!keyA || keyA !== keyB) return false;
	const url = (value: unknown) =>
		String(value ?? "")
			.trim()
			.replace(/\/+$/, "");
	return url(a.baseUrl) === url(b.baseUrl);
}

/**
 * 模型目录的合并：用户编辑层按 id 取并集，同键以导入为准。
 *
 * 实例级策略（`autoApply` / `pinnedVersion`）保留本地——导入搬的是模型数据，不是目录更新策略。
 */
/**
 * 按模型键的第一段（`prefix:model`）改写。
 *
 * 不用 `startsWith(prefix + ":")` 扫整张表：`openai` 会误中 `openai-2:model`。
 * 只认冒号前的完整前缀。`__agg__:prefix:model` 的前缀在第二段。
 */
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

function rememberPrefixRemap(remaps: Map<string, string>, from: string, to: string): void {
	if (!from || !to || from === to) return;
	const existing = remaps.get(from);
	if (existing && existing !== to) return;
	remaps.set(from, to);
}

/**
 * 前缀改名之后，逐模型设置仍指向旧前缀就会挂到本地那个同名供应商上。
 *
 * 每次从原始 `incoming` 复制一份再改：导入事务遇到 `SQLITE_BUSY` 会整段重跑，
 * 改到原对象上会把 `openai:model` 再写成 `openai-2-2:model`。
 */
function remapIncomingModelSettings(
	incoming: Partial<Record<ProviderKey, unknown>>,
	remaps: Map<string, string>,
): Partial<Record<ProviderKey, unknown>> {
	if (remaps.size === 0) return incoming;
	const rewrite = (value: string) => rewritePrefixedModelKey(value, remaps);
	const next: Partial<Record<ProviderKey, unknown>> = { ...incoming };
	if (Array.isArray(incoming.hiddenModels)) {
		next.hiddenModels = incoming.hiddenModels.map((item) => rewrite(String(item)));
	}
	// A list of bare prefixes, not `前缀:模型` keys.
	if (Array.isArray(incoming.autoExcludedProviders)) {
		next.autoExcludedProviders = incoming.autoExcludedProviders.map(
			(prefix) => remaps.get(String(prefix)) ?? String(prefix),
		);
	}
	for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
		const record = incoming[key];
		if (!record || typeof record !== "object" || Array.isArray(record)) continue;
		const rewritten: Record<string, unknown> = {};
		for (const [modelKey, value] of Object.entries(record as Record<string, unknown>)) {
			rewritten[rewrite(modelKey)] = value;
		}
		next[key] = rewritten;
	}
	if (Array.isArray(incoming.customModels)) {
		next.customModels = (incoming.customModels as Array<Record<string, unknown>>).map((entry) => {
			const copy = { ...entry };
			if (typeof copy.value === "string") copy.value = rewrite(copy.value);
			if (typeof copy.provider === "string") {
				copy.provider = remaps.get(copy.provider) ?? copy.provider;
			}
			return copy;
		});
	}
	// 模型自定义参数里「单个来源」的键是 `前缀:模型`，跟着前缀改名；旧包的内联本地层同理。
	const catalog = incoming.modelCatalog as Record<string, unknown> | undefined;
	if (catalog && typeof catalog === "object") {
		const rekey = (record: unknown) =>
			record && typeof record === "object" && !Array.isArray(record)
				? Object.fromEntries(
						Object.entries(record as Record<string, unknown>).map(([key, value]) => [
							rewrite(key),
							value,
						]),
					)
				: record;
		const copy: Record<string, unknown> = { ...catalog };
		for (const layer of ["overrides", "local"] as const) {
			const value = catalog[layer] as Record<string, unknown> | undefined;
			if (value && typeof value === "object")
				copy[layer] = { ...value, connections: rekey(value.connections) };
		}
		next.modelCatalog = copy;
	}
	return next;
}

/** 合并 `agent` 下的逐模型设置；返回是否产生了变化。 */
function mergeAgentModelSettings(
	current: NarraForkSettings,
	incoming: Partial<Record<ProviderKey, unknown>>,
	merged: Partial<Record<ProviderKey, unknown>>,
): boolean {
	const agent = (current.agent ?? {}) as unknown as Record<string, unknown>;
	const out = merged as Record<string, unknown>;
	let changed = false;

	for (const key of ["hiddenModels", "autoExcludedProviders"] as const) {
		const list = incoming[key];
		if (!Array.isArray(list)) continue;
		out[key] = [...new Set([...((agent[key] as string[] | undefined) ?? []), ...list])];
		changed = true;
	}

	for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
		const patch = incoming[key];
		if (!patch || typeof patch !== "object") continue;
		out[key] = {
			...((agent[key] as Record<string, unknown> | undefined) ?? {}),
			...(patch as Record<string, unknown>),
		};
		changed = true;
	}

	if (Array.isArray(incoming.customModels)) {
		const byValue = new Map<string, Record<string, unknown>>();
		for (const entry of (agent.customModels as Array<Record<string, unknown>>) ?? []) {
			byValue.set(String(entry.value ?? ""), entry);
		}
		for (const entry of incoming.customModels as Array<Record<string, unknown>>) {
			byValue.set(String(entry.value ?? ""), entry);
		}
		out.customModels = [...byValue.values()];
		changed = true;
	}

	// Overrides are merged into the catalog's own file (incoming wins per entry); the
	// catalog keeps owning `agent.modelCatalog`, so nothing goes into the settings patch.
	if (incoming.modelCatalog && typeof incoming.modelCatalog === "object") {
		// Prepare only: do not write a second store before the database worker succeeds.
		out.modelCatalog = incoming.modelCatalog;
		changed = true;
	}

	return changed;
}

function mergeProviders(
	incoming: Partial<Record<ProviderKey, unknown>>,
	transferItems: readonly CredentialTransferData[],
): {
	merged: Partial<Record<ProviderKey, unknown>>;
	changed: boolean;
	added: number;
	renamed: number;
	skipped: number;
	/** Incoming prefix → the prefix it was imported under, for providers that were renamed. */
	prefixRemaps: Map<string, string>;
	/** Only newly added groups receive credentials; merged local groups keep their own. */
	addedGroups: Map<string, { id: string }>;
} {
	const current = structuredClone(settings) as NarraForkSettings;
	const merged: Partial<Record<ProviderKey, unknown>> = {};
	let changed = false;
	let added = 0;
	let renamed = 0;
	let skipped = 0;
	const prefixRemaps = new Map<string, string>();
	const addedGroups = new Map<string, { id: string }>();
	const allocator = createGroupAllocator();
	const store = getProviderKeyStore();
	const firstIncomingKeys = new Map<string, string>();
	for (const item of transferItems) {
		if (item.credential?.auth.kind !== "api_key") continue;
		const key = transferGroupKey(item.templateId, item.group.id);
		if (!firstIncomingKeys.has(key)) firstIncomingKeys.set(key, item.credential.auth.apiKey);
	}

	const listKeys = ["customApiProviders", "nugProviders"] as const;
	for (const key of listKeys) {
		const incomingList = incoming[key];
		if (!Array.isArray(incomingList) || incomingList.length === 0) continue;
		const currentList = [
			...(((current as unknown as Record<string, unknown>)[key] ?? []) as Array<
				Record<string, unknown>
			>),
		];
		const existingNames = new Set(currentList.map((item) => String(item.name ?? "")));
		for (const item of incomingList as Array<Record<string, unknown>>) {
			const copy = { ...item };
			const templateId: ServiceTemplateId =
				key === "nugProviders" ? "nug" : identifyService(copy as never).templateId;
			const sourceKey = transferGroupKey(templateId, String(copy.id ?? ""));
			const incomingKey = firstIncomingKeys.get(sourceKey);
			// 同一端点（同 apiKey + 同 baseUrl）已在本地：默认不导入，避免出现一堆
			// 内容相同、id 也相同的副本——那会让整个供应商列表无法编辑。
			const sameEndpoint = currentList.find((existing) =>
				sameProvider(existing, copy, store.firstGroupKey(String(existing.id ?? "")), incomingKey),
			);
			if (sameEndpoint) {
				// 同一端点留在本地供应商上。两边前缀不同时，模型设置要改挂到本地前缀。
				rememberPrefixRemap(
					prefixRemaps,
					String(copy.prefix ?? ""),
					String(sameEndpoint.prefix ?? ""),
				);
				skipped += 1;
				continue;
			}
			const incomingPrefix = String(copy.prefix ?? "");
			const allocated = allocator.allocate({
				id: String(copy.id ?? ""),
				prefix: incomingPrefix,
			});
			copy.id = allocated.id;
			copy.prefix = allocated.prefix;
			addedGroups.set(sourceKey, { id: allocated.id });
			rememberPrefixRemap(prefixRemaps, incomingPrefix, allocated.prefix);
			// 重名 → 自动追加「-副本」（多次重复时继续加编号）
			const name = String(copy.name ?? "导入的供应商");
			if (existingNames.has(name)) {
				let n = 1;
				let candidate = `${name}-副本`;
				while (existingNames.has(candidate)) {
					n += 1;
					candidate = `${name}-副本${n}`;
				}
				copy.name = candidate;
				existingNames.add(candidate);
				renamed += 1;
			} else {
				existingNames.add(name);
			}
			currentList.push(copy);
			added += 1;
		}
		(merged as Record<string, unknown>)[key] = currentList;
		changed = true;
	}

	// 平台实例：与列表型供应商同一套避让规则。前缀是模型命名空间，本地已占用的前缀
	// 必须改名后再导入，否则两个实例会同时解析到同一批模型 ID。
	const incomingInstances = incoming.platformInstances;
	if (Array.isArray(incomingInstances) && incomingInstances.length > 0) {
		const agent = (current.agent ?? {}) as unknown as Record<string, unknown>;
		const currentList = [...((agent.platformInstances ?? []) as Array<Record<string, unknown>>)];
		for (const item of incomingInstances as Array<Record<string, unknown>>) {
			const copy = { ...item };
			const platform = String(copy.platform ?? "");
			const prefix = String(copy.prefix ?? "");
			// 同平台同前缀就是同一条命名空间，内容一样的实例没必要再导一份。
			if (
				currentList.some(
					(entry) =>
						String(entry.platform ?? "") === platform && String(entry.prefix ?? "") === prefix,
				)
			) {
				skipped += 1;
				continue;
			}
			const allocated = allocator.allocate({ id: String(copy.id ?? ""), prefix });
			copy.id = allocated.id;
			copy.prefix = allocated.prefix;
			rememberPrefixRemap(prefixRemaps, prefix, allocated.prefix);
			if (prefix !== allocated.prefix) renamed += 1;
			currentList.push(copy);
			added += 1;
		}
		(merged as Record<string, unknown>).platformInstances = currentList;
		changed = true;
	}

	// 逐模型设置（隐藏、协议、自定义模型、上下文元数据）跟着供应商一起搬。
	// 前缀避让发生在上面：这里用改写后的键，避免设置还粘在本地那个同名供应商上。
	if (
		mergeAgentModelSettings(current, remapIncomingModelSettings(incoming, prefixRemaps), merged)
	) {
		changed = true;
	}

	// 单例平台：本地已配置就不动它。覆盖本地配置是"导入后反而坏了"的直接来源。
	for (const key of ["codex", "tokendance", "commandCode"] as const) {
		const value = incoming[key];
		if (value === undefined) continue;
		const configured =
			key === "tokendance"
				? !!store.firstGroupKey("tokendance")
				: (current as unknown as Record<string, unknown>)[key] !== undefined;
		if (configured) {
			skipped += 1;
			continue;
		}
		added += 1;
		(merged as Record<string, unknown>)[key] = value;
		if (key === "tokendance") {
			addedGroups.set(transferGroupKey("tokendance", "tokendance"), { id: "tokendance" });
		}
		if (key === "commandCode") {
			addedGroups.set(transferGroupKey("command-code", "CommandCode"), { id: "CommandCode" });
		}
		changed = true;
	}

	return {
		merged,
		changed,
		added,
		renamed,
		skipped,
		prefixRemaps,
		addedGroups,
	};
}

// ── 清空 ─────────────────────────────────────────────────────────────────

export interface ClearResult {
	target: ClearTarget;
	deleted: { requests: number; sessions: number; providers: number };
}

/** 清空指定类别的数据。调用方负责先验证密码。 */
export async function clearData(target: ClearTarget): Promise<ClearResult> {
	const deleted = { requests: 0, sessions: 0, providers: 0 };
	const clearRequests = target === "requests" || target === "all";
	const clearSessions = target === "sessions" || target === "all";
	const clearProviders = target === "providers" || target === "all";
	// Loaded on demand: data-portability is also used by lightweight import/export entrypoints,
	// where eagerly loading CodexManager would cycle through settings and credential migration.
	const codex = clearProviders
		? (await import("@server/lib/codex-manager")).getCodexManager()
		: null;

	if (clearRequests || clearSessions || clearProviders) {
		const transaction = sqlite.transaction(() => {
			if (clearRequests) {
				const before = sqlite.prepare(`SELECT COUNT(*) AS n FROM api_requests`).get() as {
					n: number;
				};
				sqlite.run(`DELETE FROM api_requests`);
				// 用量日账本是按天汇总的请求历史，随请求历史一起清空。
				sqlite.run(`DELETE FROM usage_daily`);
				deleted.requests = Number(before.n);
			}
			if (clearSessions) {
				const before = sqlite.prepare(`SELECT COUNT(*) AS n FROM narrators`).get() as {
					n: number;
				};
				// FK-cascaded panel removal must invalidate previously generated title candidates.
				sqlite.run(`UPDATE workspaces SET title_revision = title_revision + 1
					WHERE id IN (SELECT workspace_id FROM workspace_panels WHERE narrator_id IS NOT NULL)`);
				// 顺序：先断开其它表的会话引用（保留请求历史等），再删依赖表与会话本体。
				sqlite.run(`UPDATE terminals SET narrator_id = NULL WHERE narrator_id IS NOT NULL`);
				sqlite.run(
					`UPDATE benchmark_task_results SET narrator_id = NULL WHERE narrator_id IS NOT NULL`,
				);
				sqlite.run(`DELETE FROM narrator_message_refs`);
				sqlite.run(`DELETE FROM narrator_tool_calls`);
				sqlite.run(`DELETE FROM narrator_messages`);
				sqlite.run(`DELETE FROM recent_tab_archive_marks`);
				// Unlike narrator picks, folder picks have no narrator FK to cascade through.
				sqlite.run(`DELETE FROM folder_git_identity_bindings`);
				// The Dynamic Spec import's state (outline P2 PR 12b2); the narrator FK cascades too.
				sqlite.run(`DELETE FROM outline_spec_imports`);
				// What the swallowed-content scan recorded about these sessions (outline P2 PR 12c).
				sqlite.run(`DELETE FROM outline_spec_loss_findings`);
				sqlite.run(`DELETE FROM outline_spec_loss_scans`);
				// Teams are their coordinator sessions: the team row restricts the session delete, and
				// its work items and events cascade with it. Children first, explicitly.
				sqlite.run(`DELETE FROM team_work_events`);
				sqlite.run(`DELETE FROM team_work_item_dependencies`);
				sqlite.run(`DELETE FROM team_work_items`);
				sqlite.run(`DELETE FROM project_teams`);
				// Exact peers first, then inheritance nodes; never reconnect children during clear.
				sqlite.run(`DELETE FROM narrator_communication_peers`);
				sqlite.run(`DELETE FROM narrator_communication_nodes`);
				sqlite.run(`DELETE FROM narrators`);
				deleted.sessions = Number(before.n);
			}
			// 供应商最后清：`saveSettings` 是原子写，失败则上面已删的数据一并回滚。
			if (clearProviders) {
				const next = structuredClone(settings) as NarraForkSettings;
				let removed = 0;
				for (const key of PROVIDER_KEYS) {
					const value = (next as unknown as Record<string, unknown>)[key];
					if (Array.isArray(value)) removed += value.length;
					else if (value !== undefined) removed += 1;
					(next as unknown as Record<string, unknown>)[key] = Array.isArray(value) ? [] : undefined;
				}
				// 逐模型的供应商设置同样归零；模型目录本身不清——它包含用户手写的模型卡片，
				// 不属于"删掉这个供应商"的范畴。
				const agent = next.agent as unknown as Record<string, unknown> | undefined;
				if (agent) {
					for (const key of [
						"platformInstances",
						"hiddenModels",
						"customModels",
						"autoExcludedProviders",
					] as const) {
						const value = agent[key];
						if (Array.isArray(value)) removed += value.length;
						agent[key] = [];
					}
					for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
						const value = agent[key];
						if (value && typeof value === "object") removed += Object.keys(value).length;
						agent[key] = {};
					}
				}
				const groupIds = [
					...(settings.customApiProviders ?? []).map((provider) => provider.id),
					...(settings.nugProviders ?? []).map((provider) => provider.id),
					...(settings.tokendance ? ["tokendance"] : []),
					...(settings.commandCode ? ["CommandCode"] : []),
				];
				const snapshot = codex?.snapshot();
				const codexIds = [...(snapshot?.entries ?? []), ...(snapshot?.archivedEntries ?? [])].map(
					(entry) => entry.id,
				);
				saveSettings(next);
				for (const id of groupIds) getProviderKeyStore().removeGroup(id);
				if (codexIds.length) codex?.removeCredentials(codexIds);
				const credentials = getCredentialStore();
				if (credentials.unified) credentials.savePlugins([]);
				deleted.providers = removed;
			}
		});
		transaction();
		if (clearProviders) {
			await (await import("@server/lib/credential-transfer/plugin")).clearPluginCredentialSecrets();
		}
		if (clearSessions) {
			invalidateGitIdentityCache();
			invalidateTaskBackend();
			resetSpecImportStateCache();
			forgetTeamSessions();
		}
	}

	return { target, deleted };
}
