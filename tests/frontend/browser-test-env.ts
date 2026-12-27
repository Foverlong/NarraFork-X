/** Windows Chrome needs the OS profile path at startup. Puppeteer still creates
 * a fresh user-data directory, and the isolated Bun test HOME stays untouched. */
export function browserTestEnv() {
	return process.platform === "win32" && process.env.NARRAFORK_ORIGINAL_HOME
		? { ...process.env, USERPROFILE: process.env.NARRAFORK_ORIGINAL_HOME }
		: process.env;
}
