/**
 * A real SSH server, in-process, for tests.
 *
 * The point of a fixture that speaks the protocol instead of stubbing the client is that the
 * tests exercise the handshake, host-key observation, authentication and channel setup that the
 * production path uses. Nothing here spawns a binary or opens a socket that leaves loopback.
 */
import { Server, type Server as SshServer } from "ssh2";
import { fingerprintSha256 } from "../../lib/ssh-known-hosts";

/**
 * A fixed ed25519 identity for the fixture.
 *
 * Generating one per test made the suite flaky: the encoder and the server-side key parser
 * disagreed about a freshly generated key often enough to fail a run once in a while. A
 * constant keeps the fixture's identity stable and the handshake deterministic. It is a test
 * key: it authenticates nothing outside this fixture.
 */
const FIXTURE_HOST_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz
c2gtZWQyNTUxOQAAACC7V46JMmaWrDOGwZPRg4cTQQO3yKWWjZlJg8yuXn8X5AAA
AIhuJg/SbiYP0gAAAAtzc2gtZWQyNTUxOQAAACC7V46JMmaWrDOGwZPRg4cTQQO3
yKWWjZlJg8yuXn8X5AAAAECHzn6TpzlF8m3kiPZ7go/QgLUmUamfCOP28TNLzTyG
trtXjokyZpasM4bBk9GDhxNBA7fIpZaNmUmDzK5efxfkAAAAAAECAwQF
-----END OPENSSH PRIVATE KEY-----
`;
const FIXTURE_HOST_PUBLIC =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILtXjokyZpasM4bBk9GDhxNBA7fIpZaNmUmDzK5efxfk";

export interface SshServerFixtureOptions {
	/** Password the server accepts. Defaults to `pw`. */
	password?: string;
	/** Answer password authentication only through keyboard-interactive. */
	requireKeyboardInteractive?: boolean;
	/** Accept any publickey offer (for key-file profiles). */
	acceptAnyPublicKey?: boolean;
	/** Output of `exec`. Defaults to empty. */
	execOutput?: string;
	/** Pre-generated OpenSSH private key, to keep a stable identity across restarts. */
	privateKey?: string;
}

export interface SshServerFixture {
	host: string;
	port: number;
	/** `SHA256:…` of the key this server presents. */
	fingerprint: string;
	/** Its OpenSSH private key, so a second fixture can reuse the identity. */
	privateKey: string;
	execCommands: string[];
	shellInput: string[];
	stop(): Promise<void>;
}

export async function startSshServerFixture(
	options: SshServerFixtureOptions = {},
): Promise<SshServerFixture> {
	const password = options.password ?? "pw";
	const keyPair = options.privateKey
		? { private: options.privateKey, public: "" }
		: { private: FIXTURE_HOST_KEY, public: FIXTURE_HOST_PUBLIC };
	const privateKey = keyPair.private;
	const publicBlob = keyPair.public.split(/\s+/)[1] ?? "";
	const fingerprint = publicBlob ? fingerprintSha256(publicBlob) : "";

	const execCommands: string[] = [];
	const shellInput: string[] = [];
	const server: SshServer = new Server({ hostKeys: [privateKey] }, (client) => {
		// A client that refuses the host key aborts the exchange; that is a supported outcome
		// for these tests, so the server-side disconnect must not surface as an uncaught error.
		client.on("error", () => {});
		client.on("authentication", (ctx) => {
			if (ctx.method === "none") {
				ctx.reject(["password", "keyboard-interactive", "publickey"]);
				return;
			}
			if (ctx.method === "publickey" && options.acceptAnyPublicKey) {
				ctx.accept();
				return;
			}
			if (ctx.method === "password") {
				if (options.requireKeyboardInteractive) {
					ctx.reject(["keyboard-interactive"]);
					return;
				}
				if (ctx.password === password) ctx.accept();
				else ctx.reject(["password"]);
				return;
			}
			if (ctx.method === "keyboard-interactive") {
				ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
					if (answers?.[0] === password) ctx.accept();
					else ctx.reject(["keyboard-interactive"]);
				});
				return;
			}
			ctx.reject();
		});
		client.on("ready", () => {
			client.on("session", (accept) => {
				const session = accept();
				session.on("pty", (acceptPty) => acceptPty?.());
				session.on("window-change", (acceptChange) => acceptChange?.());
				session.on("exec", (acceptExec, _reject, info) => {
					const stream = acceptExec?.();
					execCommands.push(info.command);
					stream?.write(options.execOutput ?? "");
					stream?.exit(0);
					stream?.end();
				});
				session.on("shell", (acceptShell) => {
					const stream = acceptShell?.();
					stream?.write("welcome\r\n");
					stream?.on("data", (chunk: Buffer) => {
						shellInput.push(chunk.toString());
						stream.write(`echo:${chunk.toString()}`);
					});
				});
			});
		});
	});

	const port = await new Promise<number>((resolve, reject) => {
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(new Error("The fixture server did not report a port"));
				return;
			}
			resolve(address.port);
		});
	});

	return {
		host: "127.0.0.1",
		port,
		fingerprint,
		privateKey,
		execCommands,
		shellInput,
		async stop() {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
