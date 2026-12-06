import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import { db, sqlite } from "../../db";
import { terminals } from "../../db/schema";
import type { SessionPayload } from "../../lib/auth";
import { AppError } from "../../lib/errors";
import { resetSshHostStoreForTests } from "../../lib/ssh-hosts-store";
import { SshFailure, type SshSession } from "../../lib/ssh-transport";
import { createSshHostSchema } from "../../lib/validators/ssh-hosts";
import { terminalRoutes } from "../../routes/terminals";
import { BufferManager } from "../../terminal/buffer-manager";
import { dtachService } from "../../terminal/dtach-service";
import * as bunRuntime from "../../terminal/runtime-bun";
import * as portableRuntime from "../../terminal/runtime-pty";
import { handleTerminalWS, type TerminalServerMessage } from "../../websocket/terminal-ws";
import { authMfaStore, authSessionStore, setAuthStores } from "../auth/store";
import { createSshHost, setSshHostTransportForTests, trustSshKnownHost } from "../ssh-host-service";
import { resetTerminalAccessForTest } from "../terminal-access";
import { terminalService } from "../terminal-service";
import { type SshServerFixture, startSshServerFixture } from "./ssh-server-fixture";

type Socket = Parameters<typeof handleTerminalWS.open>[0];
const admin: SessionPayload = { sub: "ssh-admin", role: "admin", iat: 1, exp: 9_999_999_999 };
const ordinary: SessionPayload = { ...admin, sub: "ssh-other", role: "user" };
let actor = admin;
const app = new Hono();
app.use("*", async (c, next) => {
	c.set("auth", { type: "session", user: actor });
	c.set("user", actor);
	await next();
});
app.onError((error) =>
	Response.json(
		{ error: error.message },
		{ status: error instanceof AppError ? error.statusCode : 500 },
	),
);
app.route("/terminals", terminalRoutes);

const sockets: Socket[] = [];
const fixtures: SshServerFixture[] = [];
let home: ReturnType<typeof createIsolatedSshHome>;

async function until(condition: () => boolean, milliseconds = 3000) {
	const deadline = Date.now() + milliseconds;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("SSH lifecycle condition timed out");
		await Bun.sleep(10);
	}
}

async function bounded<T>(promise: Promise<T>, milliseconds = 2500): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Terminal creation waited for authentication")),
					milliseconds,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function socket(user = admin) {
	const messages: TerminalServerMessage[] = [];
	const ws = {
		readyState: 1,
		data: {
			channel: "terminal",
			userId: user.sub,
			userRole: user.role,
			sessionUserId: user.sub,
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			subscribedTerminals: new Set<string>(),
		},
		send(payload: string) {
			messages.push(JSON.parse(payload));
			return payload.length;
		},
		close() {},
	} as unknown as Socket;
	sockets.push(ws);
	handleTerminalWS.open(ws);
	return { ws, messages };
}

function output(messages: TerminalServerMessage[]) {
	return messages
		.flatMap((m) => (m.type === "output" || m.type === "scrollback" ? [m.data] : []))
		.join("");
}

function row(id: string) {
	return db.select().from(terminals).where(eq(terminals.id, id)).get();
}

async function create(hostId: string) {
	return app.request("/terminals", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ sshHostId: hostId }),
	});
}

function profile(port = 22, interactive = true) {
	return createSshHost(
		createSshHostSchema.parse({
			name: "lifecycle-test",
			host: "127.0.0.1",
			port,
			username: "deploy",
			authType: interactive ? "keyboardInteractive" : "password",
			...(interactive ? {} : { password: "pw" }),
		}),
	);
}

beforeEach(() => {
	actor = admin;
	home = createIsolatedSshHome("service-lifecycle");
	resetSshHostStoreForTests();
	setSshHostTransportForTests();
	resetTerminalAccessForTest();
	setAuthStores({
		session: {
			...authSessionStore,
			findSessionState: async (id) => ({
				id,
				role: id === admin.sub ? "admin" : "user",
				tokenVersion: 0,
			}),
		},
		mfa: authMfaStore,
	});
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) handleTerminalWS.close(ws);
	for (const id of terminalService.getAttachedSet()) await terminalService.kill(id);
	await terminalService.shutdownAll();
	for (const fixture of fixtures.splice(0)) await fixture.stop();
	sqlite.run("DROP TRIGGER IF EXISTS fail_ssh_terminal_insert");
	setSshHostTransportForTests();
	resetSshHostStoreForTests();
	resetTerminalAccessForTest();
	cleanDb(sqlite);
	home.restore();
});

afterAll(() => setAuthStores(undefined));

