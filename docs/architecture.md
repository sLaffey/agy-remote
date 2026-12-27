# 架构与开发约定

本文面向要阅读、修改 agy-remote 源码的开发者：分层边界、core 公开 API、必须守住的硬性不变量、构建与测试方式。

- 远端协议细节（exec 骨架、持久 shell、作业、连接复用、文件层脚本）：[protocols.md](protocols.md)
- 整会话护栏（hooks / rules / skills）：[guard.md](guard.md)
- 设计取舍与裁决记录：[decisions.md](decisions.md)

## 1. 分层与依赖方向

| 层 | 路径 | 职责 |
| :--- | :--- | :--- |
| 契约 | `src/contract.ts` | core 与 surface 共享的类型与常量，**只增不改** |
| core | `src/config/`、`src/transport/`、`src/session/`、`src/sessions/`、`src/jobs/`、`src/audit/`、`src/util/`、`src/fs/`、`src/guard/`、`src/runtime.ts` | 配置与主机白名单、SSH 传输、持久 shell、tmux 命名会话、作业、审计、远端文件层、护栏决策、Runtime 组装 |
| surface | `src/mcp/`、`src/tools/`、`src/index.ts` | MCP 协议、工具注册与 schema、入口 |

依赖方向只有一条：`surface → core 的公开导出 → src/contract.ts`。core 不得反向依赖 surface；core 与 surface 都只依赖 Node 内置模块。

两个打包入口：

| 入口 | 产物 | 说明 |
| :--- | :--- | :--- |
| `src/index.ts` | `dist/mcp-server.mjs` | stdio MCP server，17 个工具 |
| `src/guard/hook.ts` | `dist/hooks/guard.mjs` | 护栏 hook（SessionStart / PreToolUse） |

## 2. core 公开 API

surface 只依赖下列导出（`src/contract.ts` 里的类型除外）：

```ts
// src/config/index.ts
export function resolveStateDir(workspacePath: string, env?: NodeJS.ProcessEnv): string;
export function defaultConfig(): Config;
export function loadConfig(stateDir: string): Promise<Config>;                        // CONFIG_MISSING / CONFIG_INVALID
export function saveConfig(stateDir: string, config: Config): Promise<void>;
export function resolveProject(config: Config, workspacePath: string): ProjectMapping; // PROJECT_UNMAPPED
export function listSshConfigHosts(sshConfigPath?: string): Promise<string[]>;         // 只返回具体 Host（无 * ? !）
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

// src/fs/index.ts
export function createRemoteFs(ctx: ResolvedContext, transport: Transport): RemoteFs;

// src/audit/index.ts
export function createAuditLog(stateDir: string, enabled: boolean): AuditLog;

// src/util/index.ts
export function sliceOutput(text: string, maxChars: number): OutputSlice;  // head+tail
export function redactCommand(command: string, maxChars?: number): string;
export function toBase64(text: string): string;
export function assertInsideRoot(root: string, candidate: string): string; // 词法校验，PATH_OUTSIDE_ROOT

// src/runtime.ts
export function createRuntime(opts: { workspacePath: string; env?: NodeJS.ProcessEnv }): Runtime;
```

- `resolveStateDir` 默认返回 `<workspacePath>/.agents/agy-remote`（绝对路径），`AGY_REMOTE_STATE_DIR` 可覆盖。
- `createSshTransport` 的 `knownHostsFile` / `sshBinary` 仅供测试夹具使用，生产路径不传。
- `Runtime.transport()` / `jobs()` / `sessions()` / `fs()` 复用同一 transport 实例；`connect` 换了 host 之后重建。
- 护栏的公开 API（`resolveGuardState` / `decide` / `sessionMessage`）见 [guard.md](guard.md)。

## 3. 硬性不变量

改动代码时必须守住下面每一条；违反其中任何一条都属于契约破坏，需要先停下来讨论。

