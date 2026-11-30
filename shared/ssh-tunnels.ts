/**
 * SSH tunnels and remote directory listing, shared by the server and the settings UI.
 *
 * A tunnel is a local forward: `ssh -N -L 127.0.0.1:LOCAL:REMOTE_HOST:REMOTE_PORT`. It is
 * bound to loopback only — exposing a tunnel to the LAN would turn a convenience feature into
 * an open relay to whatever the SSH host can reach.
 */

export const SSH_TUNNEL_LIMITS = {
	/** Running or starting tunnels at once. */
	active: 16,
	/** Finished tunnels kept for display before the oldest are dropped. */
	kept: 32,
	/** Bytes of `ssh` stderr kept for diagnosis. */
	stderrTail: 4096,
	/** Entries returned by one remote directory listing. */
	remoteEntries: 500,
} as const;

export type SshTunnelStatus = "starting" | "running" | "failed" | "stopped";

export interface SshTunnelSummary {
	id: string;
	hostId: string;
	hostName: string;
	status: SshTunnelStatus;
	listenHost: string;
	listenPort: number;
	remoteHost: string;
	remotePort: number;
	pid: number | null;
	createdAt: string;
	/** When the local listener started accepting connections. */
	readyAt: string | null;
	stoppedAt: string | null;
	error: string | null;
	/** Last lines of `ssh` stderr, kept bounded; never contains secrets by design. */
	stderrTail: string | null;
}

export interface CreateSshTunnelInput {
	remoteHost: string;
	remotePort: number;
	/** Fixed local port; omit to let the server pick a free one. */
	listenPort?: number;
}

export function formatSshTunnelEndpoint(tunnel: {
	listenHost: string;
	listenPort: number;
	remoteHost: string;
	remotePort: number;
}): string {
	return `${tunnel.listenHost}:${tunnel.listenPort} → ${tunnel.remoteHost}:${tunnel.remotePort}`;
}

export type SshRemoteEntryType = "dir" | "file" | "link" | "other";

export interface SshRemoteEntry {
	name: string;
	type: SshRemoteEntryType;
}

export interface SshRemoteListing {
	/** Absolute path the remote shell resolved to, not the path that was asked for. */
	path: string;
	parent: string | null;
	entries: SshRemoteEntry[];
	truncated: boolean;
}
