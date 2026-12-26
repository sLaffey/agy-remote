# M1 接口契约与分工（架构师冻结，2026-12-26）

本文是 M1（连接与会话层）的实现依据。**`src/contract.ts` 是冻结契约**：只允许新增可选字段/新类型，禁止改语义；需要改动时停下来报告，不要自行修改。

## 1. 范围

M1 交付：插件骨架、配置与主机白名单、SshTransport、持久 shell、tmux/nohup 作业、审计日志，以及 MCP 工具面：

`remote_status`、`remote_connect`、`remote_exec`、`remote_shell_exec`、`remote_shell_state`、`remote_job_start`、`remote_job_status`、`remote_job_output`、`remote_job_cancel`、`remote_job_list`、`remote_session_list`、`remote_session_kill`。

**不在 M1**：文件读写/编辑/搜索（M2）、hooks/rules/skills（M3）。因此 M1 **不要**创建 `hooks.json`、`rules/`、`skills/`。

## 2. 目录归属（并行实现的边界）

| 归属 | 路径 | 说明 |
| :--- | :--- | :--- |
| 架构师（冻结） | `src/contract.ts`、`tsconfig.*.json`、`package.json`、本文 | 只读 |
| **core** | `src/config/`、`src/transport/`、`src/session/`、`src/sessions/`、`src/jobs/`、`src/audit/`、`src/util/`、`src/runtime.ts` | 配置、ssh 传输、持久 shell、tmux 会话、作业、审计、工具函数、Runtime 组装 |
| **core** 测试 | `test/unit/`、`test/integration/`、`test/helpers/`、`scripts/sshd-test.mjs` | 含临时 sshd 集成测试 |
| **surface** | `src/mcp/`、`src/tools/`、`src/index.ts`、`scripts/build.mjs`、`plugin.json`、`mcp_config.json`、`README.md` | MCP 协议、工具注册与 schema、构建、清单 |
| **surface** 测试 | `test/protocol/`、`test/fakes/` | 用 fake Runtime/Transport，不依赖 core 实现 |

core 只依赖 `src/contract.ts`；surface 依赖 contract + core 的**公开导出**（下节冻结），core 不得反向依赖 surface。

### 2.1 core 公开 API（冻结，surface 只依赖这些）

```ts
// src/config/index.ts
export function resolveStateDir(workspacePath: string, env?: NodeJS.ProcessEnv): string;
export function defaultConfig(): Config;
export function loadConfig(stateDir: string): Promise<Config>;                 // CONFIG_MISSING / CONFIG_INVALID
export function saveConfig(stateDir: string, config: Config): Promise<void>;
export function resolveProject(config: Config, workspacePath: string): ProjectMapping; // PROJECT_UNMAPPED
export function listSshConfigHosts(sshConfigPath?: string): Promise<string[]>;        // 只返回具体 Host（无 * ? !）
export function isHostAllowed(host: string, config: Config, sshConfigHosts: string[]): boolean;

// src/transport/index.ts
export function createSshTransport(
  ctx: ResolvedContext,
  opts?: { sshBinary?: string; knownHostsFile?: string },
): Transport;

// src/jobs/index.ts
export function createJobManager(ctx: ResolvedContext, transport: Transport): JobManager;

// src/sessions/index.ts
export function createSessionManager(ctx: ResolvedContext, transport: Transport): SessionManager;

// src/audit/index.ts
export function createAuditLog(stateDir: string, enabled: boolean): AuditLog;

// src/util/index.ts
export function sliceOutput(text: string, maxChars: number): OutputSlice;             // head+tail
export function redactCommand(command: string, maxChars?: number): string;
export function toBase64(text: string): string;
export function assertInsideRoot(root: string, candidate: string): string;            // 词法校验，PATH_OUTSIDE_ROOT

// src/runtime.ts
export function createRuntime(opts: { workspacePath: string; env?: NodeJS.ProcessEnv }): Runtime;
```

- `resolveStateDir` 默认返回 `<workspacePath>/.agents/agy-remote`（绝对路径）；环境变量 `AGY_REMOTE_STATE_DIR` 可覆盖。
- `createSshTransport` 的 `knownHostsFile` 仅供测试夹具使用（指向临时 sshd 的 known_hosts）；生产路径不传。
- `Runtime.transport()` / `jobs()` / `sessions()` 必须复用同一 transport 实例；`resolve()` 变化后（`connect` 换了 host）要重建 transport。

## 3. 硬性不变量

