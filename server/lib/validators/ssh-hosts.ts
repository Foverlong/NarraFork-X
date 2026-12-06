import {
	DEFAULT_SSH_PORT,
	normalizeSshProjectPathKey,
	SSH_AUTH_TYPES,
	SSH_HOST_LIMITS,
	SSH_PROXY_TYPES,
} from "@shared/ssh-hosts";
import { z } from "zod";

const name = z.string().trim().min(1).max(SSH_HOST_LIMITS.name);
const description = z.string().trim().max(SSH_HOST_LIMITS.description);
const hostname = z.string().trim().min(1).max(SSH_HOST_LIMITS.host);
const username = z.string().trim().max(SSH_HOST_LIMITS.username);
const port = z.number().int().min(1).max(65535);
const privateKeyPath = z.string().trim().max(SSH_HOST_LIMITS.privateKeyPath);

/**
 * Proxy settings for the hop in front of the SSH server.
 *
 * `password` is write-only: a stored value is reported as `passwordConfigured`, never sent
 * back. `port: 0` means "not given", which the profile model treats as a default.
 */
export const sshProxySchema = z
	.object({
		type: z.enum(SSH_PROXY_TYPES).default("socks5"),
		url: z.string().trim().max(SSH_HOST_LIMITS.proxyUrl).default(""),
		port: z.number().int().min(0).max(65535).default(0),
		username: z.string().trim().max(SSH_HOST_LIMITS.username).default(""),
		password: z.string().max(SSH_HOST_LIMITS.password).optional(),
		useSystemProxy: z.boolean().default(false),
	})
	.strict();

export const createSshHostSchema = z
	.object({
		name,
		description: description.optional(),
		host: hostname,
		port: port.default(DEFAULT_SSH_PORT),
		username: username.default(""),
		authType: z.enum(SSH_AUTH_TYPES).default("password"),
		password: z.string().max(SSH_HOST_LIMITS.password).optional(),
		privateKey: z.string().max(SSH_HOST_LIMITS.privateKey).optional(),
		privateKeyPath: privateKeyPath.optional(),
		privateKeyPassphrase: z.string().max(SSH_HOST_LIMITS.privateKeyPassphrase).optional(),
		proxy: sshProxySchema.optional(),
	})
	.strict();

/**
 * A partial update.
 *
 * Every secret field is optional and absent means "keep what is stored" — a settings form
 * that shows only `passwordConfigured` cannot resend the password, and re-sending an empty
 * string must not be read as "erase it". Erasing is explicit: `clearPassword`,
 * `clearPrivateKey`, `clearPrivateKeyPassphrase`.
 */
export const updateSshHostSchema = z
	.object({
		name: name.optional(),
		description: description.optional(),
		host: hostname.optional(),
		port: port.optional(),
		username: username.optional(),
		authType: z.enum(SSH_AUTH_TYPES).optional(),
		password: z.string().max(SSH_HOST_LIMITS.password).optional(),
		privateKey: z.string().max(SSH_HOST_LIMITS.privateKey).optional(),
		privateKeyPath: privateKeyPath.optional(),
		privateKeyPassphrase: z.string().max(SSH_HOST_LIMITS.privateKeyPassphrase).optional(),
		proxy: sshProxySchema.partial().strict().optional(),
		clearPassword: z.boolean().optional(),
		clearPrivateKey: z.boolean().optional(),
		clearPrivateKeyPassphrase: z.boolean().optional(),
	})
	.strict();

export const sshHostTestSchema = z
	.object({
		timeoutMs: z.number().int().min(1000).max(60_000).optional(),
		/** Scan the server's key and report it even when nothing is trusted yet. */
		scanKnownHost: z.boolean().optional(),
	})
	.strict();

export const sshKnownHostTrustSchema = sshHostTestSchema.extend({
	expectedFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
});

/**
 * Project → hosts map, replaced wholesale.
 *
 * Keys are normalized here rather than by the caller: the same directory reaches the API as
 * `D:\work\repo`, `d:/work/repo/` and `/home/me/repo`, and an association that only matches
 * one spelling would look lost after a restart on another platform.
 */
export const sshProjectAssociationsSchema = z
	.object({
		associations: z
			.record(
				z.string().trim().min(1).max(SSH_HOST_LIMITS.privateKeyPath),
				z.array(z.string().trim().min(1).max(64)).max(16),
			)
			.default({}),
	})
	.strict()
	.transform((value) => {
		const associations: Record<string, string[]> = {};
		for (const [key, ids] of Object.entries(value.associations)) {
			const normalized = normalizeSshProjectPathKey(key);
			if (!normalized) continue;
			const unique = [...new Set(ids)];
			if (unique.length > 0) associations[normalized] = unique;
		}
		return { associations };
	});

export type CreateSshHostInput = z.infer<typeof createSshHostSchema>;
export type UpdateSshHostInput = z.infer<typeof updateSshHostSchema>;
export type SshHostTestInput = z.infer<typeof sshHostTestSchema>;
export type SshProjectAssociationsInput = z.infer<typeof sshProjectAssociationsSchema>;
