# SSH 主机管理

管理员维护的一组 SSH 连接配置、每条连接的主机钥匙信任状态，以及基于它的三件事：
交互式 SSH 终端、远端目录浏览与本地端口转发。

模型照搬 LiveAgent（`Stack-Cairn/LiveAgent` 的 `crates/agent-gui/src-tauri/src/commands/config/settings/ssh`）：
一条配置 = 传输目标（`host` / `port` / `username`）+ 认证方式（`password` / `privateKey` /
`keyboardInteractive`）+ 可选代理。传输层也是照它的路子：**自己实现协议**（LiveAgent 用 Rust 的
`russh`，这里是 `ssh2`），不驱动系统的 `ssh` 二进制。存储与主机钥匙校验是 NarraFork 自己的选择。

## 存储

| 文件 | 内容 | 形态 |
|---|---|---|
| `$NARRAFORK_HOME/ssh-hosts.json` | 全部配置，含密码、私钥正文、口令、代理密码 | `secret-store` 加密（AES-256-GCM），`settings.secrets.encrypt=false` 时明文 0600 |
| `$NARRAFORK_HOME/ssh_known_hosts` | 已信任的主机钥匙指纹 | 纯文本，0600；兼容 OpenSSH 行，新写入用指纹行 |

两个文件都在 `server/lib/fs-secret-paths.ts` 的拒读名单里，`/api/fs/preview|download` 取不到。

配置文件读不出来（密钥丢失、被换掉）时 store 标记 `readable=false` 并**拒绝写入**：那份文件
可能是唯一副本，恢复 `secret.key` 后还能打开。

## API

全部挂在 `/api/ssh-hosts`，**整组要求管理员**（读也一样）：配置是"本实例能进哪些机器"的清单，
属基础设施信息，与 `/api/devices` 同一把尺。

| 方法与路径 | 作用 |
|---|---|
| `GET /api/ssh-hosts` | `{ hosts: SshHostSummary[], projectHostAssociations }` |
| `GET /api/ssh-hosts/capabilities` | `{ available, version }`：进程内客户端能否加载、是什么版本 |
| `POST /api/ssh-hosts` | 新建，返回摘要 |
| `PATCH /api/ssh-hosts/:id` | 部分更新；`clearPassword` / `clearPrivateKey` / `clearPrivateKeyPassphrase` 显式清空 |
| `DELETE /api/ssh-hosts/:id` | 删除，并从所有项目关联里摘掉 |
| `PUT /api/ssh-hosts/associations` | 整份替换「项目目录 → 主机 id 列表」 |
| `POST /api/ssh-hosts/:id/test` | 连通性探测，`timeoutMs` 上限 60s |
| `GET /api/ssh-hosts/:id/known-host` | 当前信任状态：`unknown` / `known` / `changed` |
| `POST /api/ssh-hosts/:id/known-host/scan` | 握手一次取服务端此刻提供的指纹，**不**信任 |
| `POST /api/ssh-hosts/:id/known-host/trust` | 提交已确认的 `expectedFingerprint`，重新握手一致后才写入 `ssh_known_hosts`；指纹或目标变化则拒绝 |
| `POST /api/ssh-hosts/:id/known-host/reset` | 忘掉这台主机这个端口的钥匙 |
| `GET /api/ssh-hosts/tunnels` | 全部隧道（运行中 + 最近结束） |
| `GET·POST /api/ssh-hosts/:id/tunnels` | 列出 / 新建一条本地转发 |
| `DELETE /api/ssh-hosts/tunnels/:tunnelId` | 停止隧道（可重复调用） |
| `GET /api/ssh-hosts/:id/remote-fs?path=` | 远端目录列表（路径选择器） |

探测、隧道与目录列表对密码型与私钥型配置同样可用：连接在服务端进程内建立，不需要
`BatchMode`，也不需要有人坐在终端前。

## 秘密不出服务端

`SshHostSummary` 从不携带秘密：密码、私钥正文、口令、代理密码都换成
`passwordConfigured` / `privateKeyConfigured` / `privateKeyPassphraseConfigured` /
`proxy.passwordConfigured` 四个存在性布尔。字段是**缺席**而不是空串——空串会被界面读成
"没设密码"，从而在下次保存时把它真的清掉。私钥**路径**是路径，照常返回。

部分更新遵循同一逻辑：字段缺席 = 保留，空串 = 保留，清空必须显式。切到
`keyboardInteractive` 会清掉用不上的密码与私钥。

## 传输层：进程内 SSH（`ssh2`）

`server/lib/ssh-transport.ts` 是唯一的连接实现，`openSshSession(spec, options)` 返回一个会话，
往上的探测、终端、隧道、目录列表都只经它。

