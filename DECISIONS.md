# 自主决策记录（2026-12-26 夜间，用户休息期间）

> 用户指示：明早验收前不要因提问而中断。以下是我自行做出的决定，明早可逐条推翻。

| # | 议题 | 决定 | 理由 |
| :--- | :--- | :--- | :--- |
| D1 | 审计脱敏实现重复（surface 本地 `src/tools/redact.ts` vs core `redactCommand`） | M1 集成后改为 **surface 直接 import core 公开 API**，删除 surface 本地实现；core 的规则需覆盖 `--flag=value` / `--flag value` / `-p value` / `ENV=value`，**不处理 `-p<紧贴>`**（避免误伤 `-print` 等） | 单一实现，避免两套规则漂移 |
| D2 | `AuditEntry` 缺会话字段（`remote_session_kill` 只能把会话名塞进 `command`） | **契约新增可选字段 `session?: string`**（纯增量），surface 用于 session_kill | 审计语义更清晰；增量不破坏现有实现 |
| D3 | `remote_session_kill` 是否强制 `agy-remote-` 前缀 | **强制**：surface 校验字符集 + 前缀；core `SessionManager.kill` 也必须拒绝非本命名空间的会话 | 缩小破坏面（防止误杀用户自己的 tmux 会话） |
| D4 | `JobManager.output` 的 `returnedBytes` 语义 | 必须是**实际返回的字节数**；surface 依赖它推算分页窗口 | 分页正确性 |
| D5 | `Runtime.sliceOutput` 保证 | 返回 `text.length ≤ maxChars`；surface 另有硬 clamp 兜底 | 永不触发宿主 10,240 截断 |
| D6 | `remote_job_start` 返回格式 | 返回 JSON（需要可靠取 `jobId`） | 结构化优于可读文本 |
| D7 | M1 的 `readOnly` | 只透出与上报，**不强制**；写类拦截在 M2 文件层落地 | M1 无写类工具 |
| D8 | 端到端验收方式 | 插件**复制**到仓库级 `.agents/plugins/agy-remote`；用临时隔离 sshd（`127.0.0.1` 随机端口，配置在 `.research/`，不动 `~/.ssh`）；测试主机通过 `config.hosts` 声明 | 用户已授权仓库级安装与 localhost 联调 |
| D9 | `agy` 会话用量 | 验收会话尽量少（每个里程碑 1–2 次），全部记录在案 | 节省额度 |
| D10 | 清单缺 `logo` / `author` / `license` | M4 补一个简单 SVG logo；**`author` / `license` 留给用户决定**（不擅自填） | 不替用户做身份与授权决定 |
| D11 | 探针插件 `.agents/plugins/agy-remote-probe` | M1 验收后**移出** `.agents/plugins/`（挪到 `.research/probe-plugin/`），避免长期污染会话；需要回归时再复制回来 | 减少噪音与误拦风险 |
| D12 | GUI 一致性 | 我无法 headless 驱动 GUI；保留 M0 的 5 条清单给用户晨间确认 | 能力边界 |
| D13 | 清单 `author` / `license`（D10 留白） | **用户 23:15 确认**：`author: "Laffey"`、`license: "MIT"`；M4 同步补 `LICENSE` 文件（MIT 全文，版权人 Laffey） | 用户亲自决定身份与授权 |
| D15 | 契约增量（集成前） | `AuditEntry.session?: string`（D2 落地）、`JobOutput.windowBytes?: number`（分页游标按窗口字节推进，避免字符切片后重复读同一段） | 均为可选字段，纯增量，不破坏 core/surface 现有实现 |
| D16 | **ControlPath 长度缺陷（阻塞级）** | 实测 `%C`=40 位 + 创建期 17 位随机后缀 → 控制目录 >49 字符即 `unix_listener … too long`、ssh 255 退出；本工作区 `<stateDir>/cm` 为 54 字符，**原方案必然整体不可用**。修订 M1-CONTRACT §7：目录长度自适应（workspace `cm` → `os.tmpdir()/agy-remote-<uid>-<hash12>`（0700 + 属主/非符号链接校验）→ 降级 `ControlMaster=no`），**绝不因控制套接字问题让 ssh 失败** | 端到端夹具实测发现；契约缺陷由架构师修订，core 实现 |
| D17 | 端到端夹具位置 | `.research/m1/e2e/`：`sshd-start.sh` / `sshd-stop.sh`（复用 M0 隔离 sshd，端口 2222）、`config.json`（`config.hosts.e2e-box` 声明测试主机 + `UserKnownHostsFile` 指向 `.research/m0-sshd/known_hosts`）、`install-plugin.sh`、`prompt-m1.txt`、`run-e2e.sh` | 可重复执行；不写 `~/.ssh`、不碰系统 sshd |
| D18 | `readOnly` 的语义边界 | M2 起 `readOnly` **强制拦截文件层写操作**（`remote_write` / `remote_edit` / `remote_fs` 的 mkdir·mv·rm），由 MCP server 自身拒绝（`READ_ONLY`），不依赖工具注解。命令类工具（`remote_exec` / `remote_shell_exec` / `remote_job_start`）**默认仍可用**——它们本来就能改远端，插件不假装能约束；新增可选 `project.denyExec`（默认 false）为需要"只读审计"的用户提供严格模式：开启后命令类工具一律 `READ_ONLY`，`remote_edit` 的 `verify` 也被拒。文档必须写明 `readOnly` 不是对抗 agent 的安全边界 | 诚实优先：避免给出做不到的保证；同时给需要的人一个开关 |
| D19 | M2 审计范围 | 只审计**变更类**操作（write / edit / fs 的 mkdir·mv·rm），记录 tool、路径、字节数、是否 dryRun、结果；`remote_read` / `remote_search` / `remote_fs` 只读操作**不写审计**（避免日志噪音与体积膨胀） | 审计日志的价值在于"谁改了什么" |
| D20 | 输出缓冲无上限（内存风险） | `transport.exec` 与持久 shell 目前把 stdout/stderr 全量攒在内存里，模型一句 `yes` 就能把 MCP server 撑爆。契约已加可选字段 `ExecResult.truncated/omittedBytes`、`ShellResult.truncated/omittedChars`；**M4 实现**：单次缓冲上限 8 MiB（head 4 MiB + tail 4 MiB），超限置 `truncated` 并在文本里写明省略量；`remote_read` 的 5 MB 单文件上限不受影响。→ **已实现**：`src/transport/capped.ts` 的 `CappedStream`（按字节 head+tail 各 4 MiB，超限在文本里写明省略字节数并置 `ExecResult.truncated/omittedBytes`）；持久 shell 按字符上限丢弃最旧输出（末尾 marker 始终保留），置 `ShellResult.truncated/omittedChars`；文件层 `runFsExec` 一旦收到 `truncated` 直接 `INTERNAL`，**拒绝解析半截结果**（避免静默返回半个文件/半份列表） | 失败模式必须可预期，不能让 server 静默 OOM |
| D21 | 审计字段补齐 | `AuditEntry` 增可选 `dryRun?: boolean`（M2 surface 的 `remote_edit` 已写入），避免 dryRun 与真实落盘在审计里无法区分 | 审计要能回答"到底改没改" |
| D22 | 集成测试的 tmux 隔离（测试缺陷，非产品缺陷） | 隔离 sshd 以同一用户运行 → **tmux server 全局共享**，并行或中断的运行会污染 `agy-remote-*` 命名空间（实测：并发运行导致 2 个"空列表"断言失败）。要求：优先 `SetEnv=TMUX_TMPDIR` + sshd `AcceptEnv` 做真隔离，兜底改为差集断言；`close()` 必须清理本 fixture 的会话与作业 | 否则 CI/并行验收不可重复 |
| D23 | **自伤事故：集成夹具杀掉宿主 tmux server** | 我给 `test/helpers/integration.ts` 加的清理代码 `spawnSync('tmux',['kill-server'],{env:{...process.env,TMUX_TMPDIR:dir}})` 继承了 `TMUX` 环境变量；tmux 在 `TMUX` 存在时**优先连接 `$TMUX` 指向的 socket**，于是 `kill-server` 杀掉了 MiniMax Code 宿主所在的 tmux server，导致我的 run_code 被取消（23:36 那次 M1 core 任务被取消很可能同源）。修复：**显式 `-S <fixture 私有 socket>`** + 净化环境（不含 `TMUX`/`TMUX_PANE`）+ 硬校验 socket 必须位于 fixture 目录内；E2E 也改用 `SetEnv=TMUX_TMPDIR` 私有 server；夹具 `close()` 额外清理自己的 ControlMaster 目录。**铁律：任何本地 tmux 调用必须显式指定 socket，绝不允许对默认 socket 执行 `kill-server`；派给子 agent 的任务书必须写明本机 tmux 上存在宿主会话** | 保护宿主环境是硬约束 |
| D24 | 持久 shell 的初始 cwd | M1 端到端实测缺陷：`ssh … bash` 起来时 cwd 是登录 shell 的 `$HOME`，于是 `remote_shell_exec` 的 `cd sub` 失败、`shell_state.cwd=/home/laffey`。修复：`PersistentShellDeps.initCommand`（可选），每条新通道（含超时重建）在第一条调用方命令前跑一次 marker 包裹的初始化命令进入项目根；root 同样 base64 内嵌（`buildShellInitCommand`）；初始化失败 → 结构化报错 + 丢弃通道 + **不执行**调用方命令，下次调用重建重试。同时把两条 guard"无配置"单测改成显式钉住 `AGY_REMOTE_STATE_DIR`——E2E 在仓库根留下的真实 `.agents/agy-remote/config.json` 会被 `locateConfig` 的向上遍历命中，测试不能依赖"仓库里没有配置" | 持久 shell 的语义是"在项目里工作"，起点必须是项目根；测试必须对宿主工作区状态免疫 |
| D14 | 0.1.0 交付形态 | **用户 23:15 确认**：M4 执行 `git init` + 首个 commit（**不推送、不建远端仓库**）；`.gitignore` 已就绪，`.research/` 与 `.agents/` 按需排除 | 用户明确要求；推送属对外动作，不在夜间自主范围 |

## 尚未决定、但今夜空着会阻塞的问题（我会在实现时按"最保守"处理并在报告里标注）

- 远端根目录默认值：未配置时**不猜**，`remote_status` 返回 `PROJECT_UNMAPPED` + hint，要求显式 `remote_connect`。
- 多个工作区共享同一远端根：允许（配置各自独立），不做跨工作区锁。
- 远端 `base64` 缺失：视为 `REMOTE_MISSING_TOOL`（M0 探测显示常规 Linux 都有）。
