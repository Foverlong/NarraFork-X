/**
 * SSH tunnels and remote directory listing, shared by the server and the settings UI.
 *
 * A tunnel is a local forward: every connection accepted on `127.0.0.1:LOCAL` becomes an SSH
 * channel to `REMOTE_HOST:REMOTE_PORT` on one connection. It binds loopback only — exposing a
 * tunnel to the LAN would turn a convenience feature into an open relay to whatever the SSH
 * host can reach.
 */

export const SSH_TUNNEL_LIMITS = {
	/** Running or starting tunnels at once. */
	active: 16,
	/** Finished tunnels kept for display before the oldest are dropped. */
	kept: 32,
	/** Bytes of the last transport error kept for diagnosis. */
	detailBytes: 4096,
	/** Connections forwarded at once by one tunnel. */
	channels: 64,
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
	createdAt: string;
	/** When the SSH connection was authenticated and forwarding could start. */
	readyAt: string | null;
	stoppedAt: string | null;
	error: string | null;
	/** The most recent channel error, kept bounded; never contains credentials by design. */
	detail: string | null;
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
	/** Path that was listed, as sent to SFTP. */
	path: string;
	parent: string | null;
	entries: SshRemoteEntry[];
	truncated: boolean;
}