1. **零运行时依赖**：只用 Node 内置模块（`node:child_process`、`node:fs`、`node:path`、`node:crypto`、`node:os`、`node:net`）。构建产物 `dist/*.mjs` 单文件 ≤ 1 MiB。
2. **禁止把模型文本拼进远端 shell**：所有用户/模型提供的字符串（命令、cwd、路径、作业名）必须 **base64 内嵌**到远端脚本里，远端用 `base64 -d` 解码；本地只拼固定脚本骨架。单元测试必须覆盖注入 payload（引号、换行、`$()`、反引号、`;`、`&&`、Unicode）并断言脚本里**不出现**原始 payload。
3. **ssh 调用一律 argv 数组**（`spawn('ssh', [...args])`），绝不使用 `shell: true`，绝不把字符串拼成命令行。
4. **认证**：固定 `-o BatchMode=yes`；不读、不记、不打印私钥；不使用任何交互式输入。
5. **主机白名单**：允许的主机 = `~/.ssh/config` 中的具体 `Host`（不含 `*` `?` `!`）∪ 插件配置 `hosts` 中显式声明的主机；若配置了 `allowHosts` 则取交集。白名单外的 host 一律 `HOST_NOT_ALLOWED`。**拒绝裸 IP/任意字符串**（除非它在上述集合里）。
6. **远端根沙箱**：所有远端路径先规范化（远端 `realpath` / `cd -P`），必须落在 `project.root` 内，否则 `PATH_OUTSIDE_ROOT`；拒绝 `..` 逃逸与越根符号链接。
7. **只读模式**：`readOnly` 由插件自身强制（写类/破坏性操作直接 `READ_ONLY`）。
8. **输出预算**：每个工具结果 payload ≤ `config.maxOutputChars`（默认 8000，硬上限 9000；宿主在 10,240 字符处截断并溢盘）。截断用 head+tail，并在文本里写明省略字符数与取回方式。
9. **审计**：`ResolvedContext.stateDir/audit.jsonl` 追加式；命令先脱敏（`--password/--token/--secret/-p` 等值替换为 `***`）并限长。
10. **失败不静默**：任何失败都必须返回结构化错误（`RemoteError`：code + message + hint），不得返回"成功但空结果"。

## 4. 持久 shell 协议（已实测）

- 进程：`ssh -T <opts> <host> <shell>`，无 PTY。
- 每条命令包裹为（**不要**额外插入前导换行）：

  ```sh
  { <command>
  } 2>&1
  printf '%s %s\n' "<MARKER>" "$?"
  ```

  其中 `<MARKER>` = `MARKER_PREFIX + 32 位随机 hex + "__"`（每条命令重新生成）。
- 解析：用 `MARKER_RE_SOURCE` 逐行匹配；取 marker 行之前的内容作为输出，并**去掉我们注入的那一个结尾换行**；退出码取捕获的数字。输出里出现其他 marker 不得影响解析。
- 串行队列：同一 shell 的调用排队执行，绝不交错。
- 超时：**不杀远端进程**；标记 shell 为 tainted → 关闭本地 ssh → 下次调用时重建，并在 `ShellResult.shellRespawned` / `note` 中说明 cwd/env 已丢失。
- **初始化（每条新通道一次）**：`ssh … <shell>` 起来时 cwd 是登录 shell 的 `$HOME`，所以第一条调用方命令之前必须先跑一次固定初始化命令进入项目根：`cd -- "$(printf '%s' '<base64 root>' | base64 -d)"`（root 同样 base64 内嵌）。超时重建后的新通道**同样**要重新初始化。初始化失败（非 0 退出 / 超时 / 通道关闭）必须结构化报错（`INVALID_ARGUMENT` / `TIMEOUT` / 分类后的 ssh 错误），**丢弃该通道且绝不执行调用方的命令**；下一次调用重新建通道重试。
- 持久 shell **不做根沙箱**：初始化只保证起点在项目根，之后 `cd` 到哪里由命令决定（它本来就执行模型给的任意命令）。需要沙箱语义时用一次性 `exec`（cwd 越根拒绝）或文件层工具。

## 5. 作业模型（已实测）

- 远端目录：`<remoteStateDir>/jobs/<jobId>/`，含 `cmd.sh`（base64 解码后的命令）、`log`、`status`（退出码）、`meta`（键值，值均 base64）、`pid`（nohup）。
- tmux：`tmux new-session -d -s agy-remote-<jobId> "<runner>"`；nohup：`setsid nohup sh -c "<runner>"`（便于按进程组取消）。
- `<runner>` 固定为：`sh <jobdir>/cmd.sh > <jobdir>/log 2>&1; echo $? > <jobdir>/status`。
- 状态：有 `status` 文件 → `done`（exit 0）或 `failed`（非 0）；否则 `running`；目录缺失 → `JOB_NOT_FOUND`。
- 取消：tmux → `kill-session`；nohup → 杀 `pid` 所在进程组。
- 作业必须**跨插件重启可续查**（状态全在远端）。

