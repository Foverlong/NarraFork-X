/**
 * Our own host-key trust file.
 *
 * Why not `~/.ssh/known_hosts`: that file belongs to the operator's shell workflow, and
 * accepting a key there on the operator's behalf would silently widen trust for their own
 * `ssh` sessions. NarraFork keeps its own file (`$NARRAFORK_HOME/ssh_known_hosts`), passes
 * it to every connection it makes, and shows its contents in the UI, so "trust this host"
 * is a decision made in one place about one file.
 *
 * Two line shapes are understood:
 *
 *   `host keytype base64blob`   — OpenSSH's own format, still honored on read.
 *   `host SHA256:…`            — a fingerprint record, which is all an in-process client
 *                                 can observe: the negotiated key arrives already hashed,
 *                                 never as a blob to store.
 *
 * Only what NarraFork writes gets written: plain hostnames and `[host]:port` entries, never
 * hashed host fields or wildcard patterns — a pattern we cannot name is a trust decision the
 * UI could not display. Comparison is always fingerprint against fingerprint, so an old
 * OpenSSH-format line and a new fingerprint line describe the same trust.
 *
 * This module touches no network: it maintains the file and computes fingerprints, so it stays
 * unit-testable without a server.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { getNarraforkPath } from "./narrafork-home";
import { writePrivate } from "./secret-store";

export const SSH_KNOWN_HOSTS_FILE = "ssh_known_hosts";

export interface KnownHostEntry {
	/** Host as written, without the `[host]:port` decoration. */
	host: string;
	port: number;
	/** Empty for a fingerprint record, where the key type is unknown. */
	keyType: string;
	/** Empty for a fingerprint record: only the hash is known. */
	keyBase64: string;
	fingerprint: string;
	/** The raw line, kept so a rewrite can preserve lines NarraFork did not author. */
	raw: string;
}

export function knownHostsFilePath(): string {
	return getNarraforkPath(SSH_KNOWN_HOSTS_FILE);
}

/** `SHA256:…` in the form `ssh-keygen -lf` prints, computed from the key blob itself. */
export function fingerprintSha256(keyBase64: string): string {
	const digest = createHash("sha256")
		.update(Buffer.from(keyBase64, "base64"))
		.digest("base64")
		.replace(/=+$/, "");
	return `SHA256:${digest}`;
}

/**
 * The same fingerprint, from the hex digest a client reports for the negotiated host key.
 *
 * ssh2 hands over the SHA-256 of the key blob as lowercase hex; OpenSSH prints it as
 * `SHA256:` + unpadded base64. Converting here keeps one canonical form in the file, so a
 * fingerprint copied from `ssh-keygen -lf` and one observed in-process compare equal.
 */
export function fingerprintFromHexDigest(hex: string): string {
	const digest = Buffer.from(hex.trim().toLowerCase(), "hex");
	return `SHA256:${digest.toString("base64").replace(/=+$/, "")}`;
}

/** How this host is written in the file: bare for 22, bracketed otherwise. */
export function knownHostField(host: string, port: number): string {
	return port === 22 ? host : `[${host}]:${port}`;
}

/** Split an OpenSSH host field into the host and port it names, or null when it is a pattern. */
function parseHostField(field: string): { host: string; port: number } | null {
	if (field.startsWith("|")) return null; // hashed, deliberately not ours
	if (field.startsWith("@")) return null; // marker line, handled by the caller
	const bracketed = /^\[(.+)\]:(\d{1,5})$/.exec(field);
	if (bracketed) {
		const port = Number(bracketed[2]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
		return { host: bracketed[1], port };
	}
	// A comma list or a wildcard names several hosts or matches by pattern; neither can be
	// displayed as one decision, so neither is treated as an entry.
	if (field.includes(",") || field.includes("*") || field.includes("?")) return null;
	return { host: field, port: 22 };
}

export function parseKnownHosts(text: string): KnownHostEntry[] {
	const entries: KnownHostEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const fields = trimmed.split(/\s+/);
		if (fields.length < 2) continue;
		if (fields[0]?.startsWith("@")) continue;
		const target = parseHostField(fields[0] as string);
		if (!target) continue;
		// `host SHA256:…` — an in-process observation, no blob to keep.
		const second = fields[1] as string;
		if (second.startsWith("SHA256:")) {
			if (fields.length > 2) continue;
			entries.push({ ...target, keyType: "", keyBase64: "", fingerprint: second, raw: trimmed });
			continue;
		}
		const keyType = second;
		const keyBase64 = fields[2] as string;
		if (!keyType || !keyBase64) continue;
		entries.push({
			...target,
			keyType,
			keyBase64,
			fingerprint: fingerprintSha256(keyBase64),
			raw: trimmed,
		});
	}
	return entries;
}

