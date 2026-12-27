# agy-remote

让**一个 Antigravity 会话整体在远端 SSH 主机上运行**：命令、持久 shell、后台作业、文件读写 / 编辑 / 搜索全部落在远端，本地只留一个零依赖的 stdio MCP server 和一层护栏 hook。

- **只做 SSH**：spawn 系统 `ssh`，零运行时依赖；直接复用 `~/.ssh/config`、ProxyJump、ssh-agent，并自带连接复用。
- **整会话远端化**：rules + SessionStart 注入 + `PreToolUse` 拒绝矩阵把本地文件 / 命令工具与其它 MCP 工具挡在门外，agent 不会"顺手"在本地动手。
- **边界由 server 自己守**：主机白名单、远端根沙箱、只读模式、审计日志都在 MCP server 内强制；hook 只是护栏，出错即放行。

当前版本 **0.1.0**。CLI（`agy`）已端到端验证；GUI（Desktop / IDE）行为尚未实测，见[已知限制](#已知限制)。

## 什么时候用它

Antigravity 官方已有 *Connect over SSH*（在远端装 hub server，agent、工具、MCP、权限全部在远端跑）。**能装远端 hub 就优先用官方方案**；本插件覆盖它跑不了的场景：

| | 官方 Connect over SSH | agy-remote |
| :--- | :--- | :--- |
| 远端依赖 | 需要在远端安装 hub server（64 位 Linux + glibc 2.26+） | 只需要系统 `ssh` + POSIX `sh` + `base64`（`tmux` / `rg` 可选，缺失自动退化） |
| 状态 | 会话状态在远端 hub | 作业状态全在远端文件系统（跨插件重启可续查），本地只存配置与审计 |
| 复用 | 自带通道 | 复用 `~/.ssh/config`、ProxyJump、ssh-agent + ControlMaster 连接复用 |
| GUI 原生能力 | 完整 | 无原生 diff / 检查点：`remote_edit` 返回 diff 文本 |

典型用途：远端是容器 / 精简镜像 / 非 glibc 环境；只想让"干活的那部分"在远端而保留本地 IDE；需要可续查的后台作业与审计。

## 环境要求

- 本地：Node ≥ 20、系统 `ssh`（OpenSSH 客户端）、密钥或 ssh-agent（**不支持交互式密码 / 2FA**，固定 `-o BatchMode=yes`）。
- 远端：POSIX `sh`、`base64`；`tmux`（作业与命名会话，缺失时作业退化为 `setsid nohup`）；`rg`（搜索，缺失时退化为 `grep -rn`）。

## 安装

仓库自带构建产物（`dist/`），安装不需要 `npm install`：

```bash
git clone https://github.com/sLaffey/agy-remote.git
agy plugin install ./agy-remote        # 全局安装；用 agy plugin list 确认
```

其它方式：

- **只对某个工作区生效**：把插件目录放到 `<workspace>/.agents/plugins/agy-remote/`，新会话即生效，无需重启。
- **从源码构建**：`npm install && npm run build`（产物 `dist/mcp-server.mjs` 与 `dist/hooks/guard.mjs`，均 ≤ 1 MiB）。
- **校验**：`agy plugin validate --strict ./agy-remote`（应为零 error / warning）。

首次调用远端工具时 Antigravity 会请求授权；headless（`agy -p`）需要显式放行：

```bash
agy -p "..." --settings '{"permissions":{"allow":["mcp(agy-remote_remote/*)"]}}'
```

## 快速开始

让 agent 调用（或直接说"连到 prod 的 /srv/app"）：

```
remote_connect { "host": "prod", "root": "/srv/app" }
remote_status
```

`host` 必须是 `~/.ssh/config` 里的具体 `Host`，或在配置 `hosts` 中显式声明的主机；`root` 是远端绝对路径，之后所有远端路径都必须落在它里面。未配置映射时工具返回 `PROJECT_UNMAPPED` 并提示先连接——插件**不猜**远端根。

连上之后，会话开始会注入一行 `remote mode ON`，本地 `run_command` / `read_file` / `write_file` / `edit_file` 会被护栏拦下并指向远端等价工具。

## 17 个工具

| 工具 | 参数 | 返回 |
| :--- | :--- | :--- |
| `remote_status` | 无 | JSON：连接状态、主机、根目录、只读、能力探测 |
| `remote_connect` | `host?, root?, readOnly?, denyExec?, shell?, jobRunner?` | JSON：更新后的项目映射 |
| `remote_exec` | `command`（必填）, `cwd?, timeoutSec?` | 文本块：退出码、耗时、stdout / stderr |
| `remote_shell_exec` | `command`（必填）, `timeoutSec?` | 文本块：退出码、耗时、合并输出、重建提示 |
| `remote_shell_state` | 无 | JSON：shell 是否存活、远端 cwd、重建次数 |
| `remote_job_start` | `command`（必填）, `cwd?, name?, runner?` | JSON：`JobInfo`（含 `jobId`） |
| `remote_job_status` | `jobId`（必填） | JSON：`JobInfo` |
| `remote_job_output` | `jobId`（必填）, `offset?, tailBytes?, maxChars?` | 文本块：日志切片 + `totalBytes` / 窗口 / 续取方式 |
| `remote_job_cancel` | `jobId`（必填） | 文本块：是否取消、细节 |
| `remote_job_list` | 无 | JSON：作业列表（含更早会话启动的作业） |
| `remote_session_list` | 无 | JSON：本插件命名空间（`agy-remote-*`）内的 tmux 会话 |
| `remote_session_kill` | `name`（必填，必须 `agy-remote-*`） | 文本块：是否杀掉、细节 |
| `remote_read` | `paths`（1–20）, `ranges?, maxBytesPerFile?, encoding?` | JSON：逐文件内容 / 行区间 / 二进制与错误 |
| `remote_write` | `path`, `content`, `overwrite?, backup?, mode?` | JSON：写入字节数、是否新建、备份路径 |
| `remote_edit` | `edits`（1–50）, `dryRun?, bestEffort?, verify?, verifyTimeoutSec?` | JSON：逐文件 diff、`committed` / `rolledBack`、verify 结果 |
| `remote_search` | `queries`（1–20）, `maxChars?` | JSON：逐查询命中、`truncated`、`engine`（`rg` / `grep`） |
| `remote_fs` | `ops`（1–20）：`stat`/`list`/`mkdir`/`mv`/`rm`/`exists` | JSON：逐操作结果 |

持久 shell 的每条新通道（含超时重建后的新通道）都会先 `cd` 到项目根再执行第一条命令，因此 `remote_shell_state` 的 `cwd` 初始是项目根而不是 `$HOME`；初始化失败会直接报错，不会把命令跑在错误目录里。

所有工具的 schema 都额外声明了一个可选的 `toolSummary` 字符串属性（宿主注入，server 忽略）。失败一律 `isError: true`，文本形如 `[CODE] message`（有提示时追加 `Hint: ...`）；未知异常为 `[INTERNAL] ...`。被截断的 payload 会在末尾写明省略字符数与取回方式。

## 整会话远端化（hooks / rules / skills）

- `hooks.json`（`SessionStart` + `PreToolUse`，`timeout: 5`）：会话开始注入一行远端模式说明；远端模式下拒掉本地工具并给出替代工具名。
- `rules/AGENTS.md`（always_on，约 250 token）：条件式规则——远端模式 ON 时才适用，给出工具映射表。
- `skills/agy-remote/SKILL.md`：attach → 常用工具 → 作业模型 → dryRun 编辑 → 错误码排错。

**拒绝矩阵（远端模式 ON）**：

| 工具 | 动作 |
| :--- | :--- |
| `run_command` / `write_file` / `edit_file` | deny → 指向 `remote_exec` / `remote_shell_exec` / `remote_job_start` / `remote_write` / `remote_edit` |
| `read_file` | deny，**例外**：Antigravity 溢盘目录 `~/.gemini/antigravity-cli/brain/` 与 `guard.allowReadPrefixes` 之下放行 |
| `mcp_agy-fast_*` | deny → 指向 `remote_search` / `remote_read` / `remote_write` / `remote_edit`（`guard.allowAgyFast: true` 时放行） |
| `call_mcp_tool` | 仅当实参里出现 `agy-fast` 时 deny（不误伤其他 MCP server） |
| `mcp_agy-remote_remote_*` 与其余内置工具 | 放行 |

**护栏不是安全边界**：hook 崩溃、读不到配置、输入异常一律 fail open（放行）。真正拦得住的是 MCP server 自己的白名单 / 沙箱与 Antigravity 的权限审批。

## 配置

状态目录默认 `<workspace>/.agents/agy-remote/`，配置由 `remote_connect` 创建 / 更新，也可以手改：

```json
{
  "version": 1,
  "defaultHost": "prod",
  "hosts": {
    "prod": { "host": "prod", "user": "dev", "port": 22, "sshOptions": ["ProxyJump=bastion"] }
  },
  "projects": {
    "default": {
      "host": "prod",
      "root": "/srv/app",
      "readOnly": false,
      "denyExec": false,
      "shell": "bash",
      "jobRunner": "auto"
    }
  },
  "allowHosts": ["prod"],
  "guard": { "mode": "deny", "allowAgyFast": false, "allowReadPrefixes": [] },
  "maxOutputChars": 8000,
  "connectTimeoutSec": 10,
  "controlPersistSec": 60,
  "remoteStateDir": "~/.cache/agy-remote",
  "audit": true
}
```

| 字段 | 说明 |
| :--- | :--- |
| `hosts` | 显式声明的主机，与 `~/.ssh/config` 里的具体 `Host`（不含 `*` `?` `!`，不跟随 `Include`）取并集；`allowHosts` 存在时再取交集。白名单外一律 `HOST_NOT_ALLOWED`。 |
| `projects` | 键是绝对工作区路径或字面量 `"default"`；未映射时 `PROJECT_UNMAPPED`。 |
| `readOnly` | 拒绝文件层写操作（`remote_write` / `remote_edit` / `remote_fs` 的 `mkdir`·`mv`·`rm`）。 |
| `denyExec` | 与 `readOnly` 同为 true 时，命令类工具（`remote_exec` / `remote_shell_exec` / `remote_job_start`）与 `remote_edit.verify` 也拒绝。**默认 false**：命令类工具本来就能改远端，插件不假装能约束。 |
| `guard.mode` | `deny`（默认）/ `ask`（GUI 可弹窗；**headless `-p` 下会终止本轮**）/ `off`（不拦，仍注入提示）。 |
| `guard.allowAgyFast` | 远端模式下保留 agy-fast 工具（默认 false）。 |
| `guard.allowReadPrefixes` | 额外允许本地 `read_file` 的绝对路径前缀。 |
| `maxOutputChars` | 单次工具结果上限，默认 8000，硬上限 9000（宿主在 10,240 字符处截断并溢盘）。 |
| `remoteStateDir` | 远端状态目录（作业、日志），支持 `~`。 |
| `audit` | 是否写 `<stateDir>/audit.jsonl`（默认 true）。 |

环境变量：

| 变量 | 作用 |
| :--- | :--- |
| `AGY_REMOTE_WORKSPACE` | 直接指定工作区（优先级最高） |
| `PLUGIN_ROOT` | 宿主注入；未设 `AGY_REMOTE_WORKSPACE` 时从它向上找含 `.agents/` 或 `.git/` 的目录 |
| `AGY_REMOTE_STATE_DIR` | 覆盖状态目录（默认 `<workspace>/.agents/agy-remote`） |
| `AGY_REMOTE_GUARD_DEBUG` | 设为 `1` 时护栏 hook 在 stderr 打一行调试信息（默认完全静默） |

## 安全须知

- **主机白名单**：只允许 `~/.ssh/config` 中的具体 `Host` 与配置里显式声明的主机，拒绝裸 IP / 任意字符串。
- **远端根沙箱**：所有远端路径先词法校验，再在远端用 `pwd -P` / `realpath` 复核（根自身是符号链接允许，根内符号链接逃逸拒绝），越根一律 `PATH_OUTSIDE_ROOT`。
- **持久 shell 不做根沙箱**：`remote_shell_exec` 执行模型给的任意命令，初始化只把起点放进项目根，之后 `cd` 到哪里由命令决定。需要沙箱语义时用 `remote_exec`（cwd 越根一律拒绝）或文件层工具。
- **只读模式**：见上表；`readOnly` **不是**对抗 agent 的安全边界（agent 仍可能通过其它通道改远端），需要严格只读审计时同时开 `denyExec`。
- **认证**：固定 `-o BatchMode=yes`；不读、不记、不打印私钥，无交互式输入；`StrictHostKeyChecking=yes`，不自动写 `known_hosts`。
- **注入**：模型提供的命令 / cwd / 路径 / 内容 / pattern 一律 base64 内嵌到固定脚本骨架，远端 `base64 -d` 解码；ssh 调用只用 argv 数组，绝不 `shell: true`，绝不 `eval` 解码结果。
- **审计**：命令类与变更类操作每次调用追加一条 `<stateDir>/audit.jsonl`（成功与失败都记）；命令先脱敏（`--password` / `--token` / `--secret` / `-p` 等值与 `ENV=value` 替换为 `***`）并限长 500 字符。
- **审计脱敏不是万能的**：它只覆盖常见 flag 与 `ENV=value` 形式，命令本身仍会落盘，不要把密钥直接写进命令行。

## 错误码

`CONFIG_MISSING` / `CONFIG_INVALID` / `PROJECT_UNMAPPED` / `HOST_NOT_ALLOWED` / `PATH_OUTSIDE_ROOT` / `READ_ONLY` / `SSH_AUTH_FAILED` / `SSH_CONNECT_FAILED` / `REMOTE_MISSING_TOOL` / `TIMEOUT` / `JOB_NOT_FOUND` / `SESSION_NOT_FOUND` / `INVALID_ARGUMENT` / `INTERNAL`。每个错误都带一句 `Hint:`。

## 已知限制

- **GUI（Desktop / IDE）未实测**：插件发现、MCP、hooks、rules、溢盘与后台任务行为只在 CLI（`agy` 1.6.4）验证过。
- **swarm worker** 是否挂载插件 MCP / rules 未验证（自定义 subagent 已验证会继承 MCP 与 hooks）。
- **非 GNU 远端**（macOS / BSD / BusyBox）未实测；远端缺 `realpath` 的回退分支未在真实环境触发过。
- **宿主超时 ≠ 远端终止**：MCP 调用超时后远端进程可能仍在跑，长任务必须用作业模型（启动 / 轮询 / 取回）。
- **输出上限**：单次结果 8000 字符（硬顶 9000）；更长的输出用 `remote_job_output` 的 `offset` / `tailBytes` 分页，或让命令自己 `head` / `tail`。
- **服务端缓冲上限**：单次 `remote_exec` 的 stdout / stderr 各最多保留 8 MiB（头 4 MiB + 尾 4 MiB），超出部分丢弃并在文本里写明省略字节数（`truncated` / `omittedBytes`）；持久 shell 同理（`truncated` / `omittedChars`）。文件层一旦收到被截断的输出会直接报错，**不会**返回半截文件或半份列表。
- **文件层边界**：单文件读 / 写上限 5 MiB；单次 `remote_edit` 暂存总量上限 16 MiB；单次 `remote_read` 返回内容总量上限 16 MiB；`remote_write` **不自动创建父目录**（先 `remote_fs` 的 `mkdir`）。
- **`contextLines`**：目前只扩大远端检索窗口，命中里**不含**上下文行。
- **无 rsync / 无符号大纲 / 无原生 diff 与检查点**：`remote_edit` 返回 diff 文本，GUI 不会显示原生 diff 视图。
- 护栏 hook 只注册 `SessionStart` 与 `PreToolUse`；`PostToolUse` / `Stop` 未使用。

## 开发

```bash
npm install
npm run typecheck          # core + surface
npm run test:unit          # core 单测（含 guard）
npm run test:protocol      # surface 协议测试（fake Runtime）
npm run test:integration   # 隔离 sshd 集成测试（无 sshd 时跳过）
npm run build              # dist/mcp-server.mjs + dist/hooks/guard.mjs
npm run validate           # agy plugin validate --strict .
npm run verify             # 以上全部 + 产物体积 / 语法检查，末行 ALL GREEN
```

目录：`src/contract.ts`（冻结契约）、`src/{config,transport,session,sessions,jobs,audit,util,fs,guard}/` + `src/runtime.ts`（core）、`src/{mcp,tools}/` + `src/index.ts`（surface）、`scripts/`、`test/`、`docs/`。

开发者文档：

- [docs/architecture.md](docs/architecture.md)：分层、core 公开 API、硬性不变量、构建与测试、夹具约束。
- [docs/protocols.md](docs/protocols.md)：exec 骨架、持久 shell marker、作业模型、连接层、文件层远端约定与限额。
- [docs/guard.md](docs/guard.md)：hook 输入输出契约、状态解析、决策矩阵、注入文案。
- [docs/decisions.md](docs/decisions.md)：设计决策与被否掉的做法。

许可证：MIT（见 [LICENSE](LICENSE)）。

## AI 声明

本项目使用 MiniMax M4 与 DeepSeek V4.1 Flash 1214 协作开发，感谢这些模型及其开发者的贡献。
