---
id: remote.ssh-hosts
title: SSH 主机
summary: 连接管理器：加密的 SSH 配置存储、自有的主机指纹信任文件、进程内 SSH 传输（ssh2）、探测、项目关联，以及基于它的 SSH 终端、端口转发与远端目录浏览。
anchors:
  - server/lib/ssh-hosts-store.ts
  - server/lib/ssh-known-hosts.ts
  - server/lib/ssh-transport.ts
  - server/services/ssh-host-service.ts
  - server/routes/ssh-hosts.ts
  - server/lib/validators/ssh-hosts.ts
  - shared/ssh-hosts.ts
  - server/services/__tests__/ssh-host-service.test.ts
  - server/services/__tests__/ssh-server-fixture.ts
  - server/lib/__tests__/ssh-known-hosts.test.ts
  - server/lib/__tests__/ssh-transport.test.ts
  - server/services/__tests__/terminal-ssh-lifecycle.test.ts
  - server/terminal/runtime.ts
  - frontend/components/terminal/NarratorTerminal.tsx
  - shared/ssh-tunnels.ts
  - server/services/ssh-tunnel-service.ts
  - server/terminal/runtime-ssh.ts
  - server/terminal/__tests__/runtime-ssh.test.ts
  - server/services/ssh-remote-fs-service.ts
  - server/lib/validators/ssh-tunnels.ts
  - server/services/__tests__/ssh-tunnel-service.test.ts
  - server/services/__tests__/ssh-remote-fs-service.test.ts
  - frontend/components/terminal/SshTerminalMenu.tsx
  - server/services/terminal-service.ts
  - frontend/lib/api/ssh-hosts.ts
  - frontend/routes/settings/ssh.tsx
  - frontend/components/ssh/SshRemoteBrowser.tsx
keywords:
  - SSH
  - SSH 主机
  - /api/ssh-hosts
  - ssh-hosts.json
  - ssh_known_hosts
  - known_hosts
  - 主机指纹
  - fingerprint
  - ssh2
  - ssh-transport
  - connectSshHost
  - authType
  - keyboardInteractive
  - privateKey
  - passwordConfigured
  - projectHostAssociations
  - SshHostSummary
  - SshProbeResult
  - SSH 终端
  - sshHostId
  - 端口转发
  - 隧道
  - forwardOut
  - 远端目录
  - SFTP
  - remote-fs
status: draft
verified_at: 0d017e042d6121f078378dba7eaa7d52d685b41f
---
# SSH 主机

管理员维护的一组 SSH 连接配置：主机、端口、用户名、认证方式、可选代理，外加"这台机器服务哪个项目目录"的关联。模型照搬 LiveAgent（`Stack-Cairn/LiveAgent` 的 `commands/config/settings/ssh`），存储与主机校验是 NarraFork 自己的选择；传输层同样是自己的事——LiveAgent 用 Rust 的 `russh`，这里用 `ssh2`，都不驱动系统 `ssh`。

## 关键规则

