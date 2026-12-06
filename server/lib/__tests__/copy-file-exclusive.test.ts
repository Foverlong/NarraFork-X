import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFileExclusive } from "../copy-file-exclusive";

const homes: string[] = [];
afterEach(async () => {
	for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});
async function fixture() {
	const home = await mkdtemp(join(tmpdir(), "nf-copy-test-"));
	homes.push(home);
	const source = join(home, "source");
	const destination = join(home, "destination");
	const data = Buffer.alloc(256 * 1024, 42);
	await writeFile(source, data);
	return {
		source,
		destination,
		data,
		expectedSha512: createHash("sha512").update(data).digest("base64"),
		maxBytes: data.length,
	};
}
test("exclusive async copy preserves source and bytes while yielding to the loop", async () => {
	const input = await fixture();
	let yielded = false;
	const copying = copyFileExclusive(input.source, input.destination, input);
	queueMicrotask(() => {
		yielded = true;
	});
	await copying;
	expect(yielded).toBe(true);
	expect(await readFile(input.source)).toEqual(input.data);
	expect(await readFile(input.destination)).toEqual(input.data);
});
test("destination collisions never overwrite or delete the existing file", async () => {
	const input = await fixture();
	await writeFile(input.destination, "keep");
	await expect(copyFileExclusive(input.source, input.destination, input)).rejects.toThrow();
	expect(await readFile(input.destination, "utf8")).toBe("keep");
});
test("cancellation and source-policy changes remove only the owned incomplete file", async () => {
	for (const cancel of [false, true]) {
		const input = await fixture();
		const controller = new AbortController();
		let checks = 0;
		await expect(
			copyFileExclusive(input.source, input.destination, {
				...input,
				signal: controller.signal,
				assertCurrent() {
					if (++checks === 4) {
						if (cancel) controller.abort(new Error("cancelled"));
						else throw new Error("source changed");
					}
				},
			}),
		).rejects.toThrow();
		await expect(access(input.destination)).rejects.toThrow();
		expect(await readFile(input.source)).toEqual(input.data);
	}
});
test("a mismatched content hash cannot become a prepared binary", async () => {
	const input = await fixture();
	await expect(
		copyFileExclusive(input.source, input.destination, { ...input, expectedSha512: "wrong" }),
	).rejects.toThrow(/changed/);
	await expect(access(input.destination)).rejects.toThrow();
});
