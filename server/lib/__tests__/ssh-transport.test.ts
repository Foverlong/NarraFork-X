import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import { createIsolatedSshHome } from "../../../tests/ssh-test-home";
import {
	type SshServerFixture,
	startSshServerFixture,
} from "../../services/__tests__/ssh-server-fixture";
import { openSshSession, type SshAuthSpec, type SshSession } from "../ssh-transport";

let sshHome: { restore(): void } | null = null;
let clients: Client[] = [];
let fixtures: SshServerFixture[] = [];
let cleanupSockets: (() => Promise<void>) | undefined;

async function waitFor(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("condition not reached in time");
		await Bun.sleep(5);
	}
}

async function fixtureSpec(keyboard = false): Promise<SshAuthSpec> {
	const fixture = await startSshServerFixture({ requireKeyboardInteractive: keyboard });
	fixtures.push(fixture);
	return {
		host: fixture.host,
		port: fixture.port,
		username: "deploy",
		authType: keyboard ? "keyboardInteractive" : "password",
		password: keyboard ? "" : "pw",
	};
}

beforeEach(() => {
	sshHome = createIsolatedSshHome("ssh-transport");
	clients = [];
	fixtures = [];
	const connect = Client.prototype.connect;
	spyOn(Client.prototype, "connect").mockImplementation(function (
		this: Client,
		config: ConnectConfig,
	) {
		clients.push(this);
		return connect.call(this, config);
	});
});

afterEach(async () => {
	for (const client of clients) client.destroy();
	await cleanupSockets?.();
	cleanupSockets = undefined;
	for (const fixture of fixtures) await fixture.stop();
	mock.restore();
	sshHome?.restore();
	sshHome = null;
});

