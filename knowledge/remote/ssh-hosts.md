---
id: remote.ssh-hosts
title: SSH 主机
summary: 连接管理器：加密的 SSH 配置存储、自有的 known_hosts、非交互探测、项目关联，以及基于它的 SSH 终端、端口转发与远端目录浏览。
anchors:
  - server/lib/ssh-hosts-store.ts
  - server/lib/ssh-known-hosts.ts
  - server/services/ssh-host-service.ts
  - server/routes/ssh-hosts.ts
  - server/lib/validators/ssh-hosts.ts
  - shared/ssh-hosts.ts
  - server/services/__tests__/ssh-host-service.test.ts
  - server/lib/__tests__/ssh-known-hosts.test.ts
  - shared/ssh-tunnels.ts
  - server/services/ssh-tunnel-service.ts
  - server/services/ssh-remote-fs-service.ts
  - server/lib/validators/ssh-tunnels.ts
  - server/services/__tests__/ssh-tunnel-service.test.ts
  - server/services/__tests__/ssh-remote-fs-service.test.ts
  - frontend/components/terminal/SshTerminalMenu.tsx
  - server/services/terminal-service.ts
  - frontend/lib/api/ssh-hosts.ts
  - frontend/routes/settings/ssh.tsx
keywords:
  - SSH
  - SSH 主机
  - /api/ssh-hosts
  - ssh-hosts.json
  - ssh_known_hosts
  - known_hosts
  - 主机指纹
  - fingerprint
  - StrictHostKeyChecking
  - ssh-keyscan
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
  - ssh -L
  - 远端目录
  - remote-fs
status: draft
verified_at: 35c9099a0eac50f0d90fddb4b2724630aa2baeb9
---
# SSH 主机

管理员维护的一组 SSH 连接配置：主机、端口、用户名、认证方式、可选代理，外加"这台机器服务哪个项目目录"的关联。模型照搬 LiveAgent（`Stack-Cairn/LiveAgent` 的 `commands/config/settings/ssh`），存储与主机校验是 NarraFork 自己的选择。

## 关键规则

- 配置只存一份文件 `$NARRAFORK_HOME/ssh-hosts.json`，整份经 `secret-store`（`server/lib/secret-store.ts`）AES-256-GCM 加密；`settings.secrets.encrypt=false` 时降级为明文 0600。文件读不出来时 store 标记 `readable=false` 并拒绝写入，绝不覆盖唯一副本（同 `provider-keys.ts` 的规则）。
- API 只回 `SshHostSummary`：密码、私钥正文、口令、代理密码全部剥离，只留 `passwordConfigured` / `privateKeyConfigured` / `privateKeyPassphraseConfigured` / `proxy.passwordConfigured`。字段是**缺席**而不是空串——空串会被前端误读成"没设密码"。私钥**路径**是路径，照常返回。
- 更新是部分更新：密钥字段缺席=保留，空串=保留，清空要显式 `clearPassword` / `clearPrivateKey` / `clearPrivateKeyPassphrase`。切到 `keyboardInteractive` 会清掉用不上的密码与私钥。
- 主机钥匙校验用 NarraFork **自己的** `$NARRAFORK_HOME/ssh_known_hosts`（OpenSSH 原生格式），`ssh` 一律带 `-o UserKnownHostsFile=<该文件> -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes`。不写操作员的 `~/.ssh/known_hosts`：在那里"顺手信任"会放宽他们自己 `ssh` 会话的信任面。未知主机的连接直接失败，靠 `POST /:id/known-host/trust` 显式导入指纹。
- 指纹是本地算的 `SHA256:` + base64（无 padding），与 `ssh-keygen -lf` 一致，因此不需要 `ssh-keygen` 参与；读取解析时忽略 `@marker`、逗号列表、通配符和 `|1|` 哈希行——无法命名成一条决策的信任项不展示。
- 探测分两步：先 TCP 握手（`Bun.connect`）判断端口通不通，再按认证方式决定能否非交互验证。`password` / `keyboardInteractive` 一律返回 `interactive-required`（"端口通，但只能交互验证"），而不是伪造一个"认证失败"；只有 `privateKey` + 已配置路径才真跑 `ssh -o BatchMode=yes ... exit 0`，并按 stderr 分类成 `auth-failed` / `host-key-untrusted` / `passphrase-required` / `unreachable` / `ssh-missing` / `timeout`。
- 项目关联的键一律经 `normalizeSshProjectPathKey`：分隔符归一、去重复与尾部斜杠、盘符路径小写（POSIX 大小写敏感，保留）。删除主机时自动从所有关联里摘掉；写入时丢弃未知主机 id。
- 整组路由 `assertAdmin`，读也要求管理员：配置里是"这台实例能进哪些机器"的清单，属基础设施信息，与 `/api/devices` 同一把尺。
- `ssh-hosts.json` 与 `ssh_known_hosts` 都进了 `fs-secret-paths.ts` 的拒读名单，`/api/fs/preview|download` 取不到。
- SSH 终端（`createTerminal({ sshHostId })`）是本地 PTY 里跑系统 `ssh`：忽略 `deviceId`、不走 dtach（dtach 附着的是 shell 而不是客户端）、cwd 用服务器 home。认证保持交互，服务端不重放保存的密码。路由层对 `sshHostId` 额外要求管理员，叙述者写权限不放宽它。
- 隧道是 `ssh -N -L 127.0.0.1:PORT:remoteHost:remotePort` 子进程，监听地址写死回环、`ExitOnForwardFailure=yes`、就绪判定是连得上本地端口而不是进程还活着；上限 16 条运行中、保留 32 条记录，服务器关闭时由 `registerPostShutdownHook` 全部 kill。
- 隧道与远端目录列表都需要 `privateKey` + `privateKeyPath`（`requireBatchSshHost`）：`BatchMode=yes` 无法代答密码提示，密码型配置直接报明确错误而不是伪装成认证失败。
- 传输层是系统 OpenSSH 客户端，所以「这台机器有没有 `ssh`」是运行时问题：`getSshCapabilities()`
  跑一次 `ssh -V`（版本取 stderr 首行逗号前的部分），设置页据此显示横幅。缺客户端时探测报
  `ssh-missing`，不要并进「认证失败」。