describe("SSH authentication through the actual terminal route and WebSocket handlers", () => {
	test("returns an authorized terminal before keyboard authentication, replays its prompt and accepts the answer", async () => {
		const fixture = await startSshServerFixture({ requireKeyboardInteractive: true });
		fixtures.push(fixture);
		const host = profile(fixture.port);
		await trustSshKnownHost(host.id, { expectedFingerprint: fixture.fingerprint });

		const response = await bounded(create(host.id));
		expect(response.status).toBe(201);
		const terminal = (await response.json()) as { id: string; status: string };
		expect(terminal.status).toBe("running");
		expect(row(terminal.id)?.status).toBe("running");
		expect(terminalService.isAttached(terminal.id)).toBe(true);
		expect(fixture.shellInput).toEqual([]);

		const denied = socket(ordinary);
		await handleTerminalWS.message(denied.ws, { type: "subscribe", terminalIds: [terminal.id] });
		expect(denied.ws.data.subscribedTerminals.has(terminal.id)).toBe(false);
		expect(denied.messages.some((m) => m.type === "error" && m.code === "TERMINAL_NOT_FOUND")).toBe(
			true,
		);
		await handleTerminalWS.message(denied.ws, {
			type: "input",
			terminalId: terminal.id,
			data: "pw\r",
		});

		const client = socket();
		await handleTerminalWS.message(client.ws, { type: "subscribe", terminalIds: [terminal.id] });
		await until(() => output(client.messages).includes("Password: "));
		expect(output(client.messages)).not.toContain("welcome");
		await handleTerminalWS.message(client.ws, {
			type: "input",
			terminalId: terminal.id,
			data: "pw\r",
		});
		await until(() => output(client.messages).includes("welcome"));
		expect(fixture.shellInput).toEqual([]);
		expect(output(client.messages)).not.toContain("pw");
		await handleTerminalWS.message(client.ws, {
			type: "input",
			terminalId: terminal.id,
			data: "hello\r",
		});
		await until(() => fixture.shellInput.join("").includes("hello"));
		await terminalService.kill(terminal.id);
		expect(row(terminal.id)?.status).toBe("exited");
	}, 10000);

	test("ordinary users cannot create SSH terminals, even before authentication starts", async () => {
		const host = profile();
		let connected = false;
		setSshHostTransportForTests({
			connect: async () => {
				connected = true;
				throw new Error("should not connect");
			},
		});
		actor = ordinary;
		const response = await create(host.id);
		expect(response.status).toBe(403);
		expect(connected).toBe(false);
		expect(db.select().from(terminals).all()).toHaveLength(0);
	});

	test("local terminals still wait for shell readiness even if their runtime accepts early input", async () => {
		let ready: () => void = () => {};
		let exit: (code: number | null) => void = () => {};
		let spawned = false;
		const runtime = {
			pid: 1,
			write() {},
			resize() {},
			close() {
				exit(0);
			},
			kill() {
				exit(-1);
			},
			ready: new Promise<void>((resolve) => {
				ready = resolve;
			}),
			inputReady: Promise.resolve(),
			exited: new Promise<number | null>((resolve) => {
				exit = resolve;
			}),
		};
		const local = () => {
			spawned = true;
			return runtime;
		};
		const available = spyOn(dtachService, "isAvailable").mockResolvedValue(false);
		const bun = spyOn(bunRuntime, "spawnBunTerminal").mockImplementation(local);
		const portable = spyOn(portableRuntime, "spawnPortablePty").mockImplementation(local);
		let responded = false;
		const creation = Promise.resolve(
			app.request("/terminals", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
		).then((response) => {
			responded = true;
			return response;
		});
		try {
			await until(() => spawned);
			expect(responded).toBe(false);
			expect(db.select().from(terminals).all()).toHaveLength(0);
			ready();
			const response = await bounded(creation);
			expect(response.status).toBe(201);
			const terminal = (await response.json()) as { id: string };
			expect(terminalService.isAttached(terminal.id)).toBe(true);
			await terminalService.kill(terminal.id);
		} finally {
			ready();
			available.mockRestore();
			bun.mockRestore();
			portable.mockRestore();
		}
	});
	test("untrusted hosts still fail creation without publishing a terminal", async () => {
		const fixture = await startSshServerFixture();
		fixtures.push(fixture);
		const host = profile(fixture.port, false);
		const response = await bounded(create(host.id));
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("not trusted");
		expect(db.select().from(terminals).all()).toHaveLength(0);
		expect(terminalService.getAttachedSet().size).toBe(0);
	});

	test("reports a post-creation authentication failure and persists the exited state", async () => {
		const host = profile();
		setSshHostTransportForTests({
			connect: (_host, options) =>
				new Promise<SshSession>((_resolve, reject) => {
					options?.onKeyboardPrompt?.([{ prompt: "OTP: ", echo: false }], () =>
						reject(new SshFailure("auth-failed", "Authentication refused")),
					);
					options?.signal?.addEventListener("abort", () => reject(new Error("Cancelled")), {
						once: true,
					});
				}),
		});
		const response = await bounded(create(host.id));
		expect(response.status).toBe(201);
		const terminal = (await response.json()) as { id: string };
		const client = socket();
		await handleTerminalWS.message(client.ws, { type: "subscribe", terminalIds: [terminal.id] });
		await until(() => output(client.messages).includes("OTP: "));
		await handleTerminalWS.message(client.ws, {
			type: "input",
			terminalId: terminal.id,
			data: "invalid-code\r",
		});
		await until(() => row(terminal.id)?.status === "exited");
		expect(terminalService.isAttached(terminal.id)).toBe(false);
		expect(client.messages.some((m) => m.type === "error" && m.code === "SSH_STARTUP_FAILED")).toBe(
			true,
		);
		expect(output(client.messages)).toContain("Authentication refused");
		expect(output(client.messages)).not.toContain("invalid-code");
		expect(row(terminal.id)?.exitCode).toBe(255);
		expect(client.messages.some((m) => m.type === "exit" && m.code === 255)).toBe(true);
	});

	test("manual close wins over an exit observer waiting to dispose its buffer", async () => {
		const host = profile();
		let rejectAuthentication: (error: Error) => void = () => {};
		setSshHostTransportForTests({
			connect: (_host, options) =>
				new Promise<SshSession>((_resolve, reject) => {
					rejectAuthentication = reject;
					options?.onKeyboardPrompt?.([{ prompt: "OTP: ", echo: false }], () => {});
				}),
		});
		const response = await bounded(create(host.id));
		expect(response.status).toBe(201);
		const terminal = (await response.json()) as { id: string };
		const client = socket();
		await handleTerminalWS.message(client.ws, { type: "subscribe", terminalIds: [terminal.id] });
		await until(() => output(client.messages).includes("OTP: "));
		let releaseDispose: () => void = () => {};
		const pause = new Promise<void>((resolve) => {
			releaseDispose = resolve;
		});
		let disposing = false;
		let disposeFinished = false;
		const originalDispose = BufferManager.prototype.dispose;
		const disposal = spyOn(BufferManager.prototype, "dispose").mockImplementation(async function (
			this: BufferManager,
			deleteFile?: boolean,
		) {
			if (!deleteFile && !disposing) {
				disposing = true;
				await pause;
				await originalDispose.call(this, deleteFile);
				disposeFinished = true;
				return;
			}
			return originalDispose.call(this, deleteFile);
		});
		try {
			rejectAuthentication(new SshFailure("auth-failed", "Authentication refused"));
			await until(() => disposing);
			const deleted = await app.request(`/terminals/${terminal.id}`, { method: "DELETE" });
			expect(deleted.status).toBe(200);
			expect(row(terminal.id)?.exitCode).toBe(-1);
			releaseDispose();
			await until(() => disposeFinished);
			expect(row(terminal.id)?.exitCode).toBe(-1);
			expect(client.messages.flatMap((m) => (m.type === "exit" ? [m.code] : []))).toEqual([-1]);
		} finally {
			releaseDispose();
			disposal.mockRestore();
		}
	});
	test("deleting a terminal while it waits for authentication aborts its connection", async () => {
		const host = profile();
		let aborted = false;
		setSshHostTransportForTests({
			connect: (_host, options) =>
				new Promise<SshSession>((_resolve, reject) => {
					options?.onKeyboardPrompt?.([{ prompt: "OTP: ", echo: false }], () => {});
					options?.signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(new Error("Cancelled"));
						},
						{ once: true },
					);
				}),
		});
		const response = await bounded(create(host.id));
		expect(response.status).toBe(201);
		const terminal = (await response.json()) as { id: string };
		const deleted = await app.request(`/terminals/${terminal.id}`, { method: "DELETE" });
		expect(deleted.status).toBe(200);
		expect(aborted).toBe(true);
		expect(terminalService.isAttached(terminal.id)).toBe(false);
		expect(row(terminal.id)?.status).toBe("exited");
	});

	test("a failed terminal insert cancels the pending authentication without exposing a runtime", async () => {
		const host = profile();
		let aborted = false;
		setSshHostTransportForTests({
			connect: (_host, options) =>
				new Promise<SshSession>((_resolve, reject) => {
					options?.onKeyboardPrompt?.([{ prompt: "OTP: ", echo: false }], () => {});
					options?.signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(new Error("Cancelled"));
						},
						{ once: true },
					);
				}),
		});
		sqlite.run(
			"CREATE TEMP TRIGGER fail_ssh_terminal_insert BEFORE INSERT ON terminals BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END;",
		);
		const response = await bounded(create(host.id));
		expect(response.status).toBe(500);
		expect(aborted).toBe(true);
		expect(terminalService.getAttachedSet().size).toBe(0);
		expect(db.select().from(terminals).all()).toHaveLength(0);
	});
});
