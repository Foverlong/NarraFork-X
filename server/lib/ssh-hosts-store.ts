/**
 * Where SSH host profiles live: one credential file, `$NARRAFORK_HOME/ssh-hosts.json`.
 *
 * The whole file goes through `secret-store`, so it is AES-256-GCM encrypted unless the
 * operator turned that off — the same treatment provider keys get. A profile list is a
 * sharper target than most settings: it names every machine the operator can reach and
 * carries the passwords and key bodies to reach them, so a copy of one file must not be a
 * copy of the fleet.
 *
 * A file that exists but cannot be decrypted sets `readable = false` and the store refuses
 * to write. Overwriting it would destroy the only copy of credentials that a restored
 * `secret.key` could still open — the same rule `provider-keys.ts` follows.
 */

import type { SshAuthType, SshProxyConfig } from "@shared/ssh-hosts";
import { logger } from "./logger";
import { getNarraforkPath } from "./narrafork-home";
import {
	onSecretEncryptionChange,
	readSecretJSON,
	SecretStoreError,
	writeSecretJSON,
} from "./secret-store";

export const SSH_HOSTS_FILE = "ssh-hosts.json";

export interface StoredSshHost {
	id: string;
	name: string;
	description: string;
	host: string;
	port: number;
	username: string;
	authType: SshAuthType;
	password: string;
	privateKey: string;
	privateKeyPath: string;
	privateKeyPassphrase: string;
	proxy: SshProxyConfig;
	createdAt: string;
	updatedAt: string;
}

export interface SshHostsFile {
	version: 1;
	hosts: StoredSshHost[];
	projectHostAssociations: Record<string, string[]>;
}

const EMPTY: SshHostsFile = { version: 1, hosts: [], projectHostAssociations: {} };

function emptyProxy(): SshProxyConfig {
	return {
		type: "socks5",
		url: "",
		port: 0,
		username: "",
		password: "",
		passwordConfigured: false,
		useSystemProxy: false,
	};
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asPort(value: unknown, fallback: number): number {
	const port = typeof value === "number" ? value : Number.parseInt(asString(value), 10);
	return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : fallback;
}

function parseProxy(raw: unknown): SshProxyConfig {
	const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const type = source.type === "http" ? "http" : "socks5";
	const password = asString(source.password);
	return {
		type,
		url: asString(source.url),
		port: asPort(source.port, 0),
		username: asString(source.username),
		password,
		passwordConfigured: source.passwordConfigured === true || password.length > 0,
		useSystemProxy: source.useSystemProxy === true,
	};
}

function parseHost(raw: unknown): StoredSshHost | null {
	if (!raw || typeof raw !== "object") return null;
	const source = raw as Record<string, unknown>;
	const id = asString(source.id).trim();
	const host = asString(source.host).trim();
	if (!id || !host) return null;
	const authType: SshAuthType =
		source.authType === "privateKey" || source.authType === "keyboardInteractive"
			? source.authType
			: "password";
	const port = asPort(source.port, 22);
	const now = new Date(0).toISOString();
	return {
		id,
		name: asString(source.name).trim() || host,
		description: asString(source.description),
		host,
		port: port >= 1 ? port : 22,
		username: asString(source.username).trim(),
		authType,
		password: asString(source.password),
		privateKey: asString(source.privateKey),
		privateKeyPath: asString(source.privateKeyPath),
		privateKeyPassphrase: asString(source.privateKeyPassphrase),
		proxy: parseProxy(source.proxy),
		createdAt: asString(source.createdAt) || now,
		updatedAt: asString(source.updatedAt) || now,
	};
}

export function parseSshHostsFile(raw: unknown): SshHostsFile {
	if (!raw || typeof raw !== "object") return { ...EMPTY, hosts: [], projectHostAssociations: {} };
	const source = raw as Record<string, unknown>;
	const hosts: StoredSshHost[] = [];
	if (Array.isArray(source.hosts)) {
		for (const entry of source.hosts) {
			const parsed = parseHost(entry);
			if (parsed && !hosts.some((existing) => existing.id === parsed.id)) hosts.push(parsed);
		}
	}
	const associations: Record<string, string[]> = {};
	const rawAssociations = source.projectHostAssociations;
	if (rawAssociations && typeof rawAssociations === "object") {
		for (const [key, value] of Object.entries(rawAssociations as Record<string, unknown>)) {
			if (!Array.isArray(value)) continue;
			const ids = value.filter((item): item is string => typeof item === "string" && !!item.trim());
			if (ids.length > 0) associations[key] = [...new Set(ids)];
		}
	}
	return { version: 1, hosts, projectHostAssociations: associations };
}

export class SshHostStore {
	private data: SshHostsFile = { ...EMPTY };
	private unreadable = false;

	constructor(private readonly path = getNarraforkPath(SSH_HOSTS_FILE)) {
		try {
			this.data = parseSshHostsFile(readSecretJSON(path));
		} catch (error) {
			// Never write over a file we could not read: it is the only copy.
			this.unreadable = true;
			logger.error("SSH host profiles are unreadable; leaving the file untouched", {
				error: error instanceof SecretStoreError ? error.message : String(error),
			});
		}
	}

	/** False when the file exists but could not be read; nothing is saved then. */
	get readable(): boolean {
		return !this.unreadable;
	}

	get filePath(): string {
		return this.path;
	}

	hosts(): readonly StoredSshHost[] {
		return this.data.hosts;
	}

	get(id: string): StoredSshHost | undefined {
		return this.data.hosts.find((host) => host.id === id);
	}

	associations(): Record<string, string[]> {
		return this.data.projectHostAssociations;
	}

	save(host: StoredSshHost): void {
		const index = this.data.hosts.findIndex((existing) => existing.id === host.id);
		const next = [...this.data.hosts];
		if (index >= 0) next[index] = host;
		else next.push(host);
		this.data = { ...this.data, hosts: next };
		this.persist();
	}

	remove(id: string): boolean {
		const next = this.data.hosts.filter((host) => host.id !== id);
		if (next.length === this.data.hosts.length) return false;
		const associations: Record<string, string[]> = {};
		for (const [key, ids] of Object.entries(this.data.projectHostAssociations)) {
			const kept = ids.filter((entry) => entry !== id);
			if (kept.length > 0) associations[key] = kept;
		}
		this.data = { version: 1, hosts: next, projectHostAssociations: associations };
		this.persist();
		return true;
	}

	setAssociations(associations: Record<string, string[]>): void {
		this.data = { ...this.data, projectHostAssociations: associations };
		this.persist();
	}

	/** Rewrite in the current encryption form, called when `settings.secrets.encrypt` flips. */
	rewrite(): void {
		if (this.unreadable) return;
		this.persist();
	}

	private persist(): void {
		if (this.unreadable) {
			logger.warn("Refusing to write SSH host profiles: the existing file could not be read", {
				path: this.path,
			});
			return;
		}
		writeSecretJSON(this.path, this.data);
	}
}

let singleton: SshHostStore | undefined;
let stopRewrite: (() => void) | undefined;

export function getSshHostStore(): SshHostStore {
	if (!singleton) {
		singleton = new SshHostStore();
		stopRewrite = onSecretEncryptionChange(() => singleton?.rewrite());
	}
	return singleton;
}

/** Tests and the data-directory switcher: forget the cached instance. */
export function resetSshHostStoreForTests(): void {
	stopRewrite?.();
	stopRewrite = undefined;
	singleton = undefined;
}

export { emptyProxy as emptySshProxy };
