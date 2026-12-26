# M3 接口契约（整会话远端化：hooks / rules / skills）

> 状态：**冻结**（2026-12-26）。`src/contract.ts` 已加入 `GuardMode` / `GuardConfig` / `Config.guard`（纯增量）。
> M3 不触碰 M1/M2 的 core 与 surface 实现文件；验收（typecheck / 单测 / 构建 / validate / 端到端）由架构师执行。

## 1. 目标

让「一个会话整体在远端运行」真正成立：会话开始就告诉 agent 远端模式与工具映射；远端模式下用 `PreToolUse` 护栏拒掉本地文件/命令工具与 agy-fast 工具，并给出**替代工具名**。

**护栏不是安全边界**：hook 出错必须 fail open（放行），真正的边界是 MCP server 自身的白名单/沙箱与 Antigravity 权限审批。

## 2. 归属（与 M1/M2 并行不冲突）

| 归属 | 路径 |
| :--- | :--- |
| **guard** | `src/guard/index.ts`、`src/guard/hook.ts`、`hooks.json`、`rules/AGENTS.md`、`skills/agy-remote/SKILL.md`、`scripts/build.mjs`（**只新增** guard 打包入口，不得改动 mcp-server 入口）、`test/unit/guard/*.test.ts` |
| 架构师 | `src/contract.ts`、`tsconfig.*.json`、`package.json`、本文 |

`tsconfig.core.json` 已包含 `src/guard/**/*.ts`；`test/unit/**/*.ts` 已在 include 内。

## 3. hook 输入契约（M0 实测，字段名以此为准）

stdin 是单个 JSON：

```json
{
  "hookEventName": "SessionStart" | "PreInvocation" | "PreToolUse" | "PostToolUse" | "Stop",
  "cwd": "/abs/session/cwd",
  "conversationId": "…", "rootConversationId": "…",
  "toolCall": { "name": "run_command", "args": { "CommandLine": "…", "WaitMsBeforeAsync": 5000, "toolSummary": "…" } },
  "stepIdx": 11, "invocationNum": 4, "initialNumSteps": 12,
  "terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "continuationActive": false, "error": ""
}
```

- 环境变量：`PLUGIN_ROOT` 可用；**仓库级插件的 `PLUGIN_DATA` 为空**；hook 进程 cwd = 插件目录。
- 内置工具实参名：`run_command` → `{CommandLine, WaitMsBeforeAsync, toolSummary}`；`read_file` → `{Path, StartLine, EndLine}`；`write_file` → `{Path, Content}`。
- MCP 工具名形如 `mcp_<plugin>_<server>_<tool>`（本插件为 `mcp_agy-remote_remote_*`；agy-fast 为 `mcp_agy-fast_fast_*`）。
- 输出（stdout，单行 JSON）：`{ "injectSteps": [{ "systemMessage": { "systemMessage": "…" } }] }`、`{ "decision": "deny", "reason": "…" }`、`{ "decision": "ask", "reason": "…" }`、或 `{}`（放行/无操作）。

## 4. 公开 API（`src/guard/index.ts`）

```ts
export type GuardState = {
  remote: boolean;          // 该工作区是否有项目映射
  host: string; root: string; readOnly: boolean;
  mode: GuardMode;          // 'off' | 'deny' | 'ask'，缺省 'deny'
  allowAgyFast: boolean;
  allowReadPrefixes: string[];
  brainPrefix: string;      // 溢盘目录前缀，允许 read_file
};

export function resolveGuardState(opts: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (absPath: string) => string | null;   // 注入以便测试；默认 fs.readFileSync
}): GuardState;

export type GuardDecision =
  | { kind: 'none' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason: string };

export function decide(state: GuardState, call: { toolName?: string; toolArgs?: Record<string, unknown> }): GuardDecision;
export function sessionMessage(state: GuardState): string;
```

`src/guard/hook.ts`：读 stdin → `resolveGuardState({ cwd: inp.cwd, env: process.env })` → `SessionStart` 输出 `sessionMessage`，`PreToolUse` 输出 `decide(...)`，其他事件输出 `{}`；任何异常 → `{}` + exit 0。

