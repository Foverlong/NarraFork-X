import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ValidationError } from "./errors";
import { getGlobalPromptCandidates, isWritableGlobalPromptPath } from "./global-prompt-paths";

/**
 * A plugin-owned section of the **global** instruction file.
 *
 * ## Why this exists
 *
 * The behaviour-rules channel (`narrafork.narrator.behavior_rules_set`) is one block on one
 * outline narrator with a 2000-character ceiling. The host has a second, much wider channel:
 * `narrator-prompt.ts` appends whichever file `getGlobalPromptCandidates()` resolves first as
 * `## Global Instructions` to **every** narrator's system prompt, subagents included, capped at
 * `MAX_PROJECT_INSTRUCTIONS_BYTES` (200 KB) and cached by stat signature so a rewrite is picked up
 * on the next prompt build.
 *
 * A plugin that wants to supply standing rules for every session therefore has exactly one place to
 * write — and, until now, no way to write it. It could reach for `node:fs` directly (the runner does
 * not stop it) but had no supported answer to "which file", no containment check, and no way to
 * avoid clobbering what the user wrote there. This module is that answer, and it is the only writer
 * of that file the plugin API exposes.
 *
 * ## Ownership
 *
 * One marked section **per plugin**. The file belongs to the user; the plugin owns only
 * `<!-- narrafork:block plugin="…" -->` … `<!-- narrafork:block-end -->`:
 *
 *   - bytes outside the markers are preserved exactly;
 *   - two plugins writing here never overwrite each other, because the marker carries the plugin id;
 *   - the first modification leaves `<file>.narrafork.bak` behind and never replaces that backup, so
 *     the pre-plugin content is always recoverable;
 *   - writes are a same-directory temp file plus `rename`, so a crash cannot leave a truncated
 *     instruction file behind;
 *   - `clear` removes the section, and removes the file only when the plugin's section is all that
 *     was left in a file the plugin itself created.
 *
 * ## Which file
 *
 * Resolution mirrors reading: the first existing candidate, else the canonical `~/.agents/AGENTS.md`.
 * Both reading and writing go through {@link isWritableGlobalPromptPath}, so the same symlink and
 * containment rules that guard `PUT /api/routines/global-prompt` guard this path — a plugin cannot
 * use this channel to write where the admin's own endpoint would refuse to write.
 */
export const MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS = 60_000;

/** Backup sibling written before the first modification, mirroring the block's own naming. */
export const GLOBAL_INSTRUCTION_BACKUP_SUFFIX = ".narrafork.bak";

const BLOCK_END_MARKER = "<!-- narrafork:block-end -->";

function blockBeginMarker(pluginId: string): string {
	return `<!-- narrafork:block plugin="${pluginId}" -->`;
}

/** Marker text for every plugin section present in `text`, in file order. */
export function listInstructionBlockPlugins(text: string): string[] {
	const found: string[] = [];
	const pattern = /<!--\s*narrafork:block\s+plugin="([^"]+)"\s*-->/g;
	for (const match of text.matchAll(pattern)) {
		const pluginId = match[1];
		if (pluginId && !found.includes(pluginId)) found.push(pluginId);
	}
	return found;
}

interface BlockSpan {
	start: number;
	end: number;
	text: string;
}

/** The section owned by `pluginId`, or null. A begin marker without its end marker is not a section. */
function findBlockSpan(text: string, pluginId: string): BlockSpan | null {
	const begin = blockBeginMarker(pluginId);
	const start = text.indexOf(begin);
	if (start < 0) return null;
	const end = text.indexOf(BLOCK_END_MARKER, start + begin.length);
	if (end < 0) return null;
	return { start, end: end + BLOCK_END_MARKER.length, text: text.slice(start, end) };
}

/** The file the channel writes to, and whether that path may be written at all. */
export function resolveGlobalInstructionPath(explicitPath?: string): {
	path: string;
	writable: boolean;
	existed: boolean;
} {
	const explicit = explicitPath?.trim();
	if (explicit) {
		const absolute = resolve(explicit);
		const writable = isWritableGlobalPromptPath(absolute);
		// A path outside the candidate list is refused rather than silently redirected: reading an
		// arbitrary file through this channel would be a disclosure the endpoint does not offer, and
		// writing one would defeat the containment rule the endpoint exists to enforce.
		if (!writable) {
			throw new ValidationError(
				"Global instruction file must be one of the global prompt candidates inside the home directory",
			);
		}
		return { path: absolute, writable, existed: existsSync(absolute) };
	}
	const absolute = resolve(resolveGlobalInstructionDefault());
	return {
		path: absolute,
		writable: isWritableGlobalPromptPath(absolute),
		existed: existsSync(absolute),
	};
}

function resolveGlobalInstructionDefault(): string {
	const candidates = getGlobalPromptCandidates();
	for (const candidate of candidates) {
		try {
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// Not there — the next candidate may be.
		}
	}
	// Nothing exists yet: create the canonical location rather than the lowest-priority candidate,
	// so a `.claude/CLAUDE.md` appearing later does not silently outrank what the plugin wrote.
	return join(homedir(), ".agents", "AGENTS.md");
}

export interface GlobalInstructionState {
	path: string;
	writable: boolean;
	exists: boolean;
	fileChars: number;
	fileBytes: number;
	hasBlock: boolean;
	blockChars: number;
	blockText: string | null;
	/** Every plugin currently holding a section in this file, this one included. */
	plugins: string[];
	backupPath: string | null;
	maxBlockChars: number;
}

