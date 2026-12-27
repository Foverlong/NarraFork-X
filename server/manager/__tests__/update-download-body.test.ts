import { afterEach, describe, expect, test } from "bun:test";
import type { PreparedUpdateIdentity } from "../../../shared/update-identity";
import { downloadUpdate } from "../update-client";
import { MANAGER_UPDATE_DOWNLOAD_LIMIT, managerUpdateDownloadBody } from "../update-download-body";

const originalFetch = globalThis.fetch;
const preparedIdentity: PreparedUpdateIdentity = {
	id: "a".repeat(64),
	version: "1.2.3",
	sha512: Buffer.alloc(64).toString("base64"),
	sizeBytes: 1024,
	sourceIdentity: {
		source: "github",
		repository: "fixture/fork",
		channel: "beta",
		platform: "win-x64",
	},
	recoveryManifestVersions: [1, 2, 3],
};

function complete(identity: unknown) {
	const data = { success: true, version: "1.2.3", preparedIdentity: identity };
	return new Response(`event: complete\ndata: ${JSON.stringify(data)}\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("managerUpdateDownloadBody", () => {
	test("只回传版本、摘要和来源，长发行说明不会顶破 64 KiB", () => {
		const body = managerUpdateDownloadBody({
			version: "1.2.3",
			sha512: `${"a".repeat(86)}==`,
			sourceIdentity: { source: "github", repository: "NarraFork/NarraFork" },
			releaseNotes: "记".repeat(128 * 1024),
			files: [{ url: "https://example.invalid/narrafork", size: 10, sha512: "x" }],
			path: "https://example.invalid/narrafork",
		});
		expect(body).toEqual({
			releaseInfo: {
				version: "1.2.3",
				sha512: `${"a".repeat(86)}==`,
				sourceIdentity: { source: "github", repository: "NarraFork/NarraFork" },
			},
		});
		expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(MANAGER_UPDATE_DOWNLOAD_LIMIT);
	});

	test("下载请求发出去的就是裁剪后的身份", async () => {
		let body = "";
		let tls: unknown;
		globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			body = String(init?.body ?? "");
			tls = (init as { tls?: unknown } | undefined)?.tls;
			return complete(preparedIdentity);
		}) as typeof fetch;

		const outcome = await downloadUpdate(
			"https://127.0.0.1:7779",
			"token",
			{
				version: "1.2.3",
				sha512: "digest",
				releaseNotes: "x".repeat(80_000),
			},
			() => {},
		);

		expect(body).not.toContain("releaseNotes");
		expect(JSON.parse(body)).toEqual({
			releaseInfo: { version: "1.2.3", sha512: "digest" },
		});
		expect(tls).toEqual({ rejectUnauthorized: false });
		expect(outcome).toEqual({ success: true, version: "1.2.3", preparedId: preparedIdentity.id });
	});

	test("缺失、格式错误或版本不一致的身份不能进入应用阶段", async () => {
		for (const identity of [
			undefined,
			null,
			preparedIdentity.id,
			{ ...preparedIdentity, id: "f".repeat(63) },
			{ ...preparedIdentity, id: "G".repeat(64) },
			{ ...preparedIdentity, version: "1.2.4" },
		]) {
			globalThis.fetch = (async () => complete(identity)) as unknown as typeof fetch;
			const outcome = await downloadUpdate("http://127.0.0.1:7779", "token", {}, () => {});
			expect(outcome.success).toBe(false);
		}
	});

	test("没有发布信息时字段留空", () => {
		expect(managerUpdateDownloadBody(null)).toEqual({
			releaseInfo: { version: undefined, sha512: undefined, sourceIdentity: undefined },
		});
	});
});
