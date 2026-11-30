# SSH 主机管理

管理员维护的一组 SSH 连接配置、每条连接的主机钥匙信任状态，以及基于它的三件事：
交互式 SSH 终端、远端目录浏览与本地端口转发。

模型照搬 LiveAgent（`Stack-Cairn/LiveAgent` 的 `crates/agent-gui/src-tauri/src/commands/config/settings/ssh`）：
一条配置 = 传输目标（`host` / `port` / `username`）+ 认证方式（`password` / `privateKey` /
`keyboardInteractive`）+ 可选代理。存储与主机钥匙校验是 NarraFork 自己的选择。

## 存储

| 文件 | 内容 | 形态 |
|---|---|---|
| `$NARRAFORK_HOME/ssh-hosts.json` | 全部配置，含密码、私钥正文、口令、代理密码 | `secret-store` 加密（AES-256-GCM），`settings.secrets.encrypt=false` 时明文 0600 |
| `$NARRAFORK_HOME/ssh_known_hosts` | 已信任的主机钥匙 | OpenSSH 原生 `known_hosts` 格式，0600 |

两个文件都在 `server/lib/fs-secret-paths.ts` 的拒读名单里，`/api/fs/preview|download` 取不到。

配置文件读不出来（密钥丢失、被换掉）时 store 标记 `readable=false` 并**拒绝写入**：那份文件
可能是唯一副本，恢复 `secret.key` 后还能打开。

## API

全部挂在 `/api/ssh-hosts`，**整组要求管理员**（读也一样）：配置是"本实例能进哪些机器"的清单，
属基础设施信息，与 `/api/devices` 同一把尺。

| 方法与路径 | 作用 |
|---|---|
| `GET /api/ssh-hosts` | `{ hosts: SshHostSummary[], projectHostAssociations }` |
| `POST /api/ssh-hosts` | 新建，返回摘要 |
| `PATCH /api/ssh-hosts/:id` | 部分更新；`clearPassword` / `clearPrivateKey` / `clearPrivateKeyPassphrase` 显式清空 |
| `DELETE /api/ssh-hosts/:id` | 删除，并从所有项目关联里摘掉 |
| `PUT /api/ssh-hosts/associations` | 整份替换「项目目录 → 主机 id 列表」 |
| `POST /api/ssh-hosts/:id/test` | 连通性探测，`timeoutMs` 上限 60s |
| `GET /api/ssh-hosts/:id/known-host` | 当前信任状态：`unknown` / `known` / `changed` |
| `POST /api/ssh-hosts/:id/known-host/scan` | 用 `ssh-keyscan` 取服务端此刻提供的钥匙与指纹，**不**信任 |
| `POST /api/ssh-hosts/:id/known-host/trust` | 取钥匙并写入 `ssh_known_hosts` |
| `POST /api/ssh-hosts/:id/known-host/reset` | 忘掉这台主机这个端口的钥匙 |
| `GET /api/ssh-hosts/tunnels` | 全部隧道（运行中 + 最近结束） |
| `GET·POST /api/ssh-hosts/:id/tunnels` | 列出 / 新建一条本地转发 |
| `DELETE /api/ssh-hosts/tunnels/:tunnelId` | 停止隧道（可重复调用） |
| `GET /api/ssh-hosts/:id/remote-fs?path=` | 远端目录列表（路径选择器） |

隧道与目录列表需要 `privateKey` + `privateKeyPath` 的配置：它们以 `BatchMode=yes` 运行，
密码型配置只能交互使用，服务端无法代答提示。

## 秘密不出服务端

`SshHostSummary` 从不携带秘密：密码、私钥正文、口令、代理密码都换成
`passwordConfigured` / `privateKeyConfigured` / `privateKeyPassphraseConfigured` /
`proxy.passwordConfigured` 四个存在性布尔。字段是**缺席**而不是空串——空串会被界面读成
"没设密码"，从而在下次保存时把它真的清掉。私钥**路径**是路径，照常返回。

部分更新遵循同一逻辑：字段缺席 = 保留，空串 = 保留，清空必须显式。切到
`keyboardInteractive` 会清掉用不上的密码与私钥。

