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
	sshHostTestSchema,
	sshProjectAssociationsSchema,
	updateSshHostSchema,
} from "../lib/validators";
import { assertAdmin } from "../middleware/auth";
import {
	createSshHost,
	deleteSshHost,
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
	const parsed = sshHostTestSchema.safeParse(await body(c));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await trustSshKnownHost(id, { timeoutMs: parsed.data.timeoutMs }));
});

sshHostRoutes.post("/:id/known-host/reset", (c) => {
	const id = c.req.param("id");
	if (!id) throw new NotFoundError("SSH host", "");
	return c.json(resetSshKnownHost(id));
});