| | 说明 |
|---|---|
| 依赖 | `ssh2`（纯 JS npm 包），机器上不需要装 OpenSSH，也不需要 `ssh` / `ssh-keyscan` |
| 终端 | 远端分配 PTY，本地持有的是 SSH 通道：没有本地子进程，也没有本地 PTY |
| 隧道 | 一个 SSH 连接，每条被接受的本地连接一个 `forwardOut` 通道 |
| 远端目录 | SFTP `readdir`，不是 `ls` 加后缀解析 |
| 认证 | 密码（也接受服务端把它降级成 keyboard-interactive）、私钥（含加密私钥 + passphrase） |
| 失败 | 按类型返回（`SshFailure.kind`），不解析 stderr 文本 |

`openSshSession` 的几个选项各有分工：`verifyHostKey` 决定观察到的指纹能否使用，`onHostKey`
在比对前拿到指纹（扫描/信任用它），`allowInteractiveAuth` 放开需要提示的认证，
`onKeyboardPrompt` 把提示交给调用方——它属于会话而不是 shell，因为挑战在握手期间到达，
那时还没有通道。

代价是这些语义要自己维护（known_hosts 比对、密钥解密、提示转接），换来的是零外部依赖：
空的 Windows Server、slim 容器、没装 `ssh` 的机器都能用。

## 主机钥匙

信任记录在 NarraFork 自己的 `$NARRAFORK_HOME/ssh_known_hosts` 里，不碰操作员的
`~/.ssh/known_hosts`：在那里"顺手信任"会放宽他们自己 `ssh` 会话的信任面。

两种行都能读，比对永远是「指纹对指纹」：

```
10.0.0.11 ssh-ed25519 AAAA…     # OpenSSH 原生格式，读入时算出指纹
[10.0.0.11]:2222 SHA256:abc…    # 指纹记录，进程内客户端能观察到的全部
```

写入只用第二种：协商只给出 SHA-256 摘要，不给公钥正文。指纹是 `SHA256:` + 去 padding 的
base64，与 `ssh-keygen -lf` 一致（`fingerprintSha256(keyBase64)` 从 blob 算，
`fingerprintFromHexDigest` 从客户端报告的 64 位十六进制算）。解析时忽略 `@cert-authority` /
`@revoked` 标记行、逗号列表、通配符和 `|1|` 哈希行——无法命名成一条决策的信任项不展示，也不
参与比较。

未知主机一律拒绝；`scan` 只观察、`trust` 才落盘、`reset` 删除。轮换时按 `(host, port)`
替换而不是按钥匙类型累加，否则旧行会让旧钥匙继续通过。

扫描与信任用**去掉凭据的 profile** 去握手：握手在认证之前就拿到主机钥匙，所以密码错了、私钥
缺 passphrase 也不该妨碍操作员看清服务端提供的是哪把钥匙。

## 探测

1. **TCP 握手**（`Bun.connect`，带超时）判断端口是否有人听。没人的端口毫秒级返回，不会等
   连接超时，也不会把凭据递给不存在的主机。
2. 连一次、认证、开一次 `exec` 通道（`exit 0`）：认证通过不等于能执行，服务端可能接受会话却
   拒绝通道。
3. 按 `SshFailure.kind` 落到 outcome：

| outcome | 含义 |
|---|---|
| `ok` | 认证成功且通道可用 |
| `auth-failed` | 服务端拒绝凭据 |
| `passphrase-required` | 私钥加密且没有存 passphrase |
| `host-key-untrusted` | 指纹未知或已变更（`stderrTail` 里有新旧指纹） |
| `interactive-required` | profile 是 `keyboardInteractive`，探测没有终端可问 |
| `unreachable` / `timeout` | 端口不通 / 握手超时 |
| `ssh-missing` | 保留值：进程内客户端模块加载失败 |

## 项目关联

`projectHostAssociations` 是「标准化目录 → 主机 id 列表」。键经
`normalizeSshProjectPathKey` 归一：分隔符统一为 `/`、折叠并去掉尾部斜杠、盘符路径小写
（Windows 大小写不敏感），POSIX 路径保留大小写。同一目录的 `D:\work\repo`、`d:/work/repo/`
两种写法会落到同一个键上。

写入时丢弃未知主机 id；删除主机时自动摘除。

## SSH 终端

终端是一层 `TerminalRuntime` 适配器（`server/terminal/runtime-ssh.ts`），背后是一个 SSH
会话：远端登录 shell 在远端 PTY 里跑，本地只有通道。因此：

- 不走设备路由（`deviceId` 被忽略），也不走 dtach——没有本地 shell 可以附着；
- 工作目录是远端登录 shell 的，不是叙述者工作区（本地 `cwd` 只用于记录）；
- 远端没有 PTY 时通道直接报错，不会退化成本地 shell；
- 认证提示**转接**到终端：服务端要密码或 OTP 时，提示打进终端，键入的字符回到挑战而不是
  shell；`^C` 取消当前认证并关闭连接。只有终端能承接交互，探测、目录浏览与隧道不会提示用户输入。

源码中的终端创建区分两个就绪条件：`inputReady` 表示首个认证提示已经可以接收输入，
`ready` 表示认证和远端 shell 已就绪。只有 SSH 创建会在 `inputReady` 后返回终端，
前端才能拿到 ID 并订阅提示、发送答案；普通本机与 executor 终端仍等待原有 `ready`。
记录先写入数据库，再注册运行实例和退出监听，避免立即失败留下 `running` 记录。

