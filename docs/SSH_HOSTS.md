# SSH 主机管理

管理员维护的一组 SSH 连接配置，以及每条连接的主机钥匙信任状态。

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

## 界面

设置页 `/settings/ssh`（`frontend/routes/settings/ssh.tsx`）在导航的「实例」组，仅管理员可见
（`frontend/lib/settings-nav.ts` 的 `instanceItems` + `ADMIN_PATHS`）。页面列出主机卡片、认证方式、
秘密是否存在、主机指纹状态、探测结果，并提供项目关联编辑。

表单里的秘密字段一律是空值加「已保存——留空表示保持不变」的占位符：页面从未收到过秘密，所以
空串只能是"不改"，删除要勾选 `sshClearPassword` / `sshClearPrivateKey`。

## 边界

- 目前提供连接管理、钥匙信任与连通性探测，外加设置页。交互式 SSH 终端会话、SFTP 浏览与端口
  转发尚未接入；终端侧若要复用，参数只应从 `buildSshArgs` 取，避免两条路径的主机校验模式分叉。
- 代理字段（`socks5` / `http`，含 `useSystemProxy`）已存储、界面可编辑，探测路径不消费它。

## 测试

- `server/lib/__tests__/ssh-known-hosts.test.ts`：解析、指纹、信任替换、重置、比较。
- `server/services/__tests__/ssh-host-service.test.ts`：摘要脱敏、部分更新与显式清空、项目键
  归一、加密落盘、`known-host` 状态机、探测分类、`buildSshArgs` 的信任参数。