1. **零运行时依赖**：只用 Node 内置模块；`dist/*.mjs` 单文件 ≤ 1 MiB。
2. **模型文本绝不拼进远端 shell**：命令、cwd、路径、作业名、文件内容、pattern、glob 一律 base64 内嵌到固定脚本骨架，远端 `base64 -d` 解码进变量后以双引号引用；绝不 `eval` 解码结果、绝不把解码文本拼进脚本文本。单元测试必须覆盖注入 payload（引号、换行、`$()`、反引号、`;`、`&&`、Unicode）并断言脚本里不出现原始 payload。
3. **ssh 调用一律 argv 数组**（`spawn('ssh', [...args])`），绝不使用 `shell: true`。
4. **认证**：固定 `-o BatchMode=yes`；不读、不记、不打印私钥；不使用任何交互式输入。
5. **主机白名单**：允许的主机 = `~/.ssh/config` 中的具体 `Host`（不含 `*` `?` `!`，不跟随 `Include`）∪ 配置 `hosts` 中显式声明的主机；配置了 `allowHosts` 时取交集。白名单外一律 `HOST_NOT_ALLOWED`。
6. **远端根沙箱**：所有远端路径先词法校验（`assertInsideRoot`），再在远端用 `pwd -P` / `realpath` 复核；根自身是符号链接允许，根内符号链接逃逸拒绝；越根一律 `PATH_OUTSIDE_ROOT`。持久 shell 是唯一例外（它执行模型给的任意命令）。
7. **只读强制**：`readOnly` 由 MCP server 自身强制（文件层写操作直接 `READ_ONLY`），不依赖工具注解；`denyExec` 的语义见 README 配置表。
8. **输出预算**：每个工具结果 payload ≤ `min(config.maxOutputChars, 9000)`；截断用 head+tail，并在文本里写明省略量与取回方式。
9. **内存有界**：单次 exec 的 stdout / stderr 各最多保留 8 MiB（头 4 MiB + 尾 4 MiB）；持久 shell 单通道最多保留 8 MiB 字符（丢弃最旧输出，marker 始终保留）。
10. **拒绝解析半截结果**：文件层一旦收到被传输层截断的输出，必须直接报错，不得返回半个文件或半份列表。
11. **审计**：命令类与变更类操作每次调用追加一条 `<stateDir>/audit.jsonl`（成功与失败都记）；命令先脱敏并限长 500 字符。
12. **失败不静默**：任何失败都必须返回结构化错误（`RemoteError`：code + message + hint）；批量操作用逐项 `error` 字段报告，空结果与失败必须可区分。
13. **护栏 fail open**：hook 的任何异常（坏 JSON、超大输入、读文件失败、未知事件）都输出 `{}` 并 exit 0；不 spawn、不联网、不 ssh、不读 `~/.ssh`。

## 4. 契约演进规则

`src/contract.ts` 只允许**新增可选字段或新类型**，禁止修改或删除既有语义。确需破坏性改动时，先改文档再改代码，并在 [decisions.md](decisions.md) 记录裁决。

## 5. 构建与测试

```bash
npm install
npm run typecheck          # core + surface（两个 tsconfig）
npm run test:unit          # core 单测（含 guard）
npm run test:protocol      # surface 协议测试（fake Runtime）
npm run test:integration   # 隔离 sshd 集成测试（无 sshd 时跳过并打印原因）
npm run build              # dist/mcp-server.mjs + dist/hooks/guard.mjs
npm run validate           # agy plugin validate --strict .
npm run verify             # 以上全部 + 产物体积与语法检查，末行 ALL GREEN
```

| 测试层 | 位置 | 覆盖 |
| :--- | :--- | :--- |
| 单元 | `test/unit/**` | 配置解析与项目映射、主机白名单、路径沙箱、base64 脚本构造与注入 payload、marker 解析、输出截断、审计脱敏、文件层 hunk 匹配与 diff、搜索解析、只读与 `denyExec` 拦截、guard 决策矩阵与 hook 端到端 |
| 协议 | `test/protocol/**` | 用 `test/fakes/` 的 fake Runtime 驱动 MCP server：`initialize` / `tools/list` / `tools/call`、schema 体积 ≤ 1280 B、错误映射、截断 footer、审计范围 |
| 集成 | `test/integration/**` | 真跑隔离 sshd：exec、持久 shell（cwd / env / 退出码 / stderr / 伪造 marker / Unicode / 超时重建）、tmux 作业与 nohup 退化、取消、跨"重启"续查、文件层往返一致与边界 |

### 测试夹具约束（改夹具前必读）

- **隔离 sshd**：`scripts/sshd-test.mjs` 在系统临时目录里自建 host key 与一次性客户端密钥对，监听 `127.0.0.1` 随机空闲端口，测试结束关停并删除临时目录。它**不读写 `~/.ssh`、不碰系统 sshd**。找不到 `sshd` / `ssh-keygen` 时打印原因并跳过（可用 `AGY_REMOTE_TEST_SSHD` / `AGY_REMOTE_TEST_SSH_KEYGEN` 指定路径）。
- **临时目录**：`test/helpers/tmp.ts` 一律在 `os.tmpdir()` 下建目录，测试不往仓库里写东西。
- **tmux 必须显式指定 socket**：tmux 在 `$TMUX` 存在时优先连接 `$TMUX` 指向的 server，继承调用方环境会让 `kill-server` 命中调用方自己的 server。夹具因此用 `ssh -o SetEnv=TMUX_TMPDIR=<私有目录>`（隔离 sshd `AcceptEnv TMUX_TMPDIR`）给每个 fixture 一台私有 tmux server；清理时显式 `-S <私有 socket>` + 净化环境（不含 `TMUX` / `TMUX_PANE`），并硬校验 socket 必须位于该 fixture 目录内。**任何本地 tmux 调用都不允许对默认 socket 执行 `kill-server`。**

## 6. 目录结构

```
plugin.json  mcp_config.json  hooks.json      清单（MCP server / hooks / 工具 eager 声明）
rules/AGENTS.md  skills/agy-remote/SKILL.md   整会话远端化的规则与技能
assets/logo.svg
src/contract.ts                                            冻结契约
src/{config,transport,session,sessions,jobs,audit,util,fs,guard}/ + src/runtime.ts   core
src/{mcp,tools}/ + src/index.ts                            surface
scripts/{build.mjs,verify.sh,sshd-test.mjs}
test/{unit,protocol,integration,helpers,fakes}/
dist/                                     构建产物（随仓库提交，安装无需自行构建）
docs/                                     本目录
```