**状态解析规则**：
1. `stateDir` = `env.AGY_REMOTE_STATE_DIR`，否则从 `cwd` 起向上（最多 32 层）找第一个含 `.agents/agy-remote/config.json` 的目录。
2. 读 `config.json`（> 64 KB 或解析失败 → `remote: false`）。
3. 映射匹配：先 `projects[cwd]`，再逐级祖先目录的键，最后 `projects["default"]`；都没有 → `remote: false`。
4. `mode` = `config.guard?.mode ?? 'deny'`；`allowAgyFast` = `config.guard?.allowAgyFast ?? false`；`allowReadPrefixes` = `config.guard?.allowReadPrefixes ?? []`（只接受绝对路径前缀）。
5. `brainPrefix` = `${env.HOME ?? ''}/.gemini/antigravity-cli/brain/`。

## 5. 决策矩阵（`remote === true` 时）

| 工具 | 动作 | reason 必须包含 |
| :--- | :--- | :--- |
| `run_command` | deny | `mcp_agy-remote_remote_exec`、`mcp_agy-remote_remote_shell_exec`、长任务 `mcp_agy-remote_remote_job_start` |
| `write_file` | deny | `mcp_agy-remote_remote_write` |
| `edit_file` | deny | `mcp_agy-remote_remote_edit` |
| `read_file` | **放行**，当 `args.Path` 落在 `brainPrefix` 或某个 `allowReadPrefixes` 之下；否则 deny | `mcp_agy-remote_remote_read` |
| `^mcp_agy-fast_` | deny（除非 `allowAgyFast`） | `mcp_agy-remote_remote_search` / `_read` / `_write` / `_edit` |
| `call_mcp_tool` | **仅当** `JSON.stringify(args)` 匹配 `/agy-fast/` 时 deny；否则放行 | 同上 |
| `mcp_agy-remote_remote_*` | 放行（绝不拦自己） | — |
| 其他内置工具（`manage_task`/`update_steps`/`ask_question`/`search_web`/subagent/swarm/`list_resources`/`read_resource` 等） | 放行 | — |

- `mode: 'off'` → 全部放行（SessionStart 仍注入 ON 文案并注明护栏已关闭）。
- `mode: 'ask'` → 用 `decision: 'ask'`（GUI 可弹窗；**headless `-p` 下会终止本轮**，文档必须写明）。
- `remote === false` → 全部放行，SessionStart 注入 OFF 文案。
- reason 里必须带上下文：`remote mode is ON for this workspace (<host>:<root>)`。

## 6. SessionStart 注入文案（≤ 1200 字符，含校验标记）

ON：
```
[agy-remote] remote mode ON (AGY_REMOTE_SESSION_OK) — this workspace is attached to <host>:<root> (readOnly=<bool>).
Project work must go through the remote tools: mcp_agy-remote_remote_exec / _shell_exec (commands), _job_start / _status / _output / _cancel (long tasks), _read / _write / _edit / _search / _fs (files), _status (attach info).
Local run_command / read_file / write_file / edit_file and agy-fast tools are blocked by a guard hook. If a local tool is genuinely needed, tell the user instead of working around the block.
Anything that may run longer than ~60 s must use remote_job_start, not remote_exec.
```

OFF：
```
[agy-remote] remote mode OFF (AGY_REMOTE_SESSION_OFF) — this workspace has no agy-remote project mapping. Call mcp_agy-remote_remote_connect(host, root) to attach it, or ignore this plugin.
```

## 7. rules / skills

`rules/AGENTS.md`（always_on，**≤ 400 tokens**，与其它插件共享 20k 预算）：
- 首行 `# agy-remote (AGY_REMOTE_RULE_OK)`。
- **条件式**：仅当远端模式 ON（SessionStart 消息或 `remote_status` 显示已映射）时适用；否则整条忽略。
- 工具映射表：命令 → `remote_exec` / `remote_shell_exec`；长任务 → `remote_job_start` + `_status` / `_output` / `_cancel`；读 → `remote_read`；写 → `remote_write`；改 → `remote_edit`（先 `dryRun` 看 diff 再落盘）；搜索 → `remote_search`；目录与元信息 → `remote_fs`；连接 → `remote_status` / `remote_connect`。
- 本地工具被拦时**不要绕过**、不要换别的本地工具，直接用远端等价物或告知用户。
- 路径一律用远端路径（相对远端根或远端绝对路径）；不要假设本地工作区里有远端文件。
- 不要用 `remote_exec` 阻塞等待长任务。