describe("SSH transport cancellation", () => {
	test("an already aborted signal opens no connection", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			openSshSession(
				{
					host: "127.0.0.1",
					port: 1,
					username: "deploy",
					authType: "password",
					password: "pw",
				},
				{ signal: controller.signal },
			),
		).rejects.toThrow(/cancelled/);
		expect(clients).toHaveLength(0);
	});

	test("aborting a stalled handshake closes its actual socket without waiting for readyTimeout", async () => {
		const sockets: Socket[] = [];
		const server = createServer((socket) => {
			sockets.push(socket);
			socket.on("error", () => {});
			socket.resume();
		});
		cleanupSockets = async () => {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		};
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing server address");
		const controller = new AbortController();
		const remove = spyOn(controller.signal, "removeEventListener");
		const opening = openSshSession(
			{
				host: "127.0.0.1",
				port: address.port,
				username: "deploy",
				authType: "password",
				password: "pw",
			},
			{ signal: controller.signal, timeoutMs: 10_000 },
		);
		await waitFor(() => sockets.length === 1);
		controller.abort();
		await expect(opening).rejects.toThrow(/cancelled/);
		await waitFor(() => sockets[0]?.destroyed === true);
		expect(remove.mock.calls.some(([event]) => event === "abort")).toBe(true);
		expect(clients[0]?.listenerCount("ready")).toBe(0);
		expect(clients[0]?.listenerCount("keyboard-interactive")).toBe(0);
		expect(() => clients[0]?.emit("error", new Error("late socket error"))).not.toThrow();
	});

	test("a real interactive handshake can be cancelled while its prompt is unanswered", async () => {
		const spec = await fixtureSpec(true);
		const controller = new AbortController();
		let prompted = false;
		const opening = openSshSession(spec, {
			signal: controller.signal,
			allowInteractiveAuth: true,
			onKeyboardPrompt: () => {
				prompted = true;
			},
		});
		await waitFor(() => prompted);
		let closed = false;
		clients[0]?.once("close", () => {
			closed = true;
		});
		controller.abort();
		await expect(opening).rejects.toThrow(/cancelled/);
		await waitFor(() => closed);
	});

	test("aborting an authenticated session leaves a separate session usable", async () => {
		const spec = await fixtureSpec();
		const controller = new AbortController();
		const session = await openSshSession(spec, { signal: controller.signal });
		const independent = await openSshSession(spec);
		let closed = false;
		clients[0]?.once("close", () => {
			closed = true;
		});
		controller.abort();
		await waitFor(() => closed);
		await expect(session.openShell({ cols: 80, rows: 24, onData: () => {} })).rejects.toThrow(
			/cancelled/,
		);
		expect((await independent.exec("still connected")).code).toBe(0);
		independent.close();
		session.close();
	});

	test("authentication failure destroys the connection and detaches its abort listener", async () => {
		const spec = await fixtureSpec();
		const controller = new AbortController();
		const remove = spyOn(controller.signal, "removeEventListener");
		const destroy = spyOn(Client.prototype, "destroy");
		const opening = openSshSession(
			{ ...spec, password: "incorrect" },
			{ signal: controller.signal },
		);
		let closed = false;
		clients[0]?.once("close", () => {
			closed = true;
		});
		await expect(opening).rejects.toMatchObject({ kind: "auth-failed" });
		await waitFor(() => closed);
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(remove.mock.calls.some(([event]) => event === "abort")).toBe(true);
		controller.abort();
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(() => clients[0]?.emit("error", new Error("late auth error"))).not.toThrow();
	});

	test("pending openShell rejects on abort and a channel delivered later is destroyed", async () => {
		const spec = await fixtureSpec();
		const controller = new AbortController();
		const session = await openSshSession(spec, { signal: controller.signal });
		let complete!: (error: Error | undefined, stream: ClientChannel) => void;
		spyOn(Client.prototype, "shell").mockImplementation(function (
			this: Client,
			...args: unknown[]
		) {
			complete = args.at(-1) as typeof complete;
			return this;
		});
		const onClose = mock(() => {});
		const opening = session.openShell({ cols: 80, rows: 24, onData: () => {}, onClose });
		controller.abort();
		await expect(opening).rejects.toThrow(/cancelled/);
		const stream = Object.assign(new PassThrough(), { stderr: new PassThrough() });
		complete(undefined, stream as unknown as ClientChannel);
		expect(stream.destroyed).toBe(true);
		expect(() => stream.emit("error", new Error("late channel error"))).not.toThrow();
		expect(onClose).not.toHaveBeenCalled();
		session.close();
	});

	test("a connection error after shell creation notifies its owner once", async () => {
		const spec = await fixtureSpec();
		const session = await openSshSession(spec);
		const onClose = mock(() => {
			session.close();
		});
		await session.openShell({ cols: 80, rows: 24, onData: () => {}, onClose });
		clients[0]?.emit("error", new Error("socket failed"));
		await waitFor(() => onClose.mock.calls.length === 1);
		expect(() => clients[0]?.emit("error", new Error("late socket error"))).not.toThrow();
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	test("connection-wide failure resolves the lifecycle once, retaining the original error", async () => {
		const session = await openSshSession(await fixtureSpec());
		clients[0].emit("error", new Error("connection lost"));
		clients[0].emit("close");
		session.close();
		expect((await session.closed).message).toBe("connection lost");
	});

	test("shell decodes interleaved stdout and stderr independently and flushes once before close", async () => {
		const session = await openSshSession(await fixtureSpec());
		const stream = Object.assign(new PassThrough(), { stderr: new PassThrough() });
		spyOn(Client.prototype, "shell").mockImplementation(function (
			this: Client,
			...args: unknown[]
		) {
			const complete = args.at(-1) as (error: undefined, channel: ClientChannel) => void;
			complete(undefined, stream as unknown as ClientChannel);
			return this;
		});
		const output: string[] = [];
		await session.openShell({
			cols: 80,
			rows: 24,
			onData: (text) => output.push(text),
			onClose: () => output.push("closed"),
		});
		const first = Buffer.from("中文");
		const second = Buffer.from("\u{1f642}");
		stream.emit("data", first.subarray(0, 1));
		stream.stderr.emit("data", second.subarray(0, 2));
		stream.emit("data", first.subarray(1));
		stream.stderr.emit("data", second.subarray(2));
		stream.emit("data", first.subarray(0, 1));
		stream.emit("close", 0);
		stream.emit("error", new Error("late event"));
		stream.emit("data", first);
		expect(output).toEqual(["中文", "\u{1f642}", "\uFFFD", "closed"]);
		session.close();
	});

	test("SFTP deadline covers channel setup and closes a late channel without reading", async () => {
		const session = await openSshSession(await fixtureSpec());
		let complete!: (error: undefined, wrapper: unknown) => void;
		spyOn(Client.prototype, "sftp").mockImplementation(function (this: Client, ...args: unknown[]) {
			complete = args.at(-1) as typeof complete;
			return this;
		});
		await expect(session.readdir(".", { timeoutMs: 20 })).rejects.toMatchObject({
			kind: "timeout",
		});
		const late = Object.assign(new EventEmitter(), {
			end: mock(() => {}),
			readdir: mock(() => {}),
		});
		complete(undefined, late);
		expect(late.end).toHaveBeenCalledTimes(1);
		expect(late.readdir).not.toHaveBeenCalled();
		session.close();
	});

	test("SFTP read timeout and cancellation close only their own channel", async () => {
		const session = await openSshSession(await fixtureSpec());
		const end = mock(() => {});
		const readdir = mock(() => {});
		spyOn(Client.prototype, "sftp").mockImplementation(function (this: Client, ...args: unknown[]) {
			const complete = args.at(-1) as (error: undefined, wrapper: unknown) => void;
			complete(undefined, Object.assign(new EventEmitter(), { end, readdir }));
			return this;
		});
		await expect(session.readdir(".", { timeoutMs: 20 })).rejects.toMatchObject({
			kind: "timeout",
		});
		const controller = new AbortController();
		const reading = session.readdir(".", { signal: controller.signal });
		controller.abort();
		await expect(reading).rejects.toThrow(/cancelled/);
		expect(readdir).toHaveBeenCalledTimes(2);
		expect(end).toHaveBeenCalledTimes(2);
		expect((await session.exec("still alive")).code).toBe(0);
		session.close();
	});

	test("exec bounds stderr accumulation with maxBytes", async () => {
		const spec = await fixtureSpec();
		const session = await openSshSession(spec);
		const stream = Object.assign(new PassThrough(), { stderr: new PassThrough() });
		spyOn(Client.prototype, "exec").mockImplementation(function (this: Client, ...args: unknown[]) {
			const cb = args.at(-1) as (error: Error | undefined, channel: ClientChannel) => void;
			cb(undefined, stream as unknown as ClientChannel);
			queueMicrotask(() => {
				stream.stderr.emit("data", Buffer.alloc(20, 97));
				stream.stderr.emit("data", Buffer.alloc(20, 98));
				stream.emit("close", 0);
			});
			return this;
		});
		try {
			const result = await session.exec("echo err", { maxBytes: 25 });
			expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(25);
			expect(result.stderr).toBe("a".repeat(20));
		} finally {
			session.close();
		}
	});
});