后续认证或 shell 启动失败会写入终端输出、发送错误事件并记录退出码 255；远端实际退出码
保持原值。删除、取消、握手失败、shell 退出都幂等释放连接；取消信号贯穿握手与待创建的
shell，迟到的通道也会关闭。认证答案不回显（除非服务端明确允许），也不会排入后续 shell。
这些修复随 v0.9.20 发布，v0.9.18 发行包尚未包含。

入口在叙述者终端的工具栏与空状态（`SshTerminalMenu`），只对管理员显示——主机清单是管理员
可见的信息。创建时后端再次校验管理员身份，且不因叙述者写权限放宽。

## 端口转发

每个隧道一个 SSH 连接（`server/services/ssh-tunnel-service.ts`）：

- 监听地址固定 `127.0.0.1`，不接受用户指定的监听地址。绑到 LAN 会把便利功能变成"谁能连这台
  SSH 主机就能借道访问它背后网络"的开放中继。
- 端口先绑再连：端口被占用时毫秒级报错，而不是等一轮握手；连接期间到达的本地连接等
  `tunnel.ready` 而不是被丢弃。
- 每条本地连接一个 `forwardOut` 通道，单隧道上限 64 条；通道错误记进 `detail`（尾部 4 KiB）。
- 同时最多 16 条运行中隧道，结束后保留 32 条记录；服务器关闭时通过
  `registerPostShutdownHook` 停止监听并关闭连接，不留没人管的端口。

## 远端目录浏览

`SFTP.readdir`，一次往返：

- 类型来自文件属性（`isDirectory` / `isSymbolicLink` / `isFile`，缺失时退回 POSIX mode 位），
  不从名字后缀猜；目录排在前面。
- 返回上限 500 条，多出来的置 `truncated`。
- 远端路径是 POSIX 的：含 `\` 的路径直接拒绝并说明，而不是悄悄拼成一个"看起来存在"的路径。
- 不是目录 / 不存在时返回明确错误。

## 界面

设置页 `/settings/ssh`（`frontend/routes/settings/ssh.tsx`）在导航的「实例」组，仅管理员可见
（`frontend/lib/settings-nav.ts` 的 `instanceItems` + `ADMIN_PATHS`）。页面列出主机卡片、认证方式、
秘密是否存在、主机指纹状态、探测结果，并提供项目关联编辑；顶部一行显示当前客户端版本
（`ssh2 x.y.z`），模块加载失败时换成红色横幅。

表单里的秘密字段一律是空值加「已保存——留空表示保持不变」的占位符：页面从未收到过秘密，所以
空串只能是"不改"，删除要勾选 `sshClearPassword` / `sshClearPrivateKey`。

每张主机卡片还带端口转发面板：新建（远端主机/端口 + 可选本地端口）、运行状态、失败原因、
`detail` 与停止按钮；有隧道在启动或运行时每 2 秒刷新一次。

叙述者终端里的「SSH 会话」菜单（`frontend/components/terminal/SshTerminalMenu.tsx`）列出主机，
选中即在当前终端面板里开一个 SSH 会话。

## 边界

- 传输层只有进程内客户端：探测、终端、隧道、目录列表都经 `connectSshHost`，主机校验只有一处
  实现，没有第二条路径能绕过它。
- 代理字段（`socks5` / `http`，含 `useSystemProxy`）已存储、界面可编辑，但还没接进出站连接
  （`ssh2` 支持经 `sock` 走代理，未实现）。
- 远端目录列表只读：没有上传、下载或删除（SFTP 传输未做）。远端目录列表也不参与项目关联，
  关联键仍是本地目录。
- 隧道只做本地转发（`-L`）；远端转发（`-R`）与动态转发（`-D`）不做。

## 测试

进程内 SSH 服务端 fixture（`server/services/__tests__/ssh-server-fixture.ts`）让测试跑真握手，
不 spawn 任何进程：

- `server/lib/__tests__/ssh-known-hosts.test.ts`：解析（两种行）、指纹、信任替换、重置、比较。
- `server/services/__tests__/ssh-host-service.test.ts`：摘要脱敏、spec 归一、指纹策略、扫描/信任/
  重置、探测各 outcome（真握手：密码、keyboard-interactive、加密私钥、错误密码、未知指纹）、
  capabilities。
- `server/services/__tests__/ssh-tunnel-service.test.ts`：双向转发、固定端口与端口占用、连接失败、
  通道失败记录、上限、停止与关闭。
- `server/services/__tests__/ssh-remote-fs-service.test.ts`：类型、目录优先、500 条上限、路径拒绝、
  父路径。
- `server/terminal/__tests__/runtime-ssh.test.ts`：真握手开 shell、keyboard-interactive 提示转接、
  未信任指纹的失败、ready 之前键入的排队。