- 配置只存一份文件 `$NARRAFORK_HOME/ssh-hosts.json`，整份经 `secret-store`（`server/lib/secret-store.ts`）AES-256-GCM 加密；`settings.secrets.encrypt=false` 时降级为明文 0600。文件读不出来时 store 标记 `readable=false` 并拒绝写入，绝不覆盖唯一副本（同 `provider-keys.ts` 的规则）。
- API 只回 `SshHostSummary`：密码、私钥正文、口令、代理密码全部剥离，只留 `passwordConfigured` / `privateKeyConfigured` / `privateKeyPassphraseConfigured` / `proxy.passwordConfigured`。字段是**缺席**而不是空串——空串会被前端误读成"没设密码"。私钥**路径**是路径，照常返回。
- 更新是部分更新：密钥字段缺席=保留，空串=保留，清空要显式 `clearPassword` / `clearPrivateKey` / `clearPrivateKeyPassphrase`。切到 `keyboardInteractive` 会清掉用不上的密码与私钥。
- 所有远端操作（探测、终端、隧道、目录）只经 `server/lib/ssh-transport.ts` 的 `openSshSession`，服务层统一从 `connectSshHost(hostId, options)` 进入：主机密钥策略在那里一次性应用，新调用方不要自己建连接，否则等于绕过信任判定。
- 传输层不 spawn 任何进程：没有 `ssh`、没有 `ssh-keyscan`、没有本地 PTY。`getSshCapabilities()` 只报告 `ssh2` 模块能否加载和版本（`ssh2 x.y.z`）；`ssh-missing` 现在是「模块加载失败」的保留 outcome，不要并进「认证失败」。
- 主机密钥只有 SHA-256 摘要（协商不返回公钥正文），所以 `$NARRAFORK_HOME/ssh_known_hosts` 写入的是指纹行 `[host]:port SHA256:…`；读入时仍兼容 OpenSSH 的 `host type blob` 行（读时算出指纹）。比对永远是指纹对指纹，不写操作员的 `~/.ssh/known_hosts`。
- 指纹格式是 `SHA256:` + 去 padding 的 base64，与 `ssh-keygen -lf` 一致：`fingerprintSha256(keyBase64)` 从 blob 算，`fingerprintFromHexDigest` 从客户端报告的十六进制算。解析忽略 `@marker`、逗号列表、通配符和 `|1|` 哈希行——无法命名成一条决策的信任项不展示。
- 未知主机一律拒绝；`scan` 只观察不落盘，`trust` 才写，`reset` 删除。扫描/信任用**去掉凭据**的 profile 握手：握手在认证之前拿到主机钥匙，密码错或缺 passphrase 不该妨碍看清服务端提供哪把钥匙。
- 探测两步：先 TCP 握手（`Bun.connect`）判断端口通不通（不通则毫秒级返回、不递凭据），再连一次、认证、开一次 `exec` 通道。失败按 `SshFailure.kind` 映射成 `auth-failed` / `passphrase-required` / `host-key-untrusted` / `interactive-required` / `unreachable` / `timeout`，不解析 stderr 文本。密码可以走 `password`，也可以走服务端降级的 keyboard-interactive；`keyboardInteractive` profile 没有存储秘密，探测报 `interactive-required`（探测没有终端可问）。
- 认证提示属于**会话**（`OpenSshSessionOptions.onKeyboardPrompt`）而不是 shell：挑战在握手期间到达，那时还没有通道。终端把它转接进界面（提示打进终端、键入回到挑战、`^C` 取消），探测则直接报 `interactive-required`。
- SSH `TerminalRuntime.inputReady` 在首个非空认证提示或 shell 就绪时完成；`ready` 仍表示已认证并打开 shell。`terminal-service.ts:createTerminal` 只对 SSH 使用 inputReady，数据库插入成功后才注册 active 与退出监听，认证输入经原有 ACL 校验的 WS 通道进入。后续 ready 拒绝先输出错误，monitor 等错误落入缓冲后以255记录启动失败（保留实际远端退出码），dispose 后再核对 active 身份，不覆盖期间的手动 kill 状态。
- 连接释放与退出通知分开：`runtime-ssh.ts:stop` 幂等关闭 shell/session，并用每会话独立 AbortController 取消握手或 shell 创建；`openSshSession` 在失败/取消/关闭时销毁 client、移除 abort 监听，迟到通道也销毁。认证答案有64KiB UTF-8预算且只进入当前挑战，挑战后的输入不回放到shell；空挑战立即回答、`^C` 取消连接。`terminal-ssh-lifecycle.test.ts` 使用真实路由、WS处理器和loopback SSH握手覆盖输入可达性、权限、失败、取消及插入失败。
- 只有「带不起凭据的 keyboard-interactive 配置」才算非交互不可用：`authType === "keyboardInteractive"` 且没存密码时 `openSshSession` 立刻抛 `interactive-required`，界面据此显示隧道提示（`needsTerminal`）。存了密码的 KBI 配置和密码型一样能建隧道、列目录。
- 项目关联的键一律经 `normalizeSshProjectPathKey`：分隔符归一、去重复与尾部斜杠、盘符路径小写（POSIX 大小写敏感，保留）。删除主机时自动从所有关联里摘掉；写入时丢弃未知主机 id。
- 整组路由 `assertAdmin`，读也要求管理员：配置里是"这台实例能进哪些机器"的清单，属基础设施信息，与 `/api/devices` 同一把尺。
- `ssh-hosts.json` 与 `ssh_known_hosts` 都进了 `fs-secret-paths.ts` 的拒读名单，`/api/fs/preview|download` 取不到。
- SSH 终端（`createTerminal({ sshHostId })`）是 `server/terminal/runtime-ssh.ts` 提供的 `TerminalRuntime`：远端登录 shell 跑在远端 PTY 里，本地只有通道，所以忽略 `deviceId`、不走 dtach（没有本地 shell 可附着）、本地 `cwd` 只用于记录。路由层对 `sshHostId` 额外要求管理员，叙述者写权限不放宽它。
- 隧道是**一个 SSH 连接 + 每条本地连接一个 `forwardOut` 通道**：监听地址写死 `127.0.0.1`，端口先绑再连（占用时毫秒级报错），连接期间到达的本地连接等 `tunnel.ready`；单隧道通道上限 64，通道错误记进 `detail`（尾部 4 KiB）；上限 16 条运行中、保留 32 条记录，服务器关闭时由 `registerPostShutdownHook` 停止监听并关连接。
- 隧道与远端目录对密码型与私钥型 profile 同样可用：连接在服务端进程内建立，不需要 `BatchMode`，也不需要有人坐在终端前。
- 远端目录是 SFTP `readdir`（一次往返）：类型来自文件属性（缺失时退回 POSIX mode 位），目录优先排序，上限 500 条并置 `truncated`，含 `\` 的路径直接拒绝并说明是本地 Windows 路径。界面入口是 `frontend/components/ssh/SshRemoteBrowser.tsx`（主机卡片里、隧道面板下方）：路径框 + 上一级 + 只读列表，空路径即登录目录，错误的 `message` 原样显示。
- 界面上与传输能力相关的开关只允许有一处判断：隧道面板按「能否无终端认证」放行，能力横幅按 `capabilities.available` 显示，两者的文案都必须说清是进程内客户端（旧文案「需要装 OpenSSH」「隧道无法回答密码提示」是 shell-out 时代的）。

## 从哪读起

- `shared/ssh-hosts.ts` / `shared/ssh-tunnels.ts`：类型、限额、路径归一、`user@host:port` 格式化、隧道与远端目录的形状。
- `server/lib/ssh-hosts-store.ts`：单例 store，唯一写入者；`onSecretEncryptionChange` 注册重写。
- `server/lib/ssh-known-hosts.ts`：信任文件解析（两种行）/指纹/信任/重置，纯文件逻辑、不碰网络。
- `server/lib/ssh-transport.ts`：唯一连接实现（`ssh2`）。`openSshSession` 的 `verifyHostKey` 决定指纹能否使用，`onHostKey` 在比对前拿到指纹，`onKeyboardPrompt` 转接认证提示。
- `server/services/ssh-host-service.ts`：摘要投影、增删改、项目关联、`authSpec`、`hostKeyPolicy`、`connectSshHost`、known-host 状态机、`probeSshHost`；`setSshHostTransportForTests` 注入假连接与假 TCP 探测。
- `server/services/ssh-tunnel-service.ts`：`Bun.listen` 监听回环 + `forwardOut` 逐连接转发，状态机与上限。
- `server/services/ssh-remote-fs-service.ts`：`readdir` 结果转条目、排序、截断、路径校验。
- `server/services/__tests__/ssh-server-fixture.ts`：进程内 `ssh2` 服务端 fixture（真握手、密码/keyboard-interactive/publickey、exec、shell），测试用它代替网络。

## 改它时

- 新增任何"对远端做点什么"的功能，走 `connectSshHost`；不要把 `openSshSession` 直接接到服务层，也不要在调用处自己判断指纹。
- 改信任文件格式时保持两条读路径：旧 OpenSSH 行和新指纹行必须都能算出一致的指纹，否则升级会让已信任的主机全部变 `changed`。
- 改探测 outcome 名称要同时改 `shared/ssh-hosts.ts` 的联合类型、`OUTCOME_MESSAGES` 和两个 locale 的 `sshProbeOutcome_*`。
- 隧道与终端都持有长连接：新增清理路径必须同时停监听、关连接，并在 `registerPostShutdownHook` 里覆盖，否则会留下没人管的端口或连接。
- 终端侧的行为改动（排队输入、提示转接、关闭顺序）在 `server/terminal/__tests__/runtime-ssh.test.ts` 里用真握手验证，别用假会话替代。