test("private-key read failure happens before allocating a client", async () => {
	await expect(
		openSshSession({
			host: "127.0.0.1",
			port: 22,
			username: "deploy",
			authType: "privateKey",
			privateKeyPath: "missing-test-private-key",
		}),
	).rejects.toThrow(/Cannot read the private key/);
	expect(clients).toHaveLength(0);
});

test("session.close is idempotent and removes the signal listener before a later abort", async () => {
	const spec = await fixtureSpec();
	const controller = new AbortController();
	const destroy = spyOn(Client.prototype, "destroy");
	const remove = spyOn(controller.signal, "removeEventListener");
	const session: SshSession = await openSshSession(spec, { signal: controller.signal });
	session.close();
	session.close();
	controller.abort();
	expect(destroy).toHaveBeenCalledTimes(1);
	expect(remove.mock.calls.some(([event]) => event === "abort")).toBe(true);
});

test("exec deadline covers channel opening and destroys a late channel", async () => {
	const session = await openSshSession(await fixtureSpec());
	let complete!: (error: Error | undefined, channel: ClientChannel) => void;
	spyOn(Client.prototype, "exec").mockImplementation(function (this: Client, ...args: unknown[]) {
		complete = args.at(-1) as typeof complete;
		return this;
	});
	await expect(session.exec("exit 0", { timeoutMs: 30 })).rejects.toMatchObject({
		kind: "timeout",
	});
	const late = Object.assign(new PassThrough(), { stderr: new PassThrough() });
	complete(undefined, late as unknown as ClientChannel);
	expect(late.destroyed).toBe(true);
	expect(() => late.emit("error", new Error("late"))).not.toThrow();
	session.close();
});

test("closing a session settles an exec awaiting its channel callback", async () => {
	const session = await openSshSession(await fixtureSpec());
	spyOn(Client.prototype, "exec").mockImplementation(function (this: Client) {
		return this;
	});
	const pending = session.exec("exit 0", { timeoutMs: 10_000 });
	session.close();
	await expect(pending).rejects.toThrow(/closed/);
});
