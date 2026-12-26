# agy-remote 开发计划

> 目标：为 Antigravity（CLI `agy` 与 Desktop/IDE GUI）开发一个插件，让**一个会话整体在远端 SSH 主机上运行**——命令执行、长期会话、文件读写/搜索全部落在远端。
> 状态：调研完成，方案待确认（2026-12-26）。所有"已验证"结论均附证据来源（附录 A）。

---

## 0. 结论摘要

- **可行**，实现路径明确：插件 = `plugin.json` + `mcp_config.json`（本地 stdio MCP server，Node 零依赖）+ `hooks.json` + `rules/AGENTS.md` + `skills/`，用 `agy plugin validate --strict` 作为硬门禁。
- **整会话远端化**可由 `PreToolUse` hook 实现：它能对工具调用返回 `deny` 并给出 `reason`，还能用 `overwrite` 浅改写工具参数。但插件 hook **出错时 fail open**，所以它是"强约束式护栏"，不是安全边界——真正的边界必须由 MCP server 自身的白名单/沙箱与 Antigravity 的权限审批承担。
- **必须正视的定位问题**：Antigravity 官方已有 *Connect over SSH*（App 在远端装 hub server，agent/工具/MCP/权限全在远端跑）。本插件不替代它，而是覆盖它跑不了的场景（§2.3）。
- **技术选型**：spawn 系统 `ssh`（零依赖，天然复用 `~/.ssh/config`/ProxyJump/ssh-agent）+ 自带 ControlMaster 复用；单次命令走 exec；长期状态走**持久 shell**（nonce 分隔符取输出与退出码）；长任务走**远端 tmux 命名会话**（无 tmux 时退化为 `nohup` 后台作业）；文件走 stdin/stdout 二进制安全通道，搜索用远端 `rg`。
- **与 agy-fast 共存**：独立插件、独立 server 命名空间（`mcp_agy-remote_remote_*` vs `mcp_agy-fast_fast_*`），无工具名冲突；真实风险是**规则预算**（always_on 共享 20k token）与**路由误导**（agy-fast 规则把任务导向本地工具），用"远端模式优先级声明 + PreToolUse 拒绝 agy-fast 工具"解决。源码分析确认 agy-fast **没有 fs/exec 抽象层**（5 个工具直接绑定 `node:fs` 与本地子进程），远端化属侵入式改造——你选的"独立共存"是正确的。
- **M0 探针已完成**（2026-12-26）：10 项未知中 8 项有定论，两项生死线全部通过（MCP 进程不受 sandbox 约束；`PreToolUse` 可拒绝内置与 agy-fast 工具）。完整证据见 [M0-RESULTS.md](M0-RESULTS.md)。

---

## 1. 需求基线（已确认）

| 维度 | 决定 |
| :--- | :--- |
| 远端形态 | **只做 SSH 主机**，架构预留 transport 抽象（后续可加 Docker/K8s） |
| 会话语义 | **整会话切到远端**：文件、命令、搜索全部走远端 |
| 长期会话 | **两层都要**：默认持久 shell（保 cwd/env）；长任务落到远端 tmux 命名会话 |
| 与 agy-fast | **独立插件，共存**（各自 MCP server，规则互相声明优先级） |
| 客户端 | CLI 与 GUI 都要支持 |

---

## 2. 关键调研结论

### 2.1 插件规范硬约束（已验证）

- **目录骨架**（`agy plugin validate` 实测 + 官方 `/docs/build-plugins`）：

  ```text
  <plugin-root>/
  ├── plugin.json          # 必需；.antigravity-plugin/plugin.json 亦可
  ├── mcp_config.json      # MCP server（可多个）
  ├── hooks.json           # 生命周期钩子
  ├── rules/AGENTS.md      # always-on 规则（无需 frontmatter）
  ├── rules/<name>.md      # 需 frontmatter：trigger: always_on|model_decision|glob|manual
  ├── skills/<name>/SKILL.md   # slash command 来源（commands/ 会被忽略并告警）
  ├── agents/<name>.md     # custom agent / subagent
  ├── assets/ scripts/ themes/ README.md
  └── dist/*.mjs           # 零依赖 ESM 产物
  ```

