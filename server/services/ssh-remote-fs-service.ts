import { SSH_TUNNEL_LIMITS, type SshRemoteEntry, type SshRemoteListing } from "@shared/ssh-tunnels";
import {
	requireBatchSshHost,
	runSshRemoteCommand,
	type SshRunner,
	shellQuote,
} from "./ssh-host-service";

/**
 * Remote directory listing for the path picker.
 *
 * `ls -1AF` marks directories with `/`, symlinks with `@`, executables with `*` and so on; the
 * marker is stripped and turned into a type, so the UI can show a folder icon without a second
 * round trip. `cd` runs first so a bogus path reports itself instead of listing something else,
 * and `pwd` reports where the shell actually landed (a symlinked home, for instance).
 *
 * Output is bounded on the remote side with `head`, not after collection: a directory with
 * 200k entries must not travel down the SSH channel before being cut.
 */

const LIST_TIMEOUT_MS = 15_000;
const NOT_A_DIRECTORY = "__NARRAFORK_NOT_A_DIRECTORY__";

export function remoteParentPath(path: string): string | null {
	if (path === "/" || path === "") return null;
	const trimmed = path.replace(/\/+$/, "");
	const cut = trimmed.lastIndexOf("/");
	if (cut < 0) return null;
	return cut === 0 ? "/" : trimmed.slice(0, cut);
}

/** Turn one `ls -F` line into a typed entry. */
export function parseRemoteListingLine(line: string): SshRemoteEntry | null {
	const raw = line.replace(/\r$/, "");
	if (!raw) return null;
	const marker = raw.at(-1) ?? "";
	if (marker === "/") return { name: raw.slice(0, -1), type: "dir" };
	if (marker === "@") return { name: raw.slice(0, -1), type: "link" };
	if (marker === "*" || marker === "=" || marker === "|") {
		return { name: raw.slice(0, -1), type: "other" };
	}
	return { name: raw, type: "file" };
}

export function buildRemoteListCommand(path: string, limit: number): string {
	// `A || B && C` groups as `(A || B) && C`, so a successful `cd` skips the failure branch and
	// still runs `pwd`. The failure branch exits 0 with only the sentinel, which keeps the
	// classification in one place instead of inferring it from an exit code.
	return [
		`{ cd -- ${shellQuote(path)} 2>/dev/null || { echo ${NOT_A_DIRECTORY}; exit 0; }; }`,
		"pwd",
		`LC_ALL=C ls -1AF | head -n ${limit}`,
	].join(" && ");
}

export async function listSshRemoteDirectory(
	hostId: string,
	requestedPath: string,
	options: { runner?: SshRunner } = {},
): Promise<SshRemoteListing> {
	const host = requireBatchSshHost(hostId);
	const path = requestedPath.trim() === "" ? "~" : requestedPath.trim();
	const limit = SSH_TUNNEL_LIMITS.remoteEntries + 1;
	const output = await runSshRemoteCommand(host, buildRemoteListCommand(path, limit), {
		timeoutMs: LIST_TIMEOUT_MS,
		runner: options.runner,
	});
	const lines = output.split("\n");
	const first = (lines.shift() ?? "").trim();
	if (first === NOT_A_DIRECTORY) {
		throw new Error(`Not a directory on the remote host: ${path}`);
	}
	const entries: SshRemoteEntry[] = [];
	let truncated = false;
	for (const line of lines) {
		const entry = parseRemoteListingLine(line);
		if (!entry) continue;
		if (entries.length >= SSH_TUNNEL_LIMITS.remoteEntries) {
			truncated = true;
			break;
		}
		entries.push(entry);
	}
	entries.sort((a, b) => {
		if (a.type === "dir" && b.type !== "dir") return -1;
		if (b.type === "dir" && a.type !== "dir") return 1;
		return a.name.localeCompare(b.name);
	});
	const absolute = first === "" ? path : first;
	return { path: absolute, parent: remoteParentPath(absolute), entries, truncated };
}
