/**
 * `/api/ssh-hosts` — the connection manager.
 *
 * Admin-only, for reads as well as writes. A profile names a machine and says whether a
 * credential exists for it; that is infrastructure inventory, not per-user preference, and
 * NarraFork's device routes draw the same line. A non-admin who needs a host added asks an
 * admin, rather than being able to enumerate every box the instance can reach.
 */
import { Hono } from "hono";
import { NotFoundError, ValidationError } from "../lib/errors";
import {
	createSshHostSchema,
	createSshTunnelSchema,
	sshHostTestSchema,
	sshProjectAssociationsSchema,
	sshRemotePathSchema,
	updateSshHostSchema,
} from "../lib/validators";
import { sshKnownHostTrustSchema } from "../lib/validators/ssh-hosts";
import { assertAdmin } from "../middleware/auth";
import {
	createSshHost,
	deleteSshHost,
	getSshCapabilities,
	getSshHostSummary,
	getSshKnownHostState,
	listSshHosts,
	logSshProbe,
	probeSshHost,
	resetSshKnownHost,
	scanSshKnownHost,
	setProjectHostAssociations,
	trustSshKnownHost,
	updateSshHost,
} from "../services/ssh-host-service";
import { listSshRemoteDirectory } from "../services/ssh-remote-fs-service";
import {
	getSshTunnel,
	listSshTunnels,
	startSshTunnel,
	stopSshTunnel,
} from "../services/ssh-tunnel-service";

export const sshHostRoutes = new Hono();

sshHostRoutes.use("*", async (c, next) => {
	await assertAdmin(c);
	await next();
});

async function body(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
	try {
		return await c.req.json();
	} catch {
		return {};
	}
}

sshHostRoutes.get("/", (c) => c.json(listSshHosts()));

sshHostRoutes.post("/", async (c) => {
	const parsed = createSshHostSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(createSshHost(parsed.data), 201);
});

// Declared before `/:id` so a PUT to the collection cannot be read as a host named
// "associations"; the two differ in method, but the ordering makes the intent explicit.
sshHostRoutes.put("/associations", async (c) => {
	const parsed = sshProjectAssociationsSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(setProjectHostAssociations(parsed.data));
});

/** Declared before `/:id`: the settings page needs it before it knows any host id. */
sshHostRoutes.get("/capabilities", async (c) => c.json(await getSshCapabilities()));

sshHostRoutes.get("/:id", (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	return c.json(getSshHostSummary(id));
});

sshHostRoutes.patch("/:id", async (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	const parsed = updateSshHostSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(updateSshHost(id, parsed.data));
});

sshHostRoutes.delete("/:id", (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	deleteSshHost(id);
	return c.json({ ok: true });
});

sshHostRoutes.post("/:id/test", async (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	const parsed = sshHostTestSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const result = await probeSshHost(id, { timeoutMs: parsed.data.timeoutMs });
	logSshProbe(result);
	return c.json(result);
});

sshHostRoutes.get("/:id/known-host", (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	return c.json(getSshKnownHostState(id));
});

sshHostRoutes.post("/:id/known-host/scan", async (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	const parsed = sshHostTestSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await scanSshKnownHost(id, { timeoutMs: parsed.data.timeoutMs }));
});

sshHostRoutes.post("/:id/known-host/trust", async (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	const parsed = sshKnownHostTrustSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await trustSshKnownHost(id, parsed.data));
});

sshHostRoutes.post("/:id/known-host/reset", (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	return c.json(resetSshKnownHost(id));
});

// ── Tunnels ──────────────────────────────────────────────────────────────────

/** Declared before `/:id` so "tunnels" is never read as a host id. */
sshHostRoutes.get("/tunnels", (c) => c.json({ tunnels: listSshTunnels() }));

sshHostRoutes.delete("/tunnels/:tunnelId", (c) => {
	const tunnelId = c.req.param("tunnelId");
	if (!tunnelId) throw new NotFoundError("SSH tunnel", "");
	return c.json(stopSshTunnel(tunnelId));
});

sshHostRoutes.get("/:id/tunnels", (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	getSshHostSummary(id);
	return c.json({ tunnels: listSshTunnels(id) });
});

sshHostRoutes.post("/:id/tunnels", async (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	const parsed = createSshTunnelSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await startSshTunnel(id, parsed.data), 201);
});

sshHostRoutes.get("/:id/tunnels/:tunnelId", (c) => {
	const tunnelId = c.req.param("tunnelId");
	if (!tunnelId) throw new NotFoundError("SSH tunnel", "");
	return c.json(getSshTunnel(tunnelId));
});

// ── Remote directory listing (path picker) ───────────────────────────────────

sshHostRoutes.get("/:id/remote-fs", async (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	const parsed = sshRemotePathSchema.safeParse({ path: c.req.query("path") });
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await listSshRemoteDirectory(id, parsed.data.path ?? "", { signal: c.req.raw.signal }),
	);
});
