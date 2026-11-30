import { z } from "zod";

/**
 * Tunnel and remote-listing input.
 *
 * The listen address is not user input: it is always loopback, because a tunnel reachable from
 * the LAN would expose every host the SSH server can reach.
 */
export const createSshTunnelSchema = z
	.object({
		remoteHost: z.string().trim().min(1).max(255),
		remotePort: z.number().int().min(1).max(65535),
		/** Omit to let the server pick a free loopback port. */
		listenPort: z.number().int().min(1).max(65535).optional(),
	})
	.strict();

export const sshRemotePathSchema = z
	.object({
		/** Absolute POSIX path on the remote host; empty means the login directory. */
		path: z.string().max(4096).optional(),
	})
	.strict();
