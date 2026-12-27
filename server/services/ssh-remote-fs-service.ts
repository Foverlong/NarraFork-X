import { SSH_TUNNEL_LIMITS, type SshRemoteEntry, type SshRemoteListing } from "@shared/ssh-tunnels";
import { AppError, ValidationError } from "../lib/errors";
import { type SshDirectoryEntry, SshFailure, type SshSession } from "../lib/ssh-transport";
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
	const trimmed = path.replace(/\/+$/, "");
	if (!trimmed || trimmed === "." || trimmed === "..") return null;
	const cut = trimmed.lastIndexOf("/");
	if (cut < 0) return ".";
	return trimmed.slice(0, cut).replace(/\/+$/, "") || "/";
}

function toEntry(entry: SshDirectoryEntry): SshRemoteEntry {
	return { name: entry.name, type: entry.type === "other" ? "other" : entry.type };
}

export interface ListSshRemoteOptions {
	/** A borrowed session remains owned by the caller. */
	session?: SshSession;
	signal?: AbortSignal;
	timeoutMs?: number;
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

	const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS;
	const controller = new AbortController();
	const { signal } = controller;
	const stopped = Promise.withResolvers<never>();
	const cancel = (failure: SshFailure) => {
		stopped.reject(failure);
		controller.abort(failure);
	};
	const onAbort = () => cancel(new SshFailure("error", "Remote directory listing cancelled"));
	options.signal?.throwIfAborted();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => {
		cancel(new SshFailure("timeout", `Remote directory listing timed out after ${timeoutMs} ms`));
	}, timeoutMs);
	let owned: SshSession | undefined;
	const read = async () => {
		const session = options.session ?? (await connectSshHost(hostId, { timeoutMs, signal }));
		if (signal.aborted) {
			// A connector can finish even after the caller timed out or left the page.
			if (!options.session) session.close();
			throw signal.reason;
		}
		if (!options.session) owned = session;
		return session.readdir(path, { timeoutMs, signal });
	};
	try {
		const entries: SshRemoteEntry[] = [];
		let truncated = false;
		// One budget across authentication, SFTP channel setup and the directory read.
		for (const entry of await Promise.race([read(), stopped.promise])) {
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
		return { path, parent: remoteParentPath(path), entries, truncated };
	} catch (error) {
		if (error instanceof SshFailure && error.kind === "timeout") {
			throw new AppError(error.message, 504, "SSH_DIRECTORY_TIMEOUT");
		}
		throw error;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
		owned?.close();
	}
}
