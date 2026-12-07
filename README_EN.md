# NarraFork-X

[简体中文](README.md) · English

**A self-hosted workspace for AI conversations, code, terminals, and remote machines.**

NarraFork-X is a maintained fork of [NarraFork](https://github.com/NarraFork/NarraFork) for individual developers and teams. Connect model providers, organize agents, manage task context, review code changes, and work with local or remote environments from a browser. This fork maintains its own source, Releases, and update index while preserving upstream licensing and contribution history.

[Download](https://github.com/Foverlong/NarraFork-X/releases) · [Quick Start](#quick-start) · [SSH Hosts and Terminals](#ssh-hosts-and-terminals) · [Prompts and Model Configuration](#prompts-and-model-configuration) · [Privacy Redaction](#privacy-redaction) · [Development and Releases](#development-and-releases) · [Documentation](#documentation)

![Conversation and file preview example](docs/images/overview.png)

## This Fork at a Glance

**The current release is v0.9.21, paired with executor 0.9.10.** Application binaries are available for eight Windows, Linux and macOS targets on the **Beta / Pre-release** channel. Executables retain the `narrafork-*` names, and the default data directory remains `~/.narrafork/`.

### Verified Build Status

On **December 7, 2026**, application v0.9.21 and executor 0.9.10 were published from source commit [`63537e5`](https://github.com/Foverlong/NarraFork-X/commit/63537e54fdf0c25402405524bd536823f8cfa9b4):

| Scope | Commit | Result |
| --- | --- | --- |
| Application: full CI, eight platform builds, native smoke checks, release bundle and update index | `63537e5` | [All passed and published](https://github.com/Foverlong/NarraFork-X/actions/runs/47777137503) |
| Plugins: security on three platforms, contracts, upgrade/rollback, iframe isolation and release integrity | `63537e5` | [All passed](https://github.com/Foverlong/NarraFork-X/actions/runs/47774922754) |
| Executor: six platform builds and native smoke checks, original artifact recovery and public asset verification | `63537e5` | [All passed and published](https://github.com/Foverlong/NarraFork-X/actions/runs/47776144092) |

**[Application v0.9.21](https://github.com/Foverlong/NarraFork-X/releases/tag/v0.9.21) and [executor 0.9.10](https://github.com/Foverlong/NarraFork-X/releases/tag/executor-v0.9.10) are available for download.** The application Release has 36 assets covering eight binaries, metadata, delta patches, checksum files and the standalone remote frontend. The Beta update index points to 0.9.21. Check the version, source commit and checksum when downloading.

### Features in This Release

The table and new features below apply to v0.9.21. Features in older Releases depend on their build commits.

| Focus | Available functionality |
| --- | --- |
| SSH host management | Store connections, passwords and private keys; inspect and trust host fingerprints; test connections and open SSH terminals |
| SSH utilities | Read-only SFTP directory browsing and local port forwarding bound to the server's loopback interface |
| Prompt settings | Instance defaults and per-model overrides, with previews for importing UTF-8 files to replace or append to drafts |
| Reusable instructions | A prompt library, project prompt editor, and separately managed project and global instruction files |
| Privacy redaction | Optional Magpie-style outbound redaction, built-in secret and personal-data rules, custom words and rules, live testing and response restoration |
| Accounts and permissions | Clear stale caches on account changes, enforce current OAuth project access, and check authorization during revocation and subagent cancellation |
| Data import | Merge SQLite snapshots in a separate Worker with rollback and cancellation support |
| Independent distribution | Eight application targets across Windows, Linux and macOS, with a separate six-platform executor release |
| Component alignment | v0.9.21 pins executor 0.9.10, including the shell-disabled permission fix for legacy Git RPC handlers |

### Workspace Capabilities

| Capability | What it supports |
| --- | --- |
| Multiple conversations | Arrange conversation, file and terminal panels side by side; save and restore layouts |
| Multiple agents and models | Delegate exploration, implementation and review; choose models by task; message or take over subagents |
| Context management | Fork from earlier messages; inspect, edit and undo compaction summaries for longer tasks |
| Code and Git | Browse and edit files, search code, inspect diffs, and work with branches, worktrees and change groups |
| Terminals and browser tools | Run commands, retain interactive terminal sessions, and enable web or browser tools as configured |
| Plans and tasks | Review implementation steps before execution and track progress; optional outline views organize blocks and task trees |
| Access control | Manage access by user, conversation, directory and command, with tool authorization and dangerous-operation checks |
| Extensions | Combine Skills, routines, MCP tools and plugins into reusable workflows |
| Team collaboration | Share projects and knowledge, exchange messages, delegate tasks and manage team work items |
| Remote devices | Connect an executor so file and command tools run on a selected machine |
| Integrations | VS Code, OAuth / External API, and configured messaging channels |
| Mobile access | Follow tasks, send messages and use conversation actions on a phone; Simplified Chinese and English interfaces |

## Quick Start

### Download and Run

Open [Foverlong/NarraFork-X Releases](https://github.com/Foverlong/NarraFork-X/releases). Prebuilt executables do not require Bun. Git is required for project and version operations, and model calls require your own provider account or API credentials.

Download from Assets on the [v0.9.21 Release page](https://github.com/Foverlong/NarraFork-X/releases/tag/v0.9.21), or use the direct links below:

| Operating system and architecture | File |
| --- | --- |
| Windows x64 | [narrafork-0.9.21-windows-x64.exe](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-windows-x64.exe) |
| Windows x64 baseline | [narrafork-0.9.21-windows-x64-baseline.exe](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-windows-x64-baseline.exe) |
| Windows ARM64 | [narrafork-0.9.21-windows-arm64.exe](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-windows-arm64.exe) |
| Linux x64 | [narrafork-0.9.21-linux-x64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-linux-x64) |
| Linux x64 baseline | [narrafork-0.9.21-linux-x64-baseline](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-linux-x64-baseline) |
| Linux ARM64 | [narrafork-0.9.21-linux-arm64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-linux-arm64) |
| macOS Intel | [narrafork-0.9.21-macos-x64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-macos-x64) |
| macOS Apple Silicon | [narrafork-0.9.21-macos-arm64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-macos-arm64) |

Each target has passed its build and native smoke verification. You can also run from source using the steps below or compile a binary with the [Build Guide](docs/BUILD.md).

`baseline` is a separately provided x64 build target. Passing tests on a modern runner does not establish compatibility with every older CPU. See [Build Guide](docs/BUILD.md) and [Release Guide](docs/RELEASE.md) for platform and signing details.

On Windows, run the downloaded `.exe` directly or use PowerShell:

```powershell
.\narrafork-0.9.21-windows-x64.exe
```

For Linux x64:

```sh
chmod +x ./narrafork-0.9.21-linux-x64
./narrafork-0.9.21-linux-x64
```

On macOS, make the corresponding `macos-x64` or `macos-arm64` file executable before running it.

Open `http://localhost:7778` after startup; the startup log is authoritative if your address differs.

Each executable has a matching `.metadata.json` recording its version, source commit and digests. The v0.9.21 Release supplies `narrafork-0.9.21-SHA256SUMS` and `narrafork-0.9.21-checksums.txt`. Use the checksum file from **the same Release** as your executable and compare it with PowerShell's `Get-FileHash -Algorithm SHA256`.

### Initial Setup

1. Open the workspace and register an account. The first registered user becomes an administrator.
2. Configure credentials, available models and a default model under **Settings → Providers / Models**.
3. Choose an existing working directory and create a conversation. Git repositories provide project association and version operations.
4. Optionally configure defaults under **Settings → Prompts** and remote connections under **Settings → SSH**.
5. Check the conversation's permission mode, submit a task, and review tool output, code changes and terminal activity.

New conversations currently default to “Allow all,” while directory rules, execution permissions and dangerous-operation checks still apply. Select a mode appropriate for your working directories and collaborators.

A useful first task is:

> Read this repository and explain its entry points, main modules and testing workflow. Propose implementation steps and wait for my confirmation before editing code.

### Run from Source

Install Git and **Bun 1.4.3**, the version pinned in [package.json](package.json), then run:

```sh
git clone https://github.com/Foverlong/NarraFork-X.git
cd NarraFork-X
bun install --frozen-lockfile
bun run build
bun run start
```

`bun run build` generates the frontend. `bun run start` builds a frozen local runtime and starts the service; migrations run during backend startup. You can reuse the runtime path printed in the log for later starts. See [Local Runtime](docs/BUILD.md#本机稳定运行).

Use `bun run dev:all` for source development. `bun run start:dev` runs a source backend alongside Vite. These modes serve different purposes from the frozen runtime; see the [Build Guide](docs/BUILD.md).

## SSH Hosts and Terminals

**Entry points: Settings → SSH (`/settings/ssh`) and the SSH session menu in a conversation's terminal panel.** Managing hosts and creating SSH terminals require an administrator. Once a terminal belongs to a conversation, subsequent access follows that conversation's permissions.

SSH runs through the in-process `ssh2` client. The NarraFork host does not need `ssh`, `sshpass` or `ssh-keyscan`, and credentials do not need to be placed in command-line arguments.

### Connect to a Host

1. Add a connection name, hostname, port and username.
2. Choose password, private-key or interactive authentication. Encrypted private keys can use a passphrase. A private-key file path refers to the server running NarraFork.
3. Scan the host fingerprint, verify it and explicitly trust it. Unknown or changed host keys prevent connection; scanning alone does not establish trust.
4. Test the connection and inspect network, authentication, passphrase or host-key errors.
5. Open the SSH session menu in a conversation's terminal and select the host to enter its remote shell.

Host credentials are encrypted by the secret store by default. The interface reports whether a credential is configured without returning saved passwords or private-key bodies. Host trust is stored in NarraFork's own `ssh_known_hosts`, separately from the operator's OpenSSH trust file.

### Directory Browsing and Port Forwarding

- **Remote directories:** list directories through SFTP to inspect and select paths. This is currently a read-only directory listing.
- **Local forwarding:** forward `127.0.0.1:<local-port>` on the machine running NarraFork to a host and port reachable through the SSH connection. Inspect tunnel status or stop it from the interface.
- **Interactive authentication:** SSH terminals can relay password or OTP challenges. An unattended connection test may report that interactive authentication is required.

When NarraFork runs on a server, the tunnel listens on that server's loopback interface, not on the laptop or phone displaying the page.

### Current Limits

| Area | Current behavior |
| --- | --- |
| SOCKS5 / HTTP proxy settings | Editable and persisted, but not connected to the outbound SSH transport; proxy or jump-host routing is not available through these fields |
| Project-to-host associations | Associations can be saved; the terminal menu still lists all hosts, without project filtering or automatic default selection |
| SFTP transfers | Directory browsing only; no file upload, download or deletion interface |
| Forwarding modes | Local forwarding only; no remote forwarding or dynamic SOCKS forwarding |
| Agent working directory | Opening an SSH terminal does not move file tools to the remote machine; use remote devices for remote file and command execution |

See [SSH Host Management](docs/SSH_HOSTS.md) for storage, connection behavior and API details.

## Prompts and Model Configuration

**Entry point: Settings → Prompts (`/settings/prompts`).** These administrator-managed settings apply across the instance to conversations that inherit them.

### Base Prompt Precedence

| Priority | Source | Applies when |
| --- | --- | --- |
| 1 | Conversation `systemPrompt` field | A prompt was supplied through the creation API, a subagent template or another field-setting path |
| 2 | Per-model override | The model actually running has an enabled, nonempty override |
| 3 | Instance default | Neither the conversation nor the model supplies an override |

This selects a base prompt; it does not concatenate all three. Project instructions, global instruction files, tool rules and permission constraints are composed separately by the workspace.

The standard conversation interface currently has no separate `systemPrompt` editor. The interface exposes instance defaults, model overrides, project instructions and the prompt library.

To configure prompts:

1. Put shared preferences, such as response language, verification expectations and reporting style, in the default prompt.
2. Add a model override, select the full model identifier and enter model-specific instructions.
3. Enable, disable or remove overrides as needed, then save.
4. For repository-specific instructions, open the project prompt editor from the new-conversation dialog and save the file separately.

The settings page in current main offers **Import file** on both the default prompt and model cards. Choose a UTF-8 `.txt`, `.md` or `.markdown` file (up to 1 MiB), preview it, then replace or append to the draft before saving. Files are read locally in the browser; cancellation or a read failure leaves the existing draft intact. The page reports unsaved changes, field problems and save failures.

Model identifiers match exactly after trimming whitespace and ignoring case. Similar model names do not inherit each other's overrides. The first enabled matching entry is selected in configuration order. If that entry is blank, or no entry matches, the instance default applies. Disabled entries are skipped, so a later entry for the same model may still apply.

Saved changes apply to the next model request without restarting; a conversation's own prompt continues to take precedence. Only an unset conversation prompt inherits defaults; an explicitly stored empty string also counts as a conversation override.

### Prompt Library and Project Instructions

- **Routines → Prompt Library** stores reusable task text. Apply it through the project prompt editor in the new-conversation dialog: insert or replace text, then save the file separately. Applying an entry copies its text; changing the template does not update previously applied text.
- **Project instruction files** hold repository conventions. The first existing file in the working directory is selected in this order: `AGENTS.override.md`, `AGENTS.md`, `AGENT.md`, `CLAUDE.md`.
- The **global prompt tab under Routines** edits a global instruction file. It is separate from the instance-default base prompt under Settings → Prompts.

The instance default and per-model prompt bodies no longer have the previous field-level length cap. Model context and request limits still apply. Conversation prompts and prompt-library entries currently each have a **10,000-character** limit. Repository instructions and on-demand Skills can hold rules intended for longer-term reuse.

## Privacy Redaction

**Entry point: Settings → Privacy Redaction (`/settings/redaction`). Administrators configure it, and it is disabled by default.** Current main integrates Magpie-style rules that replace matched sensitive content before integrated model requests are sent and restore known placeholders in responses.

- **Secrets and credentials:** recognize API keys, private keys, JWTs/tokens, URL passwords and common configuration secrets.
- **Personal data:** enable email, mobile phone, identity-card and bank-card categories independently.
- **Custom rules:** configure sensitive words, case and whole-word matching, an allowlist, and up to 32 prefix or regular-expression rules.
- **Live testing:** test the current draft without saving, inspect masked text, restored text and matched entries, then save the configuration.

Redaction uses HMAC placeholders and supports restoration across streaming chunks. Rules execute in a separate Worker. Coverage depends on configured rules and matching scope, so test representative data formats first. This feature does not replace local data encryption or access controls.

## Conversations, Agents and Context

### Workspaces and Delegation

Drag conversations into a workspace to view discussions, files and terminals side by side. A primary agent can delegate exploration, implementation and review. You can also open a subagent's conversation to clarify requirements or take over. Models come from configured providers and can be selected by task; the application includes no model service credits.

![Conversations and development panels arranged side by side](docs/images/workspace.png)

Conversation Dynamic Spec files can track task progress. When enabled, the outline offers blocks, task trees and plan review. **The outline is disabled by default** and is an optional task organization mode.

### Forks and Compaction

Fork from a historical message to explore different approaches from shared context. Database references reuse shared messages instead of copying an entire transcript for each branch.

Compaction leaves a visible marker. Earlier messages remain available to people; the summary can be edited, and compaction can be undone. These controls work alongside delegation, takeover and workspace layouts for longer development tasks.

![Forking from a historical message](docs/images/fork-from-message.png)

### Tools and Extensions

The workspace includes file editing, code search, structural code inspection, terminals and Git operations. Structural analysis requires the corresponding language parser, managed under **Settings → Structural Parsing**. Browser automation also needs a working browser environment.

Skills store reusable task instructions. Routines manage manual, automatic-discovery and resident tool modes. MCP connects external tools, and plugins add model, search, tool, command or interface contributions. Administrators manage plugin installation, activation and removal. Available tools remain subject to configuration, permissions and device capabilities.

The knowledge base supports collections, revision history, personal drafts and publication review, with access controlled by clearance and tags. Teams can exchange in-app messages and coordinate work items and branches; the work-item team feature currently requires SQLite.

The VS Code / code-server extension opens a running workspace in an editor panel; the backend must still be deployed separately. OAuth / External API and messaging channels can be configured as needed. Relevant guides are linked below.

## Remote Workflows

| Method | Typical use | Prerequisite |
| --- | --- | --- |
| Browser access to an instance | Continue the same workspace from another computer or phone | Configure listening address, network access, authentication and HTTPS |
| SSH sessions | Use an existing SSH server's shell and local port forwards | An administrator configures the host and verifies its fingerprint |
| Remote execution devices | Run agent file, command and terminal tools on a selected device | Register a device under **Settings → Devices** and install its executor |
| remote-peer / standalone remote frontend | Remote access scenarios requiring separate deployment | Explicitly enable remote access and configure infrastructure such as a WSS coordination service |

Interactive terminals on remote execution devices depend on device capabilities. **Remote Windows devices currently do not support interactive PTY terminals**; local Windows terminals are a separate feature.

remote-peer is an independent, optional component. Remote access is disabled by default, and the default configuration does not download or launch it. Once installed, configured and enabled, the component starts with the service. The standalone remote frontend covers a limited set of pages such as login, projects and conversations. Publishing its component and archive does not automatically configure connectivity or provide the complete workspace interface. See [Remote Access Design](docs/WEBRTC_REMOTE_ACCESS_DESIGN.md) and [Remote Frontend Builds](docs/BUILD.md#远程专用前端与本地静态托管m2).

## Updates, Data and Deployment

### This Repository's Update Source

Check the source under **Settings → About (`/settings/about`)**. A fresh installation built from this repository defaults to `Foverlong/NarraFork-X`; a source explicitly saved by an existing installation is preserved.

v0.9.21 belongs to the **Beta** channel. The Stable channel will not offer it as a stable update. Download it from its Release or select Beta. This repository's `narrafork-updates` branch holds its own update index.

Application and auxiliary releases are separate:

| Component used by v0.9.21 | Tag | Purpose |
| --- | --- | --- |
| helpers | `helpers-v1.0.0` | ripgrep / zstd tools |
| executor | `executor-v0.9.10` | Remote execution devices |
| remote-peer | `remote-peer-v0.2.0-alpha.3` | Optional remote access component |

Auxiliary tools are acquired at pinned component versions when needed. Copying only an application Release does not supply those component releases. An independent update server must provide the corresponding versions and components; a failed download does not automatically switch to the upstream repository.

### Data and Backups

The default SQLite database, settings and credentials live in `~/.narrafork/`. Use `NARRAFORK_HOME` for a separate data directory. Backups and migrations must preserve the `secret.key` needed to decrypt credentials; encrypted configuration files alone cannot restore them.

Back up data before upgrading. Follow [Data Import and Export](docs/DATA_PORTABILITY.md) for migration between instances. Model requests send the required conversations, code and tool output to the configured service. Self-hosting describes where the workspace and data storage run; inference location depends on your model configuration.

### Networking and Runtime

The default listener is `localhost:7778`. Before remote access, configure the server's listening and access settings, initialize the administrator account, and set up HTTPS and access control. Consult startup logs after changing the port.

Do not share one live database between two instances. File and command approvals are application controls, not operating-system account isolation. During source development, preserve running instances so loading changes does not interrupt active work.

## Development and Releases

### Common Commands

| Command | Purpose |
| --- | --- |
| `bun run dev:all` | Start the source backend and Vite; default ports are 7778 / 41221 |
| `bun run build` | Build frontend and bundled plugin resources |
| `bun run build:runtime --frontend` | Build a frozen local runtime |
| `bun run start` | Build and start the frozen runtime |
| `bun run start:dev` | Run a source backend alongside Vite |
| `bun run build:cross` | Build all application targets |
| `bun run build:windows` / `bun run build:linux` / `bun run build:macos` | Build targets for one operating system |
| `bun run build:remote` | Build a standalone remote frontend package |
| `bunx @biomejs/biome check .` | Code style and static checks |
| `bunx tsgo --noEmit` | TypeScript checks |
| `bun test --isolate <test-file-path>` | Run relevant tests in isolation |

Prefer tests related to your change locally; CI runs the full suite in shards. See [Development Conventions](CLAUDE.md), [Build Guide](docs/BUILD.md) and [Testing Guidelines](docs/TESTING.md) for dependencies, migrations and generated files.

### Release Process

1. Prepare the version and bilingual changelog, reviewing actual application and component source changes.
2. Bump independent component pins when production inputs change, and publish matching components while preserving existing public assets.
3. Push version commits and tags, then use `.github/workflows/release.yml` for tests, eight-platform builds and native checks.
4. Reuse a successful build's `source_run_id`, complete the `release` Environment review and publish those original artifacts.
5. Verify the public Release, checksums and update index. Publication is complete after readback verification succeeds.

A fork's first publication also needs its own auxiliary releases and a `release` Environment with required reviewers and a policy allowing only the default branch. If the upstream `narrafork-updates` branch was copied, archive it before freeing the canonical index branch so this repository's publisher can create an index with the correct identity. See [Release Guide](docs/RELEASE.md) for details and recovery procedures.

For a Windows rebuild without a version change, use the [Windows rebuild workflow](.github/workflows/windows-rebuild.yml). It retains the version from `package.json` and distinguishes builds by source commit. Verification mode does not publish by default; publication mode creates a separate `windows-rebuild-<version>-<commit>` prerelease after the `release` Environment review. Passing source CI still requires a separate packaging and publication run before new binaries are available.

### Repository Layout

```text
frontend/          Browser workspace, settings, editor and terminals
server/            HTTP / WebSocket services, agents and business logic
shared/            Shared types, protocols and component versions
remote-executor/   Go remote executor
remote-peer/       Optional Go remote access component
vscode-extension/  VS Code extension
examples/plugins/  Example plugins
server/builtin-plugins/ Bundled plugins
scripts/           Development, build, verification and release scripts
changelogs/        Bilingual release notes
knowledge/         Repository knowledge linked to implementation
docs/              Feature, deployment and development documentation
```

The main stack is Bun, TypeScript, React, Mantine, Hono, Drizzle ORM and SQLite. Remote components use Go.

## Documentation

| Topic | Guide |
| --- | --- |
| Building and running | [Build Guide](docs/BUILD.md) |
| Releases and upgrades | [Release Guide](docs/RELEASE.md), [v0.9.21 Notes](changelogs/v0.9.21.json) |
| SSH | [Hosts, Authentication, Terminals and Forwarding](docs/SSH_HOSTS.md) |
| Prompts | [Prompts, Model Overrides and Instruction Injection](knowledge/narrator/prompts.md) |
| Team knowledge | [Knowledge Base and Permissions](docs/KNOWLEDGE_BASE.md) |
| Data migration | [Data Import and Export](docs/DATA_PORTABILITY.md) |
| Integrations | [OAuth / External API](docs/OPEN_API.md), [VS Code](docs/VSCODE_EXTENSION.md) |
| Messaging | [Bots and Messaging Channels](docs/BOT_NARRATOR.md) |
| Git collaboration | [Change Groups](docs/GIT_STAGING_LISTS.md) |
| Contribution checks | [Testing Guidelines](docs/TESTING.md), [Development Conventions](CLAUDE.md) |

## Contributing, License and Acknowledgments

Contributions through [Pull Requests](https://github.com/Foverlong/NarraFork-X/pulls) are welcome. Explain the reason for a change, how it was verified and its user-visible effects. Keep both READMEs and interface translations aligned when features or wording change, and remove credentials and private information from submitted materials. The repository's contributor agreement is in [CLA.md](CLA.md).

This project is based on NarraFork and uses [MPL-2.0](LICENSE). Thanks to the upstream project and all contributors. Third-party components retain their respective licenses; see [Third-Party Licenses](docs/LICENSES.md).