## 主机钥匙

连接一律带：

```
-o UserKnownHostsFile=$NARRAFORK_HOME/ssh_known_hosts
-o GlobalKnownHostsFile=/dev/null
-o StrictHostKeyChecking=yes
```

不写操作员的 `~/.ssh/known_hosts`：在那里"顺手信任"会放宽他们自己 `ssh` 会话的信任面。未知
主机的连接直接失败，必须由 `known-host/trust` 显式导入指纹。

指纹在本地算：`SHA256:` + base64（去 padding），与 `ssh-keygen -lf` 一致，因此不依赖
`ssh-keygen` 二进制。解析时忽略 `@cert-authority` / `@revoked` 标记行、逗号列表、通配符和
`|1|` 哈希行——无法命名成一条决策的信任项不展示，也不参与比较。

轮换时按 `(host, port)` 替换而不是按钥匙类型累加：否则服务端轮换后残留的旧行会让
`StrictHostKeyChecking` 继续接受旧钥匙。

## 运行时依赖：系统 `ssh` 客户端

这个功能不实现 SSH 协议，而是驱动系统的 OpenSSH 客户端（终端、隧道、远端目录全部如此）。
代价是一条真实的运行时依赖：

| 平台 | 情况 |
|---|---|
| Linux / macOS | 通常自带 `openssh-client`；slim 容器里常被裁掉 |
| Windows 10 1809+ / Server 2019+ | 「OpenSSH 客户端」是可选功能，可能没装（`winget install Microsoft.OpenSSH.Client`） |

因此 `GET /api/ssh-hosts/capabilities` 返回 `{ available, version, path }`（跑一次 `ssh -V`，
版本取 stderr 首行的逗号前部分），设置页在没有客户端时直接显示红色横幅，而不是让每个按钮各自
失败。探测结果里也有独立的 `ssh-missing`，不会伪装成「认证失败」。

换来的好处是 OpenSSH 的全套语义免费得到：密钥格式、`SSH_AUTH_SOCK` 代理转发、`ProxyCommand`、
keyboard-interactive、跳板机，以及随系统更新的安全修复。

对照 LiveAgent：它用 Rust 的 `russh` 0.62 + `russh-sftp` 在进程内讲协议
（`runtime/terminal/ssh_connect.rs`、`ssh_local_forward.rs`），所以**不需要**系统客户端，
但自己承担 known_hosts 解析、密钥解密、认证提示等全部细节，以及 Rust 交叉编译成本。

## 探测

1. **TCP 握手**（`Bun.connect`，带超时）判断端口是否有人听。没人的端口毫秒级返回，不会等
   连接超时，也不会把凭证递给不存在的主机。
2. `password` / `keyboardInteractive`：到此为止，返回 `interactive-required`——端口通，但这种
   认证只能在交互会话里验证。把它报成"认证失败"是错的提示。
3. `privateKey` 且有 `privateKeyPath`：跑一次 `ssh -o BatchMode=yes -o IdentitiesOnly=yes
   -i <key> … exit 0`，按 stderr 分类为 `ok` / `auth-failed` / `host-key-untrusted` /
   `passphrase-required` / `unreachable` / `ssh-missing` / `timeout` / `error`。

子进程有超时、`stdin: ignore`、输出只取尾部 400 字节（`stderrTail`），不会把海量输出堆进内存。

## 项目关联

`projectHostAssociations` 是「标准化目录 → 主机 id 列表」。键经
`normalizeSshProjectPathKey` 归一：分隔符统一为 `/`、折叠并去掉尾部斜杠、盘符路径小写
（Windows 大小写不敏感），POSIX 路径保留大小写。同一目录的 `D:\work\repo`、`d:/work/repo/`
两种写法会落到同一个键上。

写入时丢弃未知主机 id；删除主机时自动摘除。

## SSH 终端

终端就是服务器上的一个本地 PTY，里面跑系统 `ssh`（`sshTerminalCommand`）：主机钥匙规则、
agent 转发、交互式认证全都与操作员自己敲 `ssh` 无异。因此：