- 远端目录列表一次 `ssh` 调用：`{ cd -- '<path>' || 哨兵; } && pwd && LC_ALL=C ls -1AF | head -n 501`。路径经 `shellQuote` 转义，远端 `head` 限流，返回上限 500 条并带 `truncated`。

## 从哪读起

- `shared/ssh-hosts.ts`：类型、限额、路径归一与 `user@host:port` 格式化，前后端共用。
- `server/lib/ssh-hosts-store.ts`：单例 store，唯一写入者；`onSecretEncryptionChange` 注册重写。
- `server/lib/ssh-known-hosts.ts`：known_hosts 解析/指纹/信任/重置，纯文件逻辑、不跑 `ssh`。
- `server/services/ssh-host-service.ts`：摘要投影、增删改、项目关联、known-host 状态机、`buildSshArgs`、`probeSshHost`；`setSshHostTransportForTests` 注入假 runner 与假 TCP 探测。
- `server/services/ssh-tunnel-service.ts`：隧道生命周期（分配端口、启动、就绪轮询、失败归类、停止、关闭钩子）；`setSshTunnelTransportForTests` 注入假进程/假探测/假分配器。
- `server/services/ssh-remote-fs-service.ts`：远端目录命令构造与 `ls -F` 解析。
- `shared/ssh-tunnels.ts`：隧道与目录列表的共享类型、限额、端点格式化。
- `server/routes/ssh-hosts.ts`：`/api/ssh-hosts` 全部端点（含 `/capabilities`、`/tunnels` 与 `/remote-fs`）。
- `frontend/routes/settings/ssh.tsx` + `frontend/lib/api/ssh-hosts.ts`：设置页 `/settings/ssh`（导航项在 `frontend/lib/settings-nav.ts` 的 `instance` 组、`ADMIN_PATHS` 里）。表单只有"已保存"占位符，清空靠显式勾选，因为页面从未收到过秘密；`SshTunnelsSection` 是卡内的转发面板。
- `frontend/components/terminal/SshTerminalMenu.tsx`：叙述者终端里的「SSH 会话」入口，非管理员不渲染。

## 改它时

- 加字段：`shared/ssh-hosts.ts` 类型 → `server/lib/ssh-hosts-store.ts` 的 `parseHost`（旧文件向后兼容）→ `server/lib/validators/ssh-hosts.ts` → `ssh-host-service.ts` 的 `toSshHostSummary` / `createSshHost` / `updateSshHost`。**不要**把新密钥字段放进摘要，只放 `*Configured`。
- 改 ssh 参数：只改 `buildSshArgs`，探测/终端/隧道/远端列表都从它取参数，否则几条路径的主机校验模式会分叉；只属于某个用途的开关放进 `extraOptions`（位于目标之前，否则 `ssh` 会当成远端命令）。
- 改隧道状态机：`server/services/__tests__/ssh-tunnel-service.test.ts` 锁定了转发参数、密码配置拒绝、未就绪/超时/失败三种结局与停止幂等；`readyTimeoutMs` / `readyPollMs` 是给测试用的注入项，不要把 12 秒窗口写死进断言。
- 改指纹或解析规则：`server/lib/__tests__/ssh-known-hosts.test.ts` 覆盖了 22 与非 22 端口的写法、`@marker`/哈希/通配跳过、轮换替换与保留外部行。
- 改探测分类：`server/services/__tests__/ssh-host-service.test.ts` 的 "key auth success, rejection, missing binary and untrusted host key are distinguished" 是这套映射的锁；同时保持"没有凭证的失败不报成认证失败"。
- 加页面或改导航：`frontend/lib/settings-nav.ts` 的 `instanceItems` + `ADMIN_PATHS` + `frontend/lib/settings-nav.test.ts` 的 `EXPECTED_INSTANCE` 三处必须同时改，否则锁定的清单测试会失败；探测结论的 i18n 键在 `ssh.tsx` 的 `PROBE_MESSAGE_KEYS`，与 `SshProbeOutcome` 逐一对应。

## 相关

- [设备与远程执行](devices.md)：服务端把工具调用发给装了执行器的机器，与本节点（服务端作为 SSH 客户端）互补：设备走自研 RPC，SSH 走系统 `ssh`。
- [终端](../platform/terminal.md)：终端运行时与 PTY 抽象，SSH 会话复用它的 `TerminalSpawnOptions`。
