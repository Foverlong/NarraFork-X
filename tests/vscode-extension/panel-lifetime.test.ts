import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { BackendEndpoint } from "../../vscode-extension/src/discovery";
import { TokenStore } from "../../vscode-extension/src/token-store";

let receive: (message: {
	type: string;
	token?: string;
	shellNonce?: string;
	frameId?: string;
}) => void;
let disposePanel: () => void;
const posted: Array<Record<string, unknown>> = [];
const writes: string[] = [];
const webview = {
	html: "",
	postMessage(message: Record<string, unknown>) {
		posted.push(message);
		return Promise.resolve(true);
	},
	onDidReceiveMessage(handler: typeof receive) {
		receive = handler;
		return { dispose() {} };
	},
};
const panel = {
	webview,
	reveal() {},
	onDidDispose(handler: () => void) {
		disposePanel = handler;
		return { dispose() {} };
	},
};
let resolveUri = async (origin: string) => `${origin}/`;
mock.module("vscode", () => ({
	ViewColumn: { Active: 1 },
	window: { createWebviewPanel: () => panel },
	l10n: { t: (text: string) => text },
}));
mock.module("../../vscode-extension/src/external-uri", () => ({
	resolveWebviewBaseUrl: (origin: string) => resolveUri(origin),
	originOf: (url: string) => new URL(url).origin,
}));
const { NarraForkPanel } = await import("../../vscode-extension/src/panel");
const output = { appendLine() {} } as unknown as Parameters<typeof NarraForkPanel.createOrShow>[2];
const endpoint = (origin: string): BackendEndpoint => ({ origin, source: "configured" });
const nonce = () => /const shellNonce = "([^"]+)"/.exec(webview.html)?.[1] ?? "";
function store(read: (key: string) => Promise<string | undefined>) {
	return new TokenStore({
		get: read,
		async store(key: string) {
			writes.push(key);
		},
		async delete(key: string) {
			writes.push(key);
		},
	} as unknown as ConstructorParameters<typeof TokenStore>[0]);
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
	disposePanel?.();
	posted.length = 0;
	writes.length = 0;
	resolveUri = async (origin) => `${origin}/`;
});
afterAll(() => {
	disposePanel?.();
	mock.restore();
});

test("a token lookup started for A cannot bootstrap the later B shell", async () => {
	let resolveOld!: (value: string) => void;
	const tokenA = `nfs_${"a".repeat(43)}`;
	const tokenB = `nfs_${"b".repeat(43)}`;
	const tokens = store((key) =>
		key.endsWith("https://a.test")
			? new Promise((resolve) => {
					resolveOld = resolve;
				})
			: Promise.resolve(tokenB),
	);
	const instance = await NarraForkPanel.createOrShow(endpoint("https://a.test"), tokens, output);
	const firstNonce = nonce();
	receive({ type: "narrafork.shell-ready", shellNonce: firstNonce });
	await instance.load(endpoint("https://b.test"));
	const secondNonce = nonce();
	resolveOld(tokenA);
	await tick();
	expect(posted).toEqual([]);
	receive({ type: "narrafork.token-changed", shellNonce: firstNonce, token: tokenA });
	expect(writes).toEqual([]);
	receive({ type: "narrafork.shell-ready", shellNonce: secondNonce });
	await tick();
	expect(posted).toEqual([{ type: "narrafork.bootstrap", token: tokenB, shellNonce: secondNonce }]);
});

test("iframe reloads request a fresh bootstrap and ignore a previous document's slow token read", async () => {
	const first = Promise.withResolvers<string>();
	let reads = 0;
	const token = `nfs_${"b".repeat(43)}`;
	const tokens = store(() => (++reads === 1 ? first.promise : Promise.resolve(token)));
	await NarraForkPanel.createOrShow(endpoint("https://a.test"), tokens, output);
	const shellNonce = nonce();
	const ready = (frameId: string) =>
		receive({ type: "narrafork.shell-ready", shellNonce, frameId });
	ready("first");
	ready("first");
	expect(reads).toBe(1);
	ready("second");
	await tick();
	first.resolve(`nfs_${"a".repeat(43)}`);
	await tick();
	expect(posted).toEqual([{ type: "narrafork.bootstrap", token, shellNonce, frameId: "second" }]);
	ready("third");
	await tick();
	expect(posted.at(-1)).toMatchObject({
		type: "narrafork.bootstrap",
		token,
		shellNonce,
		frameId: "third",
	});
});

test("a superseded webview URL lookup cannot commit an obsolete shell or change the current origin", async () => {
	const tokens = store(async () => undefined);
	await NarraForkPanel.createOrShow(endpoint("https://a.test"), tokens, output);
	const firstHtml = webview.html;
	const pending = Promise.withResolvers<string>();
	resolveUri = () => pending.promise;
	let current = true;
	const opening = NarraForkPanel.createOrShow(endpoint("https://b.test"), tokens, output, {
		isCurrent: () => current,
	});
	current = false;
	pending.resolve("https://b.test/");
	await opening;
	expect(webview.html).toBe(firstHtml);
	resolveUri = async (origin) => `${origin}/`;
	await NarraForkPanel.createOrShow(endpoint("https://b.test"), tokens, output);
	expect(webview.html).toContain("https://b.test/");
});

test("a slow load cannot replace the newer shell and disposed lookups cannot send", async () => {
	const tokens = store(async () => undefined);
	const instance = await NarraForkPanel.createOrShow(endpoint("https://a.test"), tokens, output);
	let finishOld!: (url: string) => void;
	resolveUri = (origin) =>
		origin === "https://slow.test"
			? new Promise((resolve) => {
					finishOld = resolve;
				})
			: Promise.resolve(`${origin}/`);
	const slow = instance.load(endpoint("https://slow.test"));
	await instance.load(endpoint("https://b.test"));
	const html = webview.html;
	finishOld("https://slow.test/");
	await slow;
	expect(webview.html).toBe(html);
	disposePanel();
	receive({ type: "narrafork.shell-ready", shellNonce: nonce() });
	await tick();
	expect(posted).toEqual([]);
});