- 不走设备路由（`deviceId` 被忽略），也不走 dtach——dtach 附着的是 shell，不是 `ssh` 客户端；
- 工作目录是服务器的 home，不是叙述者工作区；
- 认证保持交互：密码提示出现在操作员面前的终端里，而不是由服务端把保存的密码重放一遍。

入口在叙述者终端的工具栏与空状态（`SshTerminalMenu`），只对管理员显示——主机清单是管理员
可见的信息。创建时后端再次校验管理员身份，且不因叙述者写权限放宽。

## 端口转发

每个隧道一个 `ssh -N -L` 子进程（`ssh-tunnel-service.ts`）：

- 监听地址固定 `127.0.0.1`，不接受用户指定的监听地址。绑到 LAN 会把便利功能变成"谁能连这台
  SSH 主机就能借道访问它背后网络"的开放中继。
- `-o ExitOnForwardFailure=yes`：本地端口被占用时立刻失败，而不是留一个看似成功、实际不通的会话。
- 就绪判定是**连上本地端口**（轮询 TCP），不是"子进程还活着"；`stderr` 保留尾部 4 KiB 作为失败
  原因。
- 同时最多 16 条运行中隧道，结束后保留 32 条记录；服务器关闭时通过
  `registerPostShutdownHook` 全部 kill，不留没人管的监听。

## 远端目录浏览

一次 `ssh` 调用：`{ cd -- '<path>' || echo 哨兵; } && pwd && LC_ALL=C ls -1AF | head -n 501`。

- 路径经 `shellQuote` 单引号转义，目录名里的 `'` 也不会逃出引号变成命令。
- 远端 `head` 限流，而不是先收完再截断；返回上限 500 条，多出来的置 `truncated`。
- `ls -F` 的标记转成类型（`/` 目录、`@` 符号链接、`*` 可执行、其余文件），目录排在前面。
- 不是目录时返回明确错误，而不是列出别处。

## 界面

设置页 `/settings/ssh`（`frontend/routes/settings/ssh.tsx`）在导航的「实例」组，仅管理员可见
（`frontend/lib/settings-nav.ts` 的 `instanceItems` + `ADMIN_PATHS`）。页面列出主机卡片、认证方式、
秘密是否存在、主机指纹状态、探测结果，并提供项目关联编辑。

表单里的秘密字段一律是空值加「已保存——留空表示保持不变」的占位符：页面从未收到过秘密，所以
空串只能是"不改"，删除要勾选 `sshClearPassword` / `sshClearPrivateKey`。

每张主机卡片还带端口转发面板：新建（远端主机/端口 + 可选本地端口）、运行状态、失败原因、
`stderr` 尾部与停止按钮；有隧道在启动或运行时每 2 秒刷新一次。

叙述者终端里的「SSH 会话」菜单（`frontend/components/terminal/SshTerminalMenu.tsx`）列出主机，
选中即在当前终端面板里开一个 SSH 会话。

## 边界

- 传输层只有系统 `ssh` 客户端：终端、隧道、目录列表都从 `buildSshArgs` 取参数，主机校验模式
  只有一处定义，不会两条路径各说一套。
- 代理字段（`socks5` / `http`，含 `useSystemProxy`）已存储、界面可编辑，但 `ssh` 本身不读它——
  实际使用需要 `ProxyCommand` 或 `nc`，目前未接。
- 远端目录列表只读：没有上传、下载或删除（SFTP 传输未做）。远端目录列表也不参与项目关联，
  关联键仍是本地目录。

## 测试

- `server/lib/__tests__/ssh-known-hosts.test.ts`：解析、指纹、信任替换、重置、比较。
- `server/services/__tests__/ssh-host-service.test.ts`：摘要脱敏、部分更新与显式清空、项目键
  归一、加密落盘、`known-host` 状态机、探测分类、`buildSshArgs` 的信任参数。
- `server/services/__tests__/ssh-tunnel-service.test.ts`：转发参数、显式端口、密码配置拒绝、
  未就绪/超时/失败三种结局、停止幂等、摘要不含秘密。
- `server/services/__tests__/ssh-remote-fs-service.test.ts`：`ls -F` 解析、父目录、命令引号
  转义、目录优先排序、截断、非目录报错、密码配置拒绝。