- **`plugin.json`**：`additionalProperties: false`。允许键仅 `$schema, name, displayName, description, version, disabled, logo, suggestedPrompts(≤3), skills, author, homepage, repository, license, keywords, extensions`。**没有** `commands` / `permissions` 字段（实测写入会被 strict 判 warning）。`name` 需 kebab-case。
- **`mcp_config.json`**：stdio 用 `command` + `args/env/cwd`；或 `serverUrl`/`url`（Streamable HTTP）。可用 `disabled, enabledTools, disabledTools, tools.<tool>.{eager, background:"off"|"always"}, timeoutSeconds, variables`。`${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 在 `args/cwd/env` 展开并自动导出为同名环境变量。
- **命名空间**：server 命名空间 `<plugin>_<server>`；eager 工具直连名 `mcp_<plugin>_<server>_<tool>`；lazy 工具走 `call_mcp_tool(ServerName="<plugin>_<server>")`。
- **超时**：默认**每次工具调用 180s、连接 300s**；`timeoutSeconds` 正值覆盖两者，负值关闭。→ 长任务必须设计成"启动 / 轮询 / 取回"的短调用。
- **输出（实测）**：宿主在 **10,240 字符**处截断（头尾各约 4,947 字符 + 约 350 字符提示），全文溢写到 `~/.gemini/antigravity-cli/brain/<conv>/.system_generated/steps/<n>/output.txt`。→ 插件 payload 上限取 **8,000 字符**。
- **仓库级插件**（`.agents/plugins/<name>`）：新会话即生效、无需重启；`agy plugin list` 只列全局插件；hook 拿得到 `PLUGIN_ROOT`，但 **`PLUGIN_DATA` 为空** → 状态目录需回退链。
- **headless（`-p`）权限**：Ask 类权限无法弹窗 → 自动拒绝并终止本轮（`no output produced`）。探针与 CI 用会话级 `--settings '{"permissions":{"allow":["mcp(<plugin>_<server>/*)"]}}'`（不落盘）；权限规则里 server 名是 `<plugin>_<server>`。
- **`background:"always"`**：调用立即转后台任务（返回 task id + 本地日志路径），但**仍受 `timeoutSeconds` 约束**（40 s 任务在 25 s 超时）→ 长任务只能用"启动 / 轮询 / 取回"。
- **`toolSummary`**：eager 工具调用会被宿主注入必填 `toolSummary`（二进制字符串 + agy-fast README 佐证，官方文档未记载）→ 按必填设计。
- **规则预算**：单文件 24,000 B 截断；所有 always_on 规则**共享 20,000 token 预算**，超限降级为指针。→ 本插件规则必须精简。
- **权限**：`action(target)` 形式，**Deny > Ask > Allow**；MCP 工具默认 **Ask**；规则形如 `mcp(<server>/<tool>)`、`mcp(<server>/*)`、`mcp(*)`。→ 工具按粒度拆分，便于用户单独 Allow 只读工具。
- **校验门禁**：`error` = 加载器会跳过（必然失败）；`warning` = 能加载但字段/文件被忽略（仅 `--strict` 失败）；`note` = 永不失败（如缺 logo）。

### 2.2 Hook 契约（本插件的核心能力，已验证）

来源：`agy` 二进制内嵌文档 + `agy plugin validate` 实测。

| 事件 | 结构 | matcher | 用途 |
| :--- | :--- | :--- | :--- |
| `SessionStart` | 扁平 handler 数组 | 无 | 注入远端模式状态/主机信息 |
| `PreToolUse` | `{matcher, hooks:[...]}` | 工具名正则（`*`/`""` = 全部） | **拒绝本地工具**、改写参数 |
| `PostToolUse` | 同上 | 同上 | 审计、`overwriteResult` 脱敏 |
| `PreInvocation` | 扁平 | 无 | 幂等提醒注入（**每次模型调用都触发**，须用 `invocationNum == 0` + 状态文件去重） |
| `PostInvocation` | 扁平 | 无 | `force_continue` / `terminate` |
| `Stop` | 扁平 | 无 | 远端作业未完成时 `decision:"continue"`（须看 `continuationActive` 防死循环） |

- **输入**（stdin，camelCase）：`conversationId, workspacePaths, transcriptPath, artifactDirectoryPath, modelName, lastUserInput, hookEventName, cwd` + 事件字段（`PreToolUse` 有 `toolCall.{id,name,args}`、`stepIdx`）。
- **输出**（stdout，严格 protojson，未知键会使整体失效并 fail open）：
  - `PreToolUse`：`{"decision":"allow|deny|ask|force_ask","reason":"...","permissionOverrides":[...],"overwrite":{...}}`。`overwrite` 是**顶层浅合并**改写工具参数，宿主会在结果前加"hook 改写了参数"的提示。
  - `PostToolUse`：`{}` 或 `{"overwriteResult":"..."}`。
  - `SessionStart` / `PreInvocation`：`{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}], "terminationBehavior":""}`。
  - `Stop`：`{"decision":"continue","reason":"..."}`。
- **执行环境**：`sh -c`（Windows `cmd /c`），cwd = 插件目录，默认超时 30s，**同步阻塞 agent 循环**；插件 hook 可用环境变量 `PLUGIN_ROOT` / `PLUGIN_DATA`（**不在 `command` 里做变量替换**，用相对路径或 `$PLUGIN_DATA`）。
- **失败语义**：用户/工作区/插件 hook 出错一律 **fail open**；只有企业强制 hook、sandbox 拒绝、MCP/SDK policy hook 是 fail-closed。
- **decision 取值（实测）**：`deny` / `ask` / `auto_approve` / `deny_unless_prior_grant` 均合法；`force_ask` 在 headless 下必然终止本轮。`overwrite` 生效，agent 收到 `A pre-tool hook changed the arguments of this tool call before it ran. Changed: <keys>.`。
- **hook 对子 agent 会话同样触发**（独立 `conversationId` + `rootConversationId` 指向主会话）→ 拒绝矩阵对子 agent 生效。
- **fail open 已实证**：hook 语法错误时 `write_file` 照常执行 → 护栏不能当安全边界。
- **被拒工具仍留在工具清单里** → 规则层必须同时引导，拒绝理由要写明替代工具名。

### 2.3 官方远端方案与本插件定位（已验证）

官方 *Connect over SSH*（`https://antigravity.google/docs/ssh`）：App 通过 OpenSSH 在远端自动部署 `~/.antigravity-hub-server/`，agent、终端、MCP、权限、customizations 全部在远端运行；要求 **64 位 Linux + glibc 2.26+**、`AllowTcpForwarding yes`、可写可执行 `$HOME`、出站 HTTPS；**不支持 macOS / Windows / musl(Alpine)**；并强制 `ControlMaster=no`、`ControlPath=none`、`ServerAliveInterval=15`、`ServerAliveCountMax=3`。CLI 侧的官方建议是"把 agy CLI 装到远端"或 `agy --hub`。

**本插件定位（互补，不替代）**：

1. 远端**装不了 / 不想装** Antigravity：无出站 HTTPS、musl/Alpine 镜像、禁 TCP 转发、`$HOME` 只读、离线/内网机器。
2. 希望**模型与 agent 留在本地**（凭据、OAuth、会话历史不出本机），只有执行落到远端。
3. 需要 **CLI 与 GUI 同一套能力**，且远程操作可按工具粒度审批、可审计。
4. 容器/Pod 内执行（后续 transport 扩展）。

### 2.4 远端执行技术选型

| 层 | 选型 | 理由 | 退化路径 |
| :--- | :--- | :--- | :--- |
| 连接 | spawn 系统 `ssh`（argv 数组，不经 shell）+ `-o ControlMaster=auto -o ControlPersist=60s -o ControlPath=<PLUGIN_DATA>/cm/%C` | 零依赖；复用 `~/.ssh/config`、ProxyJump、ssh-agent、known_hosts；ControlMaster 省掉重复握手（官方 App 强制关闭复用，插件自带即可） | 复用失败 → 每次新建连接 |
| 单次命令 | `ssh -T host` + 远端 `sh -s` 脚本（参数全部 base64 内嵌，**模型文本永不拼接进远端 shell**） | 退出码天然可靠；无注入面 | — |
| 持久会话 | 常驻 `ssh -T host sh` + 每条命令包裹 **nonce 结束符**取输出与退出码（社区先例 `denysvitali/ssh-mcp` 的成熟模式） | 保 cwd/env；单连接 | 超时/污染 → 放弃该 shell 并重建（明确告知状态丢失） |
| 长任务 | **远端 tmux 命名会话**：`new-session -d` 跑 `cmd > log 2>&1; echo $? > status`，配 `tmux wait-for` 事件；输出读**日志文件**而非 `capture-pane` 屏幕快照 | 跨插件重启存活、可重连；不受 pane 宽度/换行影响；退出码可靠 | 远端无 tmux → `nohup` 后台作业（同接口：log + status 文件） |
| 文件读 | `ssh host 'cat -- <path>'` 二进制安全管道，Node 侧切范围/截断 | 无需远端装任何东西；避免 shell 转义 | — |
| 文件写 | stdin 管道写同目录临时文件 → `mv` 原子替换；可选 `cp -p` 备份 | 原子、可回滚 | 大文件（> 数 MB）改用 `scp` |
| 搜索 | 远端 `rg --json` 批量查询 | 高效、结构化 | 无 rg → `grep -rn` |
| 批量同步 | `rsync -e ssh`（二期） | 增量 | 无 rsync → scp |

**先例可借鉴**：nonce 分隔符 + 退出码（`denysvitali/ssh-mcp`）；tmux 持久会话 + 后台 job + head/tail 截断（`iagogfe/ssh-mcp`）；SFTP 路径白名单 + 未配置时启动告警（`Jurangren/ssh-mcp-server`）；连接池 + 审计日志。
**要避开的坑**：靠 prompt 正则或"空闲 2 秒"判定命令结束（脆弱）；把 `capture-pane` 当唯一输出来源（受宽度/换行影响）；把会话绑在本地进程（插件重启即丢）。

### 2.5 与 agy-fast 共存（源码级结论，v0.4.0 / HEAD 572a694）

**agy-fast 架构**（约 4.5 万行 TS，零运行时依赖）：

- 入口 `src/mcp-server.ts`（`--cli` 分流到 `src/cli-runner.ts`）；协议层 `src/protocol/mcp.ts` 是自研 JSON-RPC stdio（NDJSON + Content-Length、`roots/list` 惰性请求、`tools/list` 注入 `_meta`）；工具在 `src/tools/{batch-search,apply-edits,read-slices,run-checks}.ts` + `outliners/`，注册于 `src/mcp-server-core.ts`。
- server key `fast` → `mcp_agy-fast_fast_*`；eager 由 `tools:{name:{eager:true}}` 声明（CLI ≥ 1.5.8）。
- **无 fs/exec 抽象层**：工具直接用 `node:fs`（`fs-utils.readTextFile/stat/walkFiles`）与本地子进程（`exec-utils.runShellCommandAsync/execBinaryAsync`、`resolveRipgrepBinary`）。→ 远端化必须侵入式改造，**fork 成本高**；上游 0.3.5→0.4.0 仅隔 9 天，CI 强制 dist 与 src 同步。
- 工程约束（值得本插件照抄）：零运行时依赖、`dist/mcp-server.mjs ≤ 1 MiB`、每条 `tools/list` schema ≤ 1280 B、CI 校验 dist/src 同步。

**可复用的设计**（借鉴思路，不复制代码）：

| 机制 | agy-fast 位置 |
| :--- | :--- |
| 输出截断（8800 B 硬顶、head-tail、water-fill 预算） | `utils/output-filter.ts` |
| 溢盘（2 MB / 20 文件 / 24 h，footer 提示） | `utils/spill.ts` |
| 并发池（默认 4、上限 8）+ 共享 150 s 预算 | `tools/run-checks.ts`、`utils/exec-utils.ts` |
| 原子写（tmp + rename、回滚、保留 mode） | `tools/apply-edits.ts` |
| 写侧沙箱（双重 `isPathWithinDir` + canonicalize，拒 `.git`） | `tools/apply-edits.ts` |
| cwd 解析（roots 优先；拒绝 `/`、`$HOME`、插件目录） | `utils/mcp-cwd.ts` |
| 只读档位（`--tools` / `AGY_FAST_TOOLS` / `--profile readonly`） | `mcp-server-core.ts` |
| SessionStart 快照（≤ 1500 B、fail-open `{}`、`injectSteps[].systemMessage`） | `src/session-start.ts` |

**agy-fast 的坑（对远端模式尤其重要）**：

- **读侧无 cwd 沙箱**：`batch_search` 明确可搜 cwd 之外路径 → 远端模式下绝不能让 agy-fast 代为访问远端路径。
- 自动更新器默认 `notify`、每 4 h 后台 spawn `updater.mjs`，会改写自身 `mcp_config.json` / `hooks.json`；安装器默认写 `~/.gemini/cache/agy-fast/config.json` → 本插件**不共享**其缓存目录。
- 本机安装的是 **0.3.5**（无 `alwaysLoad` / swarm-cli 标记），兼容底线按 0.3.5。

**共存规则（落到实现）**：

1. 命名：server key 用 `remote`，工具名统一 `remote_*` 前缀。
2. 规则：本插件 `rules/AGENTS.md` **置顶声明**"远端模式优先：忽略 agy-fast 的本地路由；远端 cwd 用远端路径"；必要时建议用户用 `AGY_FAST_TOOLS=batch_search,quick_outline,read_slices` 把 agy-fast 收窄为只读。
3. Hook 叠加（**已实测**）：两个插件的 hooks.json 都被加载（`loaded 2 named hooks from 2 hooks.json file(s)`），SessionStart 注入并存（agy-fast 的 `[agy-fast startup snapshot]` + 本插件消息）；本插件 hook 保持 fail-open、输出 ≤ 1.5 KB、不重复 git 扫描。
4. cwd：远端工具自带 host/root 参数，**不复用**本地 cwd 推断。
5. 配置隔离：状态目录用回退链（`PLUGIN_DATA` → 工作区 `.agents/agy-remote/` → `~/.gemini/agy-remote/`），不碰 `~/.gemini/cache/agy-fast`。
6. 不 fork、不依赖 agy-fast 的 `--cli`（它需要远端装 Node + 插件副本）。
7. **子 agent 会继承插件 MCP（实测）**：自定义 subagent 拿到全部 10 个 MCP 工具并成功调用；agy-fast 规则里"子 agent 无 MCP"的说法在本版本不成立。swarm worker 仍未验证。

---

## 3. 架构设计

### 3.1 组件与目录

```text
agy-remote/
├── plugin.json            # $schema + name/displayName/description/version/logo/suggestedPrompts/author/license/keywords
├── mcp_config.json        # server "remote"：node ${PLUGIN_ROOT}/dist/mcp-server.mjs
├── hooks.json             # remote-guard：SessionStart / PreToolUse / PreInvocation / PostToolUse / Stop
├── rules/AGENTS.md        # 精简路由规则（远端模式优先级、与 agy-fast 的边界）
├── skills/
│   ├── remote-connect/SKILL.md   # /remote-connect：选主机、设远端根、开关远端模式
│   ├── remote-doctor/SKILL.md    # /remote-doctor：连通性、能力探测、配置校验
│   └── remote-job/SKILL.md       # /remote-job：长任务启动/轮询/取回
├── src/                   # TypeScript（strict + noUncheckedIndexedAccess）
│   ├── transport/         # Transport 接口 + SshTransport（预留 Docker/K8s）
│   ├── session/           # 持久 shell、tmux/nohup 作业
│   ├── fs/                # 读/写/编辑/搜索/路径沙箱
│   ├── mcp/               # 工具注册、schema、输出截断
│   ├── guard/             # hook 逻辑（deny 矩阵、幂等提醒）
│   └── config/ audit/ util/
├── dist/                  # esbuild 打包的零依赖 ESM（mcp-server.mjs / hooks/*.mjs / cli.mjs），单文件 ≤ 1 MiB
├── test/                  # 单测 + 协议测试 + 集成测试（localhost sshd）
├── scripts/               # install / doctor / build / test
└── README.md
```

**本地状态**（`${PLUGIN_DATA}`）：`config.json`、`audit.jsonl`、ControlMaster socket 目录（0700）、会话注册表、hook 幂等状态。
**远端状态**：`~/.cache/agy-remote/jobs/<id>/{log,status,meta}`（可配置）。

**工程约束（对齐 agy-fast）**：零运行时依赖；`dist/*.mjs ≤ 1 MiB`；每条工具 schema ≤ 1280 B；CI 校验 dist 与 src 同步；`agy plugin validate --strict .` 必须零告警。

### 3.2 工具面（MCP）

每个工具都**短运行**（< 180 s）、输出有上限。

| 工具 | 作用 | 关键参数 |
| :--- | :--- | :--- |
| `remote_status` | 当前主机/模式/远端根/能力探测（tmux、rg、rsync、shell）/连接健康 | — |
| `remote_connect` | 切换主机、设远端根、开关远端模式、只读开关 | `host, root, mode, readOnly` |
| `remote_exec` | **单次**命令（全新 exec channel，无状态），分离 stdout/stderr + 退出码 | `command, cwd?, timeoutSec?, maxChars?` |
| `remote_shell_exec` | 在**持久 shell** 中执行（保 cwd/env） | `command, timeoutSec?, maxChars?` |
| `remote_shell_state` | 查当前 cwd / env / shell 存活状态 | — |
| `remote_job_start` | 长任务：tmux 命名会话或 nohup 后台作业，**立即返回 job id** | `command, name?, cwd?, runner?` |
| `remote_job_status` | 作业状态/退出码/耗时 | `jobId` |
| `remote_job_output` | 作业输出（head/tail/分页 offset） | `jobId, offset?, tail?, maxChars?` |
| `remote_job_cancel` / `remote_job_list` | 取消 / 列表 | — |
| `remote_session_list` / `remote_session_kill` | tmux 命名会话管理（重连已有会话） | `name` |
| `remote_read` | 批量读文件（范围、二进制策略） | `paths[], ranges?, maxChars?` |
| `remote_write` | 创建/覆盖（原子写入 + 可选备份） | `path, content, overwrite?, backup?` |
| `remote_edit` | 多 hunk 原子编辑（dryRun 返回 unified diff，可选 verify） | `edits[], dryRun?, verify?` |
| `remote_search` | 批量远端搜索（text/regex/glob/files_with_matches/count） | `queries[], maxChars?` |
| `remote_fs` | stat / list / mkdir / mv / rm（沙箱内） | `ops[]` |
| `remote_sync`（二期） | rsync 推/拉 | `direction, paths[]` |

工具按读/写/执行分粒度，便于用户单独 Allow 只读工具（如 `mcp(agy-remote_remote/remote_read)`）。核心工具 eager；作业类工具可设 `background`。

### 3.3 会话模型

1. **持久 shell（默认）**：常驻 `ssh -T <host> sh`（或 bash）。每条命令包裹为
   `{ <cmd> ; } 2>&1; printf '\n__AGY_REMOTE_END_<nonce>__ %s\n' "$?"`
   Node 侧按**精确匹配**的结束符行切分，取输出与退出码；随机 nonce 防伪造；输出中出现结束符视为异常。
   - 每会话**串行队列**（互斥），禁止并发写同一 shell。
   - 超时：**不杀远端进程**；标记 shell 为 tainted → 重建（cwd/env 丢失，需在返回中明确说明），并提示长任务改用 `remote_job_start`。
   - 插件/会话重启：shell 状态丢失，按配置的远端根重建；tmux 作业不受影响。
2. **tmux / nohup 作业（长任务）**：`tmux new-session -d -s agy-remote-<slug>-<name> "sh -c '<cmd> > log 2>&1; echo $? > status'"`，配 `tmux wait-for -S <channel>` 做完成事件；输出读日志文件（可分页），退出码读 status 文件。无 tmux → `nohup` 同接口。`has-session` 探测实现重连。
3. **连接健康**：`ServerAliveInterval=15` / `CountMax=3` / `ConnectTimeout=10`；每次调用前轻量探活，失败自动重连一次并在返回中说明。

**实测数据**：ControlMaster 冷连接 164 ms → 热连接 **14 ms**；持久 shell 的 cwd / env / 退出码 / stderr 合并 / 伪造结束符 / Unicode 全部通过，超时后放弃并重建（状态丢失）；tmux 与 nohup 作业的日志与退出码均正确（exit 3）。包裹命令时不要额外插入前导换行（否则输出首字符是空行）。

### 3.4 文件层

- **路径安全**：远端路径先规范化（远端 `realpath`）并校验前缀在配置的远端根内；拒绝 `..` 逃逸；符号链接策略可配（默认拒绝越根链接）。
- **读**：二进制安全管道 → Node 侧切范围、限字节；二进制默认拒绝（可显式 `base64`）。
- **写**：临时文件 + `mv` 原子替换；保留权限位与行尾（CRLF）；可选 `.bak` 备份。
- **编辑**：读整文件（大小上限，如 5 MB）→ Node 侧应用 hunk（唯一块可省略行号，重复块需行号）→ 原子写回 → 返回 unified diff；`dryRun` 不落盘。
- **搜索**：远端 `rg --json` 批量；无 rg 退化 `grep -rn`；默认跳过 lockfile / minified / map 文件。

### 3.5 整会话远端化的执行机制

四层叠加（由弱到强）：

1. **SessionStart 注入**：远端主机、根目录、模式、可用工具、禁止的本地工具清单。
2. **rules/AGENTS.md**：远端模式工具路由表 + 与 agy-fast 的优先级声明。
3. **PreInvocation 幂等提醒**：仅 `invocationNum == 0` 注入，状态记录在 `artifactDirectoryPath/scratch/.hook_state.json`（按 `conversationId` 去重）。
4. **PreToolUse 拒绝矩阵**（最硬一层）：远端模式 ON 时返回 `{"decision":"deny","reason":"远端模式：请使用 mcp_agy-remote_remote_* 工具"}`：
   - 内置工具（实测清单）：`run_command`、`read_file`、`write_file`、`edit_file`。其余 13 个内置工具（`manage_task, update_steps, ask_question, search_web, define_subagent, invoke_subagent, manage_subagents, send_message, schedule, run_workflow, swarm, list_resources, read_resource`）不涉及本地文件/命令，不拦截。
   - agy-fast 工具：`mcp_agy-fast_.*` 与 `call_mcp_tool`。
   - **例外**：宿主溢盘文件（截断输出落在本地）允许 `read_file`，否则与"拒绝本地读"冲突。

**已知边界（必须写进文档）**：

- 插件 hook **fail open**：hook 崩溃/超时 → 本地工具被放行。它是护栏，不是安全边界。
- **子 agent 会继承插件 MCP 与 hooks（已实测）**，拒绝矩阵同样生效；swarm worker 未验证 → 仍保留主 agent 简报规则，`node dist/mcp-server.mjs --cli ...` 作为 swarm 兜底。
- **GUI 原生 diff / 检查点基于本地文件**：远端编辑不会出现在原生 diff 视图。缓解：`remote_edit` 返回 unified diff 文本；（可选，三期）**镜像模式**用 rsync 在本地维护影子副本以恢复原生 diff 可见性。

### 3.6 安全设计

1. **主机白名单**：只接受 `~/.ssh/config` 中的具体 `Host`（不含 `*` `?` `!`），与官方 App 行为一致；拒绝裸 IP / 任意 host 字符串；可用插件配置进一步收窄。
2. **远端根沙箱**：路径规范化 + 前缀校验；未配置根时启动告警。
3. **只读模式**：插件自身强制（工具注解只是 hint，不可依赖）。
4. **命令注入**：全链路 argv / base64 内嵌，**禁止把模型文本拼进远端 `sh -c`**；fuzz 覆盖引号、换行、`$()`、反引号、`;`、`&&`、Unicode。
5. **凭据**：`BatchMode=yes` + ssh-agent；不读取/不记录私钥；**不使用 MCP elicitation 索取密码或密钥**；认证失败返回可操作提示。
6. **审计**：本地追加式 JSONL（host、工具、命令（脱敏）、退出码、耗时、截断标记）。
7. **审批**：依赖 Antigravity 权限引擎（MCP 工具默认 Ask，Deny > Ask > Allow）；提供推荐权限规则片段。
8. **已验证**：MCP server 进程**不受 terminal sandbox 约束**（可读 `~/.ssh`、写 `/tmp`、连外网 443，并成功 ssh 到测试主机）→ 主机白名单、远端根沙箱、只读模式必须由插件自身强制。
9. **状态目录**：`PLUGIN_DATA` 在仓库级插件下为空 → 回退链 `PLUGIN_DATA` → 工作区 `.agents/agy-remote/` → `~/.gemini/agy-remote/`。
10. **宿主超时 ≠ 远端终止**（未验证，M1 首测）：工具超时后远端进程可能仍在跑 → job 模型必须保证可续查、可取消。

### 3.7 输出与超时预算

- 所有工具 payload 默认上限 **8,000 字符**（宿主硬顶 10,240，含约 350 字符提示），head+tail 截断并提示"省略 N 字节，用 offset/limit 或 `remote_job_output` 取回"；**目标是不触发宿主溢盘**。
- 单次工具调用目标 < 180 s（宿主默认）；长任务一律 `job_start` + 轮询。
- `mcp_config.json` 显式设置 `timeoutSeconds`（如 300），不设负值（会同时关闭连接超时，导致慢启动不可控）。

---

## 4. 里程碑

| 里程碑 | 内容 | 产出 | 验收 |
| :--- | :--- | :--- | :--- |
| **M0 探针** ✅ 已完成 | 用最小插件实测 §6 的未知项 | [M0-RESULTS.md](M0-RESULTS.md) + 探针插件 `.agents/plugins/agy-remote-probe` | 8/10 有定论；两项生死线通过；遗留 GUI 与 swarm worker |
| **M1 连接与会话** | 插件骨架、配置、主机白名单、SshTransport、持久 shell、tmux/nohup 作业、审计 | `remote_status/connect/exec/shell_exec/shell_state/job_*/session_*` | `validate --strict` 零告警；localhost sshd 集成测试通过；超时/断连/无 tmux 退化路径有测试 |
| **M2 文件层** | 读/写/编辑/搜索/fs 工具、路径沙箱、原子写入、输出截断 | `remote_read/write/edit/search/fs` | 字节级往返一致（CRLF/UTF-8/权限/符号链接）；路径逃逸与注入用例全部拒绝或安全执行 |
| **M3 整会话远端化** | hooks（SessionStart/PreToolUse/PreInvocation/PostToolUse/Stop）、rules、skills、与 agy-fast 共存验证 | 完整插件 | 远端模式下本地工具被拒（附 reason）；agy-fast 同时启用无冲突；规则预算未超限；子 agent 简报与 `--cli` 兜底可用 |
| **M4 加固与发布** | 失败模式、并发、编码、安全复核、文档、安装脚本、0.1.0 | README（zh/en）、install/doctor、发布清单 | §5 全部验收项通过；CLI 与 GUI 各跑一遍端到端场景 |

**分工**：调研/编码/测试任务交 `minimax/deepseek-flash` 子 agent（每次给明确边界、文件归属与验收标准）；我负责需求澄清、方案裁决、代码复核与验收。

---

## 5. 测试与验收标准

**功能（端到端：CLI `agy -p` + GUI 手工清单）**

1. 远端模式 ON：读远端文件 → 编辑 → 跑构建 → 起长任务 → 取回输出，全链路成功；工作区**无本地文件写入**（前后 fs 快照比对）。
2. 持久 shell：`cd` / `export` / `source` 状态跨调用保持；退出码准确。
3. 长任务：`remote_job_start` 后插件重启，作业仍在跑且可取回输出与退出码。
4. 本地工具被拒：`run_command` / 本地读写 / agy-fast 工具在远端模式下返回 deny + reason。

**保真**：文本（CRLF、UTF-8、BOM）、二进制（base64 通道）、权限位、符号链接往返一致；大文件分页可取回完整内容。

**韧性**：命令中途断网 / 杀 ssh / 远端无 tmux 或 rg / 输出超限 / 并发调用同一 shell——每种都有结构化错误与退化路径，且不产生"静默成功"。

**安全**：注入 payload 20+ 全部安全；路径逃逸全部拒绝；只读模式下写与破坏性命令被插件自身拦截；白名单外 host 被拒；审计日志完整且脱敏。

**兼容**：agy-fast 同时启用；两套工具都能被调用；`agy plugin validate --strict` 零告警；规则 token 预算未超限。

**性能**：LAN 下热连接单次 exec 额外开销目标 < 1.5 s；输出从不超过上限（不触发宿主溢盘）。

---

## 6. 风险与未验证项

**M0 已解决**（证据见 [M0-RESULTS.md](M0-RESULTS.md)）：

- MCP server 进程**不受 terminal sandbox 约束** ✅
- `PreToolUse` **可拒绝内置工具与 agy-fast 工具**，agent 收到 reason 原文 ✅
- `decision` 取值（`deny` / `ask` / `auto_approve` / `deny_unless_prior_grant`）与 `overwrite` 参数改写 ✅
- **子 agent 继承插件 MCP 与 hooks**（独立 `conversationId` + `rootConversationId`）✅
- 输出硬顶 **10,240 字符** + 溢盘路径；`background:"always"` 仍受 `timeoutSeconds` 约束 ✅
- 仓库级插件**新会话即生效**；`PLUGIN_DATA` 为空 ✅
- tmux / nohup 作业的日志与退出码可靠 ✅
- ControlMaster 164 ms → 14 ms ✅
- 双插件 SessionStart 注入并存 ✅

**仍未验证**：

| # | 未知项 | 影响 | 计划 |
| :--- | :--- | :--- | :--- |
| 1 | GUI（Desktop / IDE）是否与 CLI 一致（插件发现、MCP、hooks、rules、溢盘、后台任务） | "CLI 和 GUI 都要支持"的兑现 | 需要你在 App 里按 M0-RESULTS 的 5 条清单确认 |
| 2 | swarm worker 是否挂载插件 MCP / rules | 需要简报规则 + `--cli` 兜底 | M3 实测 |
| 3 | 宿主工具超时后远端进程是否继续 | 可能产生孤儿进程 | M1 首测；job 模型保证可续查、可取消 |
| 4 | ControlMaster 在并发与强杀 ssh 下的残留 socket | 稳定性 | M1 压测 |
| 5 | 远端无 tmux / rg / rsync 时退化路径在真实环境的表现 | 兼容性 | M1 集成测试（nohup 退化接口已验证一致） |

**已排除的风险**：官方文档站与二进制内嵌文档一致；`commands/`、`permissions` 字段无效；插件可携带 agents/skills/themes；多 MCP server 合法；agy-fast 无 fs/exec 抽象层（fork 不可取）；hook 崩溃 fail open（护栏非边界）。

---

## 7. 决策状态

**已确认（2026-12-26）**：

1. **联调目标**：临时隔离 sshd `127.0.0.1:2222`（配置在 `.research/m0-sshd/`，不动 `~/.ssh`）。
2. **探针授权**：仓库级 `.agents/plugins/`（只影响本项目）。
3. **GUI 原生 diff 缺失**：接受——`remote_edit` 返回 unified diff 文本，不做本地镜像模式。
4. **认证方式**：仅密钥 / ssh-agent（`BatchMode=yes`），不支持交互式密码 / 2FA。

**待定（M1 开工前确认）**：

5. **远端根目录策略**：每主机固定一个根，还是允许多个根 / 按项目映射。
6. **状态目录落点**：工作区 `.agents/agy-remote/`（随项目走、审计就近）还是 `~/.gemini/agy-remote/`（跨项目共享连接与审计）。

---

，还是允许多个根 / 按项目映射？（可延后决定）

---

## 附录 A：证据来源

- 本机实测：`agy --version`（1.6.4）、`agy --help`、`agy plugin list`、`agy plugin validate --strict --json`（对已装 agy-fast 与自建最小骨架）、`agy` 二进制 `strings` 提取的内嵌 hook 契约文档、`~/.gemini/config/plugins/agy-fast/*`、`ss -ltn`、`ssh -V`、`tmux -V`、`rsync --version`、`rg --version`。
- 官方文档：`https://www.agy.dev/docs/{build-plugins,mcp,hooks,rules,permissions,plugins,customization-discovery,subagents,sandbox,build-mcp-servers}.md`（同 `https://antigravity.google/docs/...`）、`https://antigravity.google/docs/ssh`。
- agy-fast 源码：`INK-Q/agy-fast` v0.4.0（HEAD 572a694，2026-12-18），`npm run typecheck` 通过、`agy plugin validate --strict .` 通过、`npm test` 421/424（3 项环境相关失败）。
- 社区先例：`iagogfe/ssh-mcp`、`denysvitali/ssh-mcp`、`devnullvoid/mcp-ssh-session` / `mcp-ssh-tmux`、`Jurangren/ssh-mcp-server` 等。
- MCP 规范：`https://modelcontextprotocol.io/specification/2025-06-18/...`（progress / elicitation / tools / logging）、`2025-11-25`（tasks，experimental）。
- 调研产物（临时，可删）：`.research/`（agy-fast 克隆与报告、骨架插件、二进制字符串转储 83 MB）。