export function readKnownHostsFile(): KnownHostEntry[] {
	const path = knownHostsFilePath();
	if (!existsSync(path)) return [];
	return parseKnownHosts(readFileSync(path, "utf8"));
}

export function findKnownHostEntry(
	entries: readonly KnownHostEntry[],
	host: string,
	port: number,
): KnownHostEntry | undefined {
	const wanted = host.trim();
	return entries.find((entry) => entry.host === wanted && entry.port === port);
}

export type KnownHostVerdict =
	| { status: "unknown" }
	| { status: "known"; entry: KnownHostEntry }
	| { status: "changed"; entry: KnownHostEntry };

/**
 * Compare what a server now offers against what was trusted.
 *
 * The comparison is fingerprint-based, because that is the only common form: a blob-line entry
 * has its fingerprint computed on read, an observed key arrives already hashed, and the same
 * key written by another tool must not alarm over base64 padding.
 */
export function judgeKnownHost(
	entries: readonly KnownHostEntry[],
	host: string,
	port: number,
	observed?: { fingerprint?: string; keyBase64?: string },
): KnownHostVerdict {
	const entry = findKnownHostEntry(entries, host, port);
	if (!entry) return { status: "unknown" };
	if (!observed) return { status: "known", entry };
	const observedFingerprint = observed.fingerprint
		? observed.fingerprint.trim()
		: observed.keyBase64
			? fingerprintSha256(observed.keyBase64)
			: "";
	if (!observedFingerprint) return { status: "known", entry };
	return entry.fingerprint === observedFingerprint
		? { status: "known", entry }
		: { status: "changed", entry };
}

function writeEntries(entries: readonly KnownHostEntry[]): void {
	const lines = entries.map((entry) => entry.raw);
	writePrivate(knownHostsFilePath(), `${lines.join("\n")}\n`);
}

/**
 * Record (or replace) the key trusted for one host and port.
 *
 * Replacement is per host+port rather than per key type: a server offering three key types
 * would otherwise leave two stale entries behind after a rotation, and `StrictHostKeyChecking`
 * would then accept whichever one still matched.
 */
export function trustKnownHost(entry: {
	host: string;
	port: number;
	keyType: string;
	keyBase64: string;
}): KnownHostEntry {
	const host = entry.host.trim();
	const port = entry.port;
	const keyBase64 = entry.keyBase64.trim();
	const keyType = entry.keyType.trim();
	const recorded: KnownHostEntry = {
		host,
		port,
		keyType,
		keyBase64,
		fingerprint: fingerprintSha256(keyBase64),
		raw: `${knownHostField(host, port)} ${keyType} ${keyBase64}`,
	};
	const kept = readKnownHostsFile().filter(
		(existing) => !(existing.host === host && existing.port === port),
	);
	writeEntries([...kept, recorded]);
	return recorded;
}

/**
 * Record the fingerprint trusted for one host and port.
 *
 * Replaces any existing entry for that host+port, for the same reason key rotation does: a
 * stale line would let the old key keep matching.
 */
export function trustKnownHostFingerprint(entry: {
	host: string;
	port: number;
	fingerprint: string;
}): KnownHostEntry {
	const host = entry.host.trim();
	const recorded: KnownHostEntry = {
		host,
		port: entry.port,
		keyType: "",
		keyBase64: "",
		fingerprint: entry.fingerprint.trim(),
		raw: `${knownHostField(host, entry.port)} ${entry.fingerprint.trim()}`,
	};
	const kept = readKnownHostsFile().filter(
		(existing) => !(existing.host === host && existing.port === entry.port),
	);
	writeEntries([...kept, recorded]);
	return recorded;
}

/** Forget the key trusted for one host and port. Returns how many lines were removed. */
export function resetKnownHost(host: string, port: number): number {
	const wanted = host.trim();
	const entries = readKnownHostsFile();
	const kept = entries.filter((entry) => !(entry.host === wanted && entry.port === port));
	const removed = entries.length - kept.length;
	if (removed > 0) writeEntries(kept);
	return removed;
}
