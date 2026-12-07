# NarraFork-X

简体中文 · [English](README_EN.md)

**把 AI 会话、代码、终端和远程机器放在同一个自托管工作台里。**

NarraFork-X 基于 [NarraFork](https://github.com/NarraFork/NarraFork) 持续维护，面向个人开发者和团队：在浏览器里接入模型、组织多个 Agent、管理任务上下文、审阅代码改动，并连接本地或远程开发环境。本分支提供独立的源码、Release 和更新索引，保留上游的许可与贡献历史。

[下载发行版](https://github.com/Foverlong/NarraFork-X/releases) · [快速开始](#快速开始) · [SSH 主机与终端](#ssh-主机与终端) · [提示词与模型配置](#提示词与模型配置) · [隐私脱敏](#隐私脱敏) · [开发与发布](#开发与发布) · [文档导航](#文档导航)

![会话与文件预览界面示例](docs/images/overview.png)

## 本分支的功能与版本

**当前发行版为 v0.9.21，配套 executor 为 0.9.10。** 主程序已发布 Windows、Linux、macOS 八个平台安装包，通道为 **Beta / Pre-release**。程序文件仍使用 `narrafork-*` 名称，默认数据目录仍为 `~/.narrafork/`。

### 已核验的构建状态

**2026-12-07**，主程序 v0.9.21 与 executor 0.9.10 已从源码提交 [`63537e5`](https://github.com/Foverlong/NarraFork-X/commit/63537e54fdf0c25402405524bd536823f8cfa9b4) 完成发布：

| 验证范围 | 提交 | 结果 |
| --- | --- | --- |
| 主程序：全量 CI、八平台构建、原生启动检查、发布包与更新索引 | `63537e5` | [全部通过并已发布](https://github.com/Foverlong/NarraFork-X/actions/runs/47777137503) |
| 插件：三平台安全、契约、升级回滚、iframe 隔离及发布完整性 | `63537e5` | [全部通过](https://github.com/Foverlong/NarraFork-X/actions/runs/47774922754) |
| executor：六平台构建与原生启动检查、原产物恢复及公开资产校验 | `63537e5` | [全部通过并已发布](https://github.com/Foverlong/NarraFork-X/actions/runs/47776144092) |

**[v0.9.21 主程序](https://github.com/Foverlong/NarraFork-X/releases/tag/v0.9.21) 与 [executor 0.9.10](https://github.com/Foverlong/NarraFork-X/releases/tag/executor-v0.9.10) 均可下载。** 主程序 Release 共 36 项资产，包含八个平台程序、元数据、差分补丁、校验文件及独立远程前端；Beta 更新索引已指向 0.9.21。下载时请核对版本、源码提交与校验值。

### 当前版本的功能概览

下表及后文新增功能对应 v0.9.21；旧 Release 的功能以各自构建提交为准。

| 本分支重点 | 当前提供的能力 |
| --- | --- |
| SSH 主机管理 | 管理连接、密码与私钥，扫描并确认主机指纹，测试连接，从会话终端建立 SSH 会话 |
| SSH 配套工具 | 基于 SFTP 的只读目录浏览，以及绑定服务端本机回环地址的本地端口转发 |
| 提示词设置 | 独立设置页、实例默认与模型覆盖；可预览导入 UTF-8 文本，再替换或追加到草稿 |
| 提示词复用 | 提示词库、项目提示词编辑器，以及单独管理的项目与全局指令文件 |
| 隐私脱敏 | 可选的 Magpie 风格出站脱敏，内置密钥与个人信息规则、自定义词与规则、实时测试及响应还原 |
| 账号与权限 | 切换账号清理旧缓存，OAuth 按实时项目权限校验，撤权与子 Agent 取消保留权限检查 |
| 数据导入 | 在独立 Worker 中合并 SQLite 快照，支持失败回滚与取消 |
| 独立发布 | 主程序提供 Windows、Linux、macOS 八个平台目标，executor 独立提供六平台资产 |
| 组件版本对齐 | v0.9.21 锁定 executor 0.9.10，包含旧 Git RPC 禁用 shell 的权限修复 |

### 工作台能力一览

| 能力 | 用途 |
| --- | --- |
| 多会话工作区 | 并排组织会话、文件和终端面板，保存与恢复布局 |
| 多 Agent 与多模型 | 委派探索、实现、评审任务，为不同任务选择模型，直接与子 Agent 对话或接手 |
| 上下文管理 | 从历史消息处分叉，查看、编辑和撤回压缩摘要，管理长任务的上下文 |
| 代码与 Git | 浏览和编辑文件、搜索代码、检查 diff，使用分支、worktree 与变更分组 |
| 终端与浏览器工具 | 运行命令、保持交互式终端会话，按配置启用网页与浏览器操作工具 |
| 计划与任务 | 先评审实施步骤再执行，记录任务进度；可选大纲提供块与任务树视图 |
| 权限管理 | 按用户、会话、目录和命令控制访问，处理工具授权与危险操作检查 |
| 扩展能力 | 使用 Skills、例程、MCP 和插件组织可复用的工具与工作流 |
| 团队协作 | 项目共享、站内消息、知识库、任务委派与团队工作项 |
| 远程设备 | 连接独立 executor，让文件与命令工具在指定设备上执行 |
| 外部集成 | VS Code 扩展、OAuth / External API，以及按配置启用的消息渠道 |
| 移动访问 | 用手机浏览任务、发送消息、处理会话操作；界面支持简体中文和英文 |

## 快速开始

### 下载并运行

前往 [Foverlong/NarraFork-X Releases](https://github.com/Foverlong/NarraFork-X/releases)。使用预构建程序不需要安装 Bun；项目和版本管理需要 Git，模型调用需要你自己的供应商账号或 API 凭据。

从 [v0.9.21 下载页](https://github.com/Foverlong/NarraFork-X/releases/tag/v0.9.21) 的 Assets 下载，或使用下表中的直达链接：

| 系统与架构 | 文件 |
| --- | --- |
| Windows x64 | [narrafork-0.9.21-windows-x64.exe](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-windows-x64.exe) |
| Windows x64 baseline | [narrafork-0.9.21-windows-x64-baseline.exe](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-windows-x64-baseline.exe) |
| Windows ARM64 | [narrafork-0.9.21-windows-arm64.exe](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-windows-arm64.exe) |
| Linux x64 | [narrafork-0.9.21-linux-x64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-linux-x64) |
| Linux x64 baseline | [narrafork-0.9.21-linux-x64-baseline](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-linux-x64-baseline) |
| Linux ARM64 | [narrafork-0.9.21-linux-arm64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-linux-arm64) |
| macOS Intel | [narrafork-0.9.21-macos-x64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-macos-x64) |
| macOS Apple Silicon | [narrafork-0.9.21-macos-arm64](https://github.com/Foverlong/NarraFork-X/releases/download/v0.9.21/narrafork-0.9.21-macos-arm64) |

各平台产物已通过独立构建与原生启动验证。也可按下方步骤从源码启动，或参考 [构建指南](docs/BUILD.md) 自行构建。

`baseline` 是单独提供的 x64 构建目标；在现代 runner 上通过测试，不等于已覆盖所有旧 CPU。平台要求与签名说明见 [构建指南](docs/BUILD.md) 和 [发布说明](docs/RELEASE.md)。

Windows 可直接运行下载的 `.exe`，或在 PowerShell 中执行：

```powershell
.\narrafork-0.9.21-windows-x64.exe
```

Linux x64 示例：

```sh
chmod +x ./narrafork-0.9.21-linux-x64
./narrafork-0.9.21-linux-x64
```

macOS 同样先添加执行权限，再运行对应的 `macos-x64` 或 `macos-arm64` 文件。

启动后访问 `http://localhost:7778`，实际地址以启动日志为准。

每个程序都有同名 `.metadata.json`，记录版本、源码提交和摘要。v0.9.21 Release 随包提供 `narrafork-0.9.21-SHA256SUMS` 和 `narrafork-0.9.21-checksums.txt`。请使用与程序来自**同一 Release** 的校验文件，在 PowerShell 中用 `Get-FileHash -Algorithm SHA256` 比对。

### 第一次配置

1. 打开工作台并注册账号；首个注册用户成为管理员。
2. 在 **设置 → 供应商 / 模型** 中配置接入凭据、可用模型和默认模型。
3. 选择实际存在的工作目录，创建会话；Git 仓库用于关联项目与版本操作。
4. 按需在 **设置 → 提示词** 配置默认规则，在 **设置 → SSH 主机** 添加远程连接。
5. 检查会话权限模式后提交任务，查看工具结果、文件改动和终端输出。

当前新会话的默认权限模式为“全部允许”，仍受目录规则、执行权限与危险操作检查约束。请根据自己的工作目录和协作范围选择合适的模式。

可以从这类任务开始：

> 阅读当前仓库，解释入口、主要模块和测试方式。先列出实施步骤，等我确认后再修改代码。

### 从源码启动

使用 [package.json](package.json) 固定的 **Bun 1.4.3**，并安装 Git。在终端中执行：

```sh
git clone https://github.com/Foverlong/NarraFork-X.git
cd NarraFork-X
bun install --frozen-lockfile
bun run build
bun run start
```

`bun run build` 生成前端；`bun run start` 构建本机冻结运行时后启动服务，迁移在新后端启动期间执行。后续可用启动日志给出的运行时路径复用构建，详见 [本机稳定运行](docs/BUILD.md#本机稳定运行)。

源码开发使用 `bun run dev:all`。`bun run start:dev` 是源码后端与 Vite 的混合运行方式；这两种模式与冻结运行时的用途不同，完整说明见 [构建指南](docs/BUILD.md)。

## SSH 主机与终端

**入口：设置 → SSH 主机（`/settings/ssh`），以及会话终端里的“SSH 会话”菜单。** 主机管理和新建 SSH 终端要求管理员身份；已附在会话上的终端，后续读写受该会话权限控制。

SSH 使用进程内 `ssh2` 客户端。建立连接时无需本机安装 `ssh`、`sshpass` 或 `ssh-keyscan`，密码与私钥也不需要拼接到命令行。

### 建立连接

1. 添加主机名称、地址、端口和用户名。
2. 选择密码、私钥或交互式认证；加密私钥可配置口令。填写私钥文件路径时，路径指运行 NarraFork 的服务器。
3. 扫描主机指纹，核对后执行信任操作。未知或变更的主机密钥会阻止连接，扫描本身不会自动信任。
4. 测试连接，查看网络、认证、口令和主机密钥等错误信息。
5. 在会话终端打开“SSH 会话”菜单，选择主机进入远端 shell。

SSH 主机凭据默认由 secret store 加密保存。界面显示“是否已配置”，不会回填已保存的密码或私钥正文。主机信任记录保存在 NarraFork 自己的 `ssh_known_hosts` 中，与操作员的 OpenSSH 信任文件分开。

### 目录浏览与端口转发

- **远端目录浏览**：通过 SFTP 列出目录，用于查看与选择路径；当前为只读目录列表。
- **本地端口转发**：把运行 NarraFork 的机器上的 `127.0.0.1:<本地端口>` 转发到 SSH 远端可访问的主机和端口，可查看状态并停止隧道。
- **交互式认证**：SSH 终端可承接密码或 OTP 提示；无人值守的连接测试可能返回“需要交互式认证”。

如果 NarraFork 部署在服务器上，转发监听的是服务器的回环地址，并非访问网页的笔记本或手机。

### 当前边界

| 项目 | 当前状态 |
| --- | --- |
| SOCKS5 / HTTP 代理参数 | 可保存和编辑，尚未接入 SSH 出站连接；不能据此使用代理或跳板 |
| 项目目录与主机关联 | 可保存关联，终端菜单仍列出全部主机；尚未自动按项目筛选或选择默认主机 |
| SFTP 文件传输 | 当前只提供目录浏览，没有文件上传、下载或删除界面 |
| 转发方式 | 支持本地转发；不提供远端转发或动态 SOCKS 转发 |
| Agent 的工作目录 | 打开 SSH 终端不会把会话的文件工具自动切到远端；远程文件与命令执行请使用设备功能 |

连接模型、存储和接口说明见 [SSH 主机管理](docs/SSH_HOSTS.md)。

## 提示词与模型配置

**入口：设置 → 提示词（`/settings/prompts`）。** 这是管理员管理的实例级设置，会影响使用相应默认值的会话。

### 基础提示词的选择顺序

| 优先级 | 来源 | 适用情形 |
| --- | --- | --- |
| 1 | 会话 `systemPrompt` 字段 | 通过创建 API 或子代理模板等设置了会话自己的提示词 |
| 2 | 按模型覆盖 | 当前实际运行的模型有启用且非空的覆盖项 |
| 3 | 实例默认提示词 | 会话与模型都没有提供覆盖 |

这是基础提示词的选择顺序，三份文本不会全部自动叠加。项目指令、全局指令文件、工具规则和权限约束仍由工作台另行组合。

普通会话界面当前没有独立的 `systemPrompt` 编辑器。界面上可直接配置的是实例默认、模型覆盖、项目指令和提示词库。

使用方式：

1. 在“默认提示词”填写跨任务适用的习惯，例如回复语言、验证要求和汇报方式。
2. 添加模型覆盖，从模型列表选择完整模型标识，填写该模型的专用规则。
3. 按需启用、停用或删除覆盖项，然后保存。
4. 对仓库有专属要求时，从新建会话弹窗打开项目提示词编辑器，并单独保存文件。

当前 main 的设置页提供“导入文件”，默认提示词和模型卡片均可使用。选择 UTF-8 编码的 `.txt`、`.md` 或 `.markdown` 文件（最大 1 MiB），预览后选择替换或追加到草稿，再点击保存。文件在浏览器本地读取；取消或读取失败不会改写现有草稿。页面会提示未保存修改、字段问题和保存失败。

模型标识按去除首尾空白、忽略大小写后的完整名称匹配；不会把一个模型的规则自动应用到名称相似的其他模型。按配置顺序查找第一个启用且匹配的条目：该条目为空白或没有匹配项时，回落实例默认；停用条目会被跳过，后续同模型条目仍可能生效。

保存后在下一轮模型请求生效，无需重启；已有会话自己的提示词仍优先。会话只有未设置自身提示词时才继承，显式设置为空字符串也属于会话覆盖。

### 提示词库与项目指令

- **例程 → 提示词库**用于保存和复用任务文本。应用入口为新建会话弹窗中的项目提示词编辑器，可插入或替换文本，再单独保存文件。应用的是文本副本，修改模板不会联动已使用的文本。
- **项目指令文件**用于仓库约定，按 `AGENTS.override.md`、`AGENTS.md`、`AGENT.md`、`CLAUDE.md` 的顺序选择当前工作目录中第一个存在的文件。
- **例程页中的全局提示词**编辑全局指令文件，与“设置 → 提示词”的实例默认基础提示词是不同配置。

实例默认和按模型覆盖的正文已移除原有字段长度上限，但仍受模型上下文与请求限制影响。会话自定义提示词和提示词库条目当前各有 **10,000 字符**上限。更长并不必然更有效，适合长期复用的规则可以放入项目指令或按需加载的技能。

## 隐私脱敏

**入口：设置 → 隐私脱敏（`/settings/redaction`），由管理员配置，默认关闭。** 当前 main 集成了 Magpie 风格的脱敏规则，在已接入的模型请求发出前替换命中的敏感内容，并在返回响应中还原已知占位符。

- **密钥与凭证**：识别 API Key、私钥、JWT / Token、URL 密码与常见配置密钥。
- **个人信息**：可单独启用邮箱、手机号、身份证号和银行卡号类别。
- **自定义规则**：支持敏感词、大小写与整词匹配、白名单，以及最多 32 条前缀或正则规则。
- **实时测试**：无需保存即可试跑当前草稿，查看脱敏文本、还原结果与命中条目；确认后再保存配置。

脱敏使用 HMAC 占位符，并支持跨流式分片的还原；规则执行由独立 Worker 承担。规则效果取决于配置和匹配范围，可先用实际数据格式验证。此功能不代替本地数据加密或访问权限设置。

## 会话、Agent 与上下文

### 多会话与任务委派

把会话拖入工作区，并排查看讨论、文件和终端。主 Agent 可以委派探索、实现与评审任务；你也能打开子 Agent 会话直接补充要求或接手。模型由已配置的供应商提供，可按任务选择，不附带模型服务额度。

![并排组织会话与开发面板](docs/images/workspace.png)

任务进度可写入会话的 Dynamic Spec；启用大纲后，也可使用块、任务树和计划评审。**大纲默认关闭**，它是可选的任务组织方式。

### 分叉与压缩

从历史消息处分叉，可以让不同方案沿同一段上下文继续。消息通过数据库引用复用，避免为每个分支复制整份历史。

长对话压缩后会留下可见标记：原消息仍可查看，摘要可编辑，也可以撤回压缩。与子 Agent 的委派、接手和工作区布局结合，适合持续推进较长的开发任务。

![从历史消息处分叉](docs/images/fork-from-message.png)

### 工具与扩展

工作台提供文件读写、代码搜索、结构化代码查看、终端和 Git 操作。结构化分析依赖对应语言解析器，可在 **设置 → 结构化解析** 中管理；浏览器操作也需要可用的浏览器运行环境。

Skills 保存可复用任务说明，例程管理工具的手动、自动发现和常驻模式，MCP 接入外部工具，插件提供模型、搜索、工具、命令或界面扩展。插件安装、启停与卸载由管理员管理。可用工具始终受当前配置、权限和设备能力约束。

知识库支持集合、版本历史、个人草稿和发布评审，访问由密级与标签控制。团队可交流站内消息，使用工作项与分支协作；工作项团队功能当前要求 SQLite。

VS Code / code-server 扩展可在编辑器面板内打开已运行的工作台，后端仍需单独部署。OAuth / External API 和消息渠道按配置启用，相关说明见下方文档导航。

## 远程工作方式

| 方式 | 适合的任务 | 使用前提 |
| --- | --- | --- |
| 浏览器访问实例 | 从另一台电脑或手机继续同一个工作台 | 配置实例监听、网络访问、认证与 HTTPS |
| SSH 会话 | 登录已有 SSH 服务器、操作远端 shell、建立本地转发 | 管理员配置主机并确认指纹 |
| 远程执行设备 | 让 Agent 在指定设备读写文件、运行命令和终端 | 在 **设置 → 设备** 登记设备并安装 executor |
| remote-peer / 独立远程前端 | 需要专门部署的远程访问场景 | 显式启用远程访问并配置 WSS 协调服务等基础设施 |

远程执行器的交互式终端依赖设备能力；**当前远程 Windows 设备不支持交互式 PTY 终端**，这与本机 Windows 终端不同。

remote-peer 是独立可选组件，远程访问默认关闭，默认配置不会下载或启动它；完成安装、配置并启用后，组件会随服务启动。独立远程前端覆盖登录、项目与会话等有限页面；发布了组件和归档，不代表远程接入已自动配置或已覆盖完整工作台。实现与部署范围见 [远程访问设计](docs/WEBRTC_REMOTE_ACCESS_DESIGN.md) 和 [远程前端构建](docs/BUILD.md#远程专用前端与本地静态托管m2)。

## 更新、数据与部署

### 本仓库的更新源

在 **设置 → 关于（`/settings/about`）** 核对更新来源。使用本仓库构建的新安装以 `Foverlong/NarraFork-X` 为默认 GitHub 仓库；已有实例显式保存的来源不会自动改写。

v0.9.21 属于 **Beta** 通道，Stable 通道不会将它列为稳定更新。请通过对应 Release 手动下载，或选择 Beta 通道。本仓库的 `narrafork-updates` 分支保存自己的更新索引。

主程序与辅助组件分别发布：

| v0.9.21 使用的组件 | Tag | 用途 |
| --- | --- | --- |
| helpers | `helpers-v1.0.0` | ripgrep / zstd 辅助工具 |
| executor | `executor-v0.9.10` | 远程执行设备 |
| remote-peer | `remote-peer-v0.2.0-alpha.3` | 可选远程访问组件 |

需要辅助工具时按固定组件版本获取，不能只复制主程序 Release 来代替组件发布。使用独立更新服务器时，服务器必须提供相应版本和组件；该方式不会在下载失败时自动切回上游仓库。

### 数据与备份

默认 SQLite 数据库、设置与凭据存放在 `~/.narrafork/`，也可通过 `NARRAFORK_HOME` 选择独立的数据目录。迁移或备份时请一并保留加密凭据所需的 `secret.key`；仅复制加密配置无法恢复凭据。

升级前备份数据；跨实例迁移使用 [数据导入与导出说明](docs/DATA_PORTABILITY.md)。模型请求所需的对话、代码和工具结果会按所选服务发送；自托管指工作台与数据存储的部署方式，推理位置取决于你配置的模型服务。

### 网络与运行

默认监听 `localhost:7778`。远程访问前，在 **设置 → 服务器与系统** 配置监听与访问方式，并完成管理员初始化、HTTPS 和访问控制。端口变更后以启动日志为准。

不要让两个实例共享同一份运行中的数据库。文件与命令审批是应用层控制，不能替代操作系统账号隔离。源码开发时也应保留现有运行实例，避免为了加载改动而中断正在进行的任务。

## 开发与发布

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `bun run dev:all` | 同时启动源码后端与 Vite；默认端口为 7778 / 41221 |
| `bun run build` | 构建前端与内置插件资源 |
| `bun run build:runtime --frontend` | 构建本机冻结运行时 |
| `bun run start` | 构建并启动冻结运行时 |
| `bun run start:dev` | 源码后端与 Vite 混合模式 |
| `bun run build:cross` | 构建全部主程序平台 |
| `bun run build:windows` / `bun run build:linux` / `bun run build:macos` | 按操作系统构建 |
| `bun run build:remote` | 构建独立远程前端包 |
| `bunx @biomejs/biome check .` | 代码风格与静态检查 |
| `bunx tsgo --noEmit` | TypeScript 检查 |
| `bun test --isolate <测试文件路径>` | 隔离运行相关测试 |

本地优先运行与修改相关的测试，全量回归由 CI 分片执行。依赖、数据库迁移和生成文件的约定见 [开发约定](CLAUDE.md)、[构建指南](docs/BUILD.md) 与 [测试说明](docs/TESTING.md)。

### Release 流程

1. 准备版本与双语 changelog，检查主程序和辅助组件的实际源码变化。
2. 组件生产输入变化时升级独立 pin，发布对应组件，保持已有公开资产不可变。
3. 推送版本提交与 tag，运行 `.github/workflows/release.yml` 完成测试、八平台构建和原生验证。
4. 复用成功构建的 `source_run_id`，经 `release` Environment 人工审批后公开原产物。
5. 核验 Release、校验文件和更新索引；只有读回验证成功才算发布完成。

Fork 首次发布还需准备自己的辅助 Release，以及带 required reviewers、仅允许默认分支的 `release` 环境。若复制了上游 `narrafork-updates` 分支，应先保留归档并腾出正式索引分支，由本仓库发布器生成正确身份的索引。详细步骤与失败恢复见 [发布说明](docs/RELEASE.md)。

同版本 Windows 重构建可使用 [Windows rebuild 工作流](.github/workflows/windows-rebuild.yml)：沿用 `package.json` 的版本，以源码提交区分构建。验证模式默认不发布；发布模式经 `release` 环境审批后创建独立的 `windows-rebuild-<版本>-<提交>` 预发布页。当前源码通过 CI 后，仍须执行相应的打包和发布流程才能提供新的安装包。

### 仓库结构

```text
frontend/          浏览器工作台、设置页面、编辑器与终端
server/            HTTP / WebSocket 服务、Agent 与业务逻辑
shared/            前后端共享类型、协议与组件版本
remote-executor/   Go 远程执行器
remote-peer/       可选 Go 远程访问组件
vscode-extension/  VS Code 扩展
examples/plugins/  示例插件
server/builtin-plugins/ 内置插件
scripts/           开发、构建、验证与发布脚本
changelogs/        双语版本说明
knowledge/         与实现关联的仓库知识树
docs/              功能、部署与开发文档
```

主要技术栈为 Bun、TypeScript、React、Mantine、Hono、Drizzle ORM 和 SQLite；远程组件使用 Go。

## 文档导航

| 主题 | 文档 |
| --- | --- |
| 构建与运行 | [构建指南](docs/BUILD.md) |
| 发布与升级 | [发布说明](docs/RELEASE.md)、[v0.9.21 更新说明](changelogs/v0.9.21.json) |
| SSH | [SSH 主机、认证、终端与转发](docs/SSH_HOSTS.md) |
| 提示词 | [提示词、模型覆盖与指令注入](knowledge/narrator/prompts.md) |
| 团队知识 | [知识库与权限模型](docs/KNOWLEDGE_BASE.md) |
| 数据迁移 | [数据导入与导出](docs/DATA_PORTABILITY.md) |
| 扩展接入 | [OAuth / External API](docs/OPEN_API.md)、[VS Code 扩展](docs/VSCODE_EXTENSION.md) |
| 消息渠道 | [Bot 与消息接入](docs/BOT_NARRATOR.md) |
| Git 协作 | [变更分组](docs/GIT_STAGING_LISTS.md) |
| 贡献验证 | [测试说明](docs/TESTING.md)、[开发约定](CLAUDE.md) |

## 贡献、许可与致谢

欢迎通过 [Pull Request](https://github.com/Foverlong/NarraFork-X/pulls) 改进本分支。请说明修改原因、验证方式和用户可见变化；功能或界面文案变化时同步维护中英文文档与翻译。提交材料前移除凭据及私人信息。仓库随附的贡献协议见 [CLA.md](CLA.md)。

本项目基于 NarraFork，沿用 [MPL-2.0](LICENSE)。感谢上游及所有贡献者；第三方组件遵循各自许可证，详见 [第三方许可说明](docs/LICENSES.md)。
