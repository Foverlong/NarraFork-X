import { SSH_TUNNEL_LIMITS, type SshRemoteEntry, type SshRemoteListing } from "@shared/ssh-tunnels";
import { ValidationError } from "../lib/errors";
import type { SshDirectoryEntry, SshSession } from "../lib/ssh-transport";
import { connectSshHost } from "./ssh-host-service";

/**
 * Remote directory listing for the path picker.
 *
 * This is `SFTP.readdir`, not `ls` piped back through a shell: the entry type comes from the
 * file attributes rather than from a suffix `ls -F` appended, there is no quoting to get wrong
 * in a directory name, and no locale to fight. A `readdir` of a 200k-entry directory is still
 * capped here, after the fact, because SFTP hands over the whole listing in one response.
 *
 * Remote paths are POSIX (SFTP has its own separator), so a Windows-style path is refused
 * instead of being silently mangled into something that happens to exist.
 */

const LIST_TIMEOUT_MS = 15_000;

export function remoteParentPath(path: string): string | null {
	if (path === "/" || path === "") return null;
	const trimmed = path.replace(/\/+$/, "");
	const cut = trimmed.lastIndexOf("/");
	if (cut < 0) return null;
	return cut === 0 ? "/" : trimmed.slice(0, cut);
}

function toEntry(entry: SshDirectoryEntry): SshRemoteEntry {
	return { name: entry.name, type: entry.type === "other" ? "other" : entry.type };
}

export interface ListSshRemoteOptions {
	/** Host id overriding the one in the argument, for callers that already resolved it. */
	session?: SshSession;
}

export async function listSshRemoteDirectory(
	hostId: string,
	requestedPath: string,
	options: ListSshRemoteOptions = {},
): Promise<SshRemoteListing> {
	const path = requestedPath.trim() === "" ? "." : requestedPath.trim();
	if (path.includes("\\")) {
		throw new ValidationError(
			`Remote paths use forward slashes; ${path} looks like a local Windows path`,
		);
	}

	const session = options.session ?? (await connectSshHost(hostId, { timeoutMs: LIST_TIMEOUT_MS }));
	const ownsSession = !options.session;
	try {
		const entries: SshRemoteEntry[] = [];
		let truncated = false;
		for (const entry of await session.readdir(path)) {
			// SFTP servers generally omit these, but a listing that includes them would put
			// "move up" entries in a picker that already has a parent button.
			if (entry.name === "." || entry.name === "..") continue;
			if (entries.length >= SSH_TUNNEL_LIMITS.remoteEntries) {
				truncated = true;
				break;
			}
			entries.push(toEntry(entry));
		}
		entries.sort((a, b) => {
			if (a.type === "dir" && b.type !== "dir") return -1;
			if (b.type === "dir" && a.type !== "dir") return 1;
			return a.name.localeCompare(b.name);
		});
		const absolute = path === "." ? "." : path;
		return { path: absolute, parent: remoteParentPath(absolute), entries, truncated };
	} finally {
		if (ownsSession) session.close();
	}
}
