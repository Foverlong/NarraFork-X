/**
 * Configuration management for the update server.
 * Reads/writes config.json, auto-generates on first run.
 */
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import type { ServerConfig, TokenRecord } from "../types";
import { nanoid } from "./id";
import { logger } from "./logger";

export const MAX_MIRROR_STORAGE_BYTES = 32 * 1024 ** 3;

const DEFAULT_CONFIG: ServerConfig = {
	port: 7780,
	host: "localhost",
	dataDir: "./data",
	tokens: [],
	mirrorRepositories: {},
	mirrorRelay: { enabled: false },
	mirrorLimits: {
		quotaBytes: MAX_MIRROR_STORAGE_BYTES,
		minFreeBytes: 256 * 1024 * 1024,
		// Delivery-specific defaults live in ingestAsset; an explicit timeout here is an operator cap.
	},
	storage: { type: "local" },
	cors: { enabled: true, origins: ["*"] },
};

let configPath = "";
let currentConfig: ServerConfig = { ...DEFAULT_CONFIG };

/**
 * Pre-computed token lookup cache: hash → TokenRecord.
 * Rebuilt whenever tokens are added/removed.
 */
let tokenHashMap = new Map<string, TokenRecord>();

function writeConfigAtomically(path: string, config: ServerConfig): void {
	const temporary = `${path}.${crypto.randomUUID()}.tmp`;
	const fd = fs.openSync(temporary, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify(config, null, "\t"), "utf8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temporary, path);
	} catch (error) {
		try {
			fs.unlinkSync(temporary);
		} catch {
			// Preserve the original persistence error.
		}
		throw error;
	}
}

/** Prepare both snapshots before replacing the file; publish neither if persistence fails. */
function installConfig(path: string, config: ServerConfig, persist: boolean): void {
	const tokens = new Map(config.tokens.map((record) => [record.tokenHash, record] as const));
	if (persist) writeConfigAtomically(path, config);
	configPath = path;
	currentConfig = config;
	tokenHashMap = tokens;
}

/**
 * Hash a token string using SHA-256.
 */
async function hashToken(token: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(token);
	const hash = await crypto.subtle.digest("SHA-256", data);
	return Buffer.from(hash).toString("hex");
}

/**
 * Verify a plain token against a stored hash.
 */
export async function verifyToken(plain: string, hash: string): Promise<boolean> {
	const computed = await hashToken(plain);
	return computed === hash;
}

/**
 * Generate a new API token.
 */
function generateTokenString(): string {
	return `nfup_${nanoid(32)}`;
}

/**
 * Initialize configuration. Creates config.json with admin token on first run.
 */
export async function initConfig(path: string): Promise<{ adminToken?: string }> {
	const resolved = resolve(path);
	let raw: string | undefined;
	try {
		raw = fs.readFileSync(resolved, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (raw !== undefined) {
		const parsed = JSON.parse(raw) as Partial<ServerConfig>;
		installConfig(resolved, { ...DEFAULT_CONFIG, ...parsed }, false);
		logger.info("Config loaded", { path: resolved });
		return {};
	}

	// First run — generate admin token
	const adminTokenPlain = generateTokenString();
	const adminTokenHash = await hashToken(adminTokenPlain);

	const adminRecord: TokenRecord = {
		id: `tok_${nanoid(12)}`,
		name: "admin",
		tokenHash: adminTokenHash,
		role: "admin",
		createdAt: new Date().toISOString(),
	};

	fs.mkdirSync(dirname(resolved), { recursive: true });
	installConfig(resolved, { ...DEFAULT_CONFIG, tokens: [adminRecord] }, true);

	logger.info("Config created with admin token", { path: configPath });
	return { adminToken: adminTokenPlain };
}

/**
 * Save current config to disk.
 */
export function saveConfig(): void {
	writeConfigAtomically(configPath, currentConfig);
}

/**
 * Get current config (read-only).
 */
export function getConfig(): Readonly<ServerConfig> {
	return currentConfig;
}

/**
 * Add a new token to the config.
 */
export async function addToken(
	name: string,
	role: "admin" | "upload",
): Promise<{ id: string; token: string }> {
	const plain = generateTokenString();
	const hash = await hashToken(plain);
	const record: TokenRecord = {
		id: `tok_${nanoid(12)}`,
		name,
		tokenHash: hash,
		role,
		createdAt: new Date().toISOString(),
	};
	installConfig(configPath, { ...currentConfig, tokens: [...currentConfig.tokens, record] }, true);
	return { id: record.id, token: plain };
}

/**
 * Remove a token by ID.
 */
export function removeToken(id: string): boolean {
	const tokens = currentConfig.tokens.filter((t) => t.id !== id);
	if (tokens.length === currentConfig.tokens.length) return false;
	installConfig(configPath, { ...currentConfig, tokens }, true);
	return true;
}

/**
 * Find a token record by verifying the plain token.
 * Uses O(1) hash map lookup instead of iterating all tokens.
 */
export async function findTokenByPlain(plain: string): Promise<TokenRecord | null> {
	const hash = await hashToken(plain);
	return tokenHashMap.get(hash) ?? null;
}