`skills/agy-remote/SKILL.md`（frontmatter：`name: agy-remote`；`description` ≤ 200 字符）：
`Work on a remote SSH host through agy-remote: attach a workspace, run commands and long jobs, read/write/edit/search remote files.`
正文：attach → status → 常用工具 → job 模型 → dryRun 编辑 → 常见错误码排错（`HOST_NOT_ALLOWED` / `PROJECT_UNMAPPED` / `PATH_OUTSIDE_ROOT` / `READ_ONLY` / `TIMEOUT` / `SSH_AUTH_FAILED`）。

## 8. 硬性不变量

1. **fail open**：任何异常（坏 JSON、超大输入、读文件失败、未知事件）→ stdout `{}`、exit 0；**不向 stderr 写噪音**（仅 `AGY_REMOTE_GUARD_DEBUG=1` 时写一行）。
2. **不 spawn、不联网、不 ssh、不读 `~/.ssh`**；只读一个 ≤ 64 KB 的 JSON；`hooks.json` 里 `timeout: 5`。
3. **不输出 `decision: "allow"`**（放行就省略 decision，避免绕过权限审批）；不使用 `overwrite`。
4. 只注册 `SessionStart` 与 `PreToolUse`（`matcher: "*"`）两个事件；输出 JSON 单行且 ≤ 2 KB。
5. `decide()` / `sessionMessage()` 是纯函数，不碰 process / fs。

## 9. hooks.json

```json
{
  "agy-remote-guard": {
    "SessionStart": [
      { "type": "command", "command": "node ./dist/hooks/guard.mjs", "timeout": 5 }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [{ "type": "command", "command": "node ./dist/hooks/guard.mjs", "timeout": 5 }]
      }
    ]
  }
}
```

## 10. 构建

`scripts/build.mjs` **新增**第二个入口：`src/guard/hook.ts` → `dist/hooks/guard.mjs`（esbuild，platform node、format esm、bundle、target node20）；保持 `dist/mcp-server.mjs` 入口与产物不变；两个产物都 ≤ 1 MiB（guard 预期 < 20 KB）。

## 11. 测试要求（`test/unit/guard/*.test.ts`）

- `resolveGuardState`：无 config / 有精确映射 / 祖先映射 / `default` 映射 / 坏 JSON / 超大文件 / `guard.mode` / `allowReadPrefixes` / `AGY_REMOTE_STATE_DIR` 覆盖。
- `decide`：§5 矩阵全表（含 brain 放行、`allowReadPrefixes` 放行、`allowAgyFast`、`call_mcp_tool` 精确匹配、不拦 `mcp_agy-remote_remote_*`、`mode: 'off' | 'ask'`、`remote: false`）。
- `sessionMessage`：含 `AGY_REMOTE_SESSION_OK` / `AGY_REMOTE_SESSION_OFF`，长度 ≤ 1200。
- `dist/hooks/guard.mjs` 端到端（`child_process` 跑一次）：空 stdin、坏 JSON、SessionStart、PreToolUse deny、未知事件 → 校验 stdout JSON 与 exit code 0。

## 12. 禁止事项

- 不修改 `src/contract.ts`、`package.json`、`tsconfig.*.json`、本文。
- 不修改 M1/M2 的 core 与 surface 文件（`src/{config,transport,session,sessions,jobs,audit,util,fs,runtime}.ts`、`src/{mcp,tools}/**`、`src/index.ts`、`plugin.json`、`mcp_config.json`）。
- 不安装/卸载任何 agy 插件；不写 `~/.ssh`、`~/.gemini`；不在仓库外写文件。
- 不跑 `agy -p` 会话（端到端由架构师执行）。