## 6. 一次性 exec（已实测）

`ssh -T <opts> <host> sh -s`，脚本从 stdin 写入，骨架固定：

```sh
cd -- "$(printf '%s' '<b64 cwd>' | base64 -d)" 2>/dev/null || { echo '__AGY_REMOTE_CWD_MISSING__' >&2; exit 126; }
R="$(printf '%s' '<b64 root>' | base64 -d)"
RP="$(cd -- "$R" 2>/dev/null && pwd -P)" || { echo '__AGY_REMOTE_CWD_MISSING__' >&2; exit 126; }
if [ "$RP" = / ]; then RP=""; fi
case "$(pwd -P)" in
  "$RP"/*|"$RP") ;;
  *) echo '__AGY_REMOTE_OUTSIDE_ROOT__' >&2; exit 127 ;;
esac
printf '%s' '<b64 command>' | base64 -d | sh
```

（远端侧把 root **规范化后**再与 `pwd -P` 比较：root 自身是符号链接或位于符号链接之后时**允许**，root 内部的符号链接逃逸仍然**拒绝**。`cwd` 或 root 不存在/不可进入 → `__AGY_REMOTE_CWD_MISSING__` + exit 126，映射为 `INVALID_ARGUMENT`；越根 → `__AGY_REMOTE_OUTSIDE_ROOT__` + exit 127，映射为 `PATH_OUTSIDE_ROOT`。`cwd` 缺省时用 `project.root`。实现见 `src/util/script.ts` 的 `buildRootGuard()`，`jobs` 的 start 脚本复用同一段。）

stdout/stderr 分离收集；退出码取 ssh 退出码；超时则杀本地 ssh 并置 `remoteMayStillRun: true`。

## 7. 连接层

- `-o ControlMaster=auto -o ControlPersist=<controlPersistSec>s -o ControlPath=<控制目录>/%C`（目录 0700）。**控制目录必须满足长度约束**：`%C` 展开为 40 位哈希，ssh 创建套接字时再追加 17 位随机后缀，因此 `控制目录长度 + 58 ≤ 107`（实测：目录 49 字符可用、51 字符报 `unix_listener: path … too long for Unix domain socket`）。优先用 `<stateDir>/cm`；超出时改用 `os.tmpdir()/agy-remote-<uid>-<sha256(stateDir) 前 12 位>`（0700，且必须校验：非符号链接、属主为当前用户）；仍不可用则降级为 `ControlMaster=no`（功能完整，仅失去连接复用），**绝不能因为控制套接字问题让 ssh 整体失败**。
- `-o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=<connectTimeoutSec>`。
- `-o StrictHostKeyChecking=yes`（不自动写入 known_hosts；测试用临时 sshd 时由测试夹具显式指定 `UserKnownHostsFile`）。
- 能力探测 `capabilities()`：一次 exec 里用 `command -v` 探测 `tmux` / `rg` / `rsync` / `base64` / `bash`，并取 `hostname`、`id -un`、`$SHELL`。

## 8. 测试要求

- **单元测试**（`node:test`，无依赖）：配置解析与项目映射、主机白名单、路径沙箱、base64 脚本构造与注入 payload、marker 解析、输出 head+tail 截断、审计脱敏。
- **集成测试**：`scripts/sshd-test.mjs` 在 `.research/m1-sshd/` 起一个**隔离 sshd**（127.0.0.1 随机空闲端口，自带 host key 与 authorized_keys，**绝不读写 `~/.ssh`**、绝不碰系统 sshd），测试结束必须关停；`/usr/bin/sshd` 不存在时跳过并打印原因。覆盖：exec、持久 shell（cwd/env/退出码/stderr/伪造 marker/Unicode/超时重建）、tmux 作业与 nohup 退化、取消、跨"重启"续查。
- **协议测试**（surface）：用 `test/fakes/` 里的 fake Runtime 驱动 MCP server，验证 `initialize` / `tools/list` / `tools/call`、schema 体积 ≤ 1280 B、错误映射、超时与截断。
- 两侧各自只跑自己的 typecheck（`npm run typecheck:core` / `npm run typecheck:surface`）与自己的测试；**不要**跑全量构建（`scripts/build.mjs` 由 surface 拥有，集成阶段由架构师执行）。

## 9. 禁止事项

- 不修改 `~/.ssh`、`~/.gemini`、系统 sshd；不安装/卸载任何 agy 插件；不发起除测试 sshd 外的真实 SSH 连接。
- 不创建 `hooks.json` / `rules/` / `skills/`（M3）。
- 不修改 `src/contract.ts`、`package.json`、`tsconfig.*.json`、本文。
- 不在仓库外写文件（临时产物只放 `.research/m1/`）。