/** Reads the state without modifying anything. */
export function readGlobalInstructionBlock(
	pluginId: string,
	explicitPath?: string,
): GlobalInstructionState {
	const target = resolveGlobalInstructionPath(explicitPath);
	const backupPath = `${target.path}${GLOBAL_INSTRUCTION_BACKUP_SUFFIX}`;
	const state: GlobalInstructionState = {
		path: target.path,
		writable: target.writable,
		exists: target.existed,
		fileChars: 0,
		fileBytes: 0,
		hasBlock: false,
		blockChars: 0,
		blockText: null,
		plugins: [],
		backupPath: existsSync(backupPath) ? backupPath : null,
		maxBlockChars: MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS,
	};
	if (!target.existed) return state;
	const stats = statSync(target.path);
	if (!stats.isFile()) return state;
	const text = readFileSync(target.path, "utf8");
	const span = findBlockSpan(text, pluginId);
	state.fileChars = [...text].length;
	state.fileBytes = stats.size;
	state.hasBlock = span !== null;
	state.blockChars = span ? [...span.text].length : 0;
	state.blockText = span?.text ?? null;
	state.plugins = listInstructionBlockPlugins(text);
	return state;
}

function atomicWrite(path: string, text: string): void {
	const directory = dirname(path);
	mkdirSync(directory, { recursive: true });
	const temp = join(directory, `.narrafork-${process.pid}-${Date.now()}.tmp`);
	writeFileSync(temp, text, "utf8");
	renameSync(temp, path);
}

export interface GlobalInstructionWriteResult {
	path: string;
	changed: boolean;
	createdFile: boolean;
	replaced: boolean;
	backupPath: string | null;
	blockChars: number;
	fileBytes: number;
	fileChars: number;
}

/**
 * Writes `body` into the caller's section, creating or replacing it.
 *
 * The caller owns sizing: this rejects an empty body and one over
 * {@link MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS}, because an oversized section would push the file past
 * the host's read cap and silently truncate whatever the user appended after it.
 */
export function writeGlobalInstructionBlock(
	pluginId: string,
	body: string,
	explicitPath?: string,
): GlobalInstructionWriteResult {
	const text = body.trim();
	if (!text) throw new ValidationError("Instruction block text must not be empty");
	const chars = [...text].length;
	if (chars > MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS) {
		throw new ValidationError(
			`Instruction block is limited to ${MAX_GLOBAL_INSTRUCTION_BLOCK_CHARS} characters`,
		);
	}
	const target = resolveGlobalInstructionPath(explicitPath);
	if (!target.writable) {
		throw new ValidationError(
			"Global instruction file is not writable: it must be one of the global prompt candidates inside the home directory",
		);
	}
	const existing = target.existed ? readFileSync(target.path, "utf8") : "";
	const span = findBlockSpan(existing, pluginId);
	const block = `${blockBeginMarker(pluginId)}\n${text}\n${BLOCK_END_MARKER}`;
	let next: string;
	if (span) {
		next = `${existing.slice(0, span.start)}${block}${existing.slice(span.end)}`;
	} else {
		const head = existing.trimEnd();
		next = `${head}${head ? "\n\n" : ""}${block}\n`;
	}
	let backupPath: string | null = null;
	const backupCandidate = `${target.path}${GLOBAL_INSTRUCTION_BACKUP_SUFFIX}`;
	if (target.existed && !existsSync(backupCandidate)) {
		writeFileSync(backupCandidate, existing, "utf8");
		backupPath = backupCandidate;
	}
	atomicWrite(target.path, next);
	const stats = statSync(target.path);
	return {
		path: target.path,
		changed: next !== existing,
		createdFile: !target.existed,
		replaced: span !== null,
		backupPath,
		blockChars: [...block].length,
		fileBytes: stats.size,
		fileChars: [...next].length,
	};
}

export interface GlobalInstructionClearResult {
	path: string;
	changed: boolean;
	deletedFile: boolean;
	remainingChars: number;
	reason?: "no-file" | "no-block";
}

/** Removes only the caller's section. */
export function clearGlobalInstructionBlock(
	pluginId: string,
	explicitPath?: string,
): GlobalInstructionClearResult {
	const target = resolveGlobalInstructionPath(explicitPath);
	if (!target.existed) {
		return {
			path: target.path,
			changed: false,
			deletedFile: false,
			remainingChars: 0,
			reason: "no-file",
		};
	}
	if (!target.writable) {
		throw new ValidationError("Global instruction file is not writable");
	}
	const existing = readFileSync(target.path, "utf8");
	const span = findBlockSpan(existing, pluginId);
	if (!span) {
		return {
			path: target.path,
			changed: false,
			deletedFile: false,
			remainingChars: [...existing].length,
			reason: "no-block",
		};
	}
	const remainder = `${existing.slice(0, span.start)}${existing.slice(span.end)}`
		.replace(/\n{3,}/g, "\n\n")
		.trimEnd();
	if (!remainder.trim()) {
		const backupPath = `${target.path}${GLOBAL_INSTRUCTION_BACKUP_SUFFIX}`;
		// Only a file the plugin itself created is removed; one the user wrote and emptied stays, so a
		// deliberate empty file is not silently deleted.
		if (!existsSync(backupPath)) {
			unlinkSync(target.path);
			return { path: target.path, changed: true, deletedFile: true, remainingChars: 0 };
		}
		atomicWrite(target.path, "");
		return { path: target.path, changed: true, deletedFile: false, remainingChars: 0 };
	}
	atomicWrite(target.path, `${remainder}\n`);
	return {
		path: target.path,
		changed: true,
		deletedFile: false,
		remainingChars: [...remainder].length,
	};
}
