# 设计决策记录

本文记录会长期影响行为或安全边界的裁决，以及被否掉的做法。纯实现细节不进这里；远端协议见 [protocols.md](protocols.md)。

## 形态与边界

| # | 议题 | 决定 | 理由 |
| :--- | :--- | :--- | :--- |
| ADR-01 | 远端形态 | **只做 SSH**（spawn 系统 `ssh`，零运行时依赖），架构上保留 transport 抽象 | 复用 `~/.ssh/config`、ProxyJump、ssh-agent；不给远端加任何安装负担 |
| ADR-02 | 未映射的远端根 | **不猜**：返回 `PROJECT_UNMAPPED` + hint，要求显式 `remote_connect` | 猜错根等于在错误的目录里执行命令 |
| ADR-03 | 状态放在哪 | 本地状态目录 `<workspace>/.agents/agy-remote`（配置、审计）；作业状态全在远端 `remoteStateDir` | 作业跨插件重启可续查；本地不留远端产物 |
| ADR-04 | 多工作区共享同一远端根 | 允许，各自配置独立，**不做跨工作区锁** | 锁会把简单场景复杂化；需要隔离时用不同远端根 |
| ADR-05 | 远端缺 `base64` | 视为 `REMOTE_MISSING_TOOL` | 没有 base64 就不可能安全地把文本送进远端脚本 |
| ADR-06 | 认证方式 | 仅密钥 / ssh-agent，固定 `-o BatchMode=yes`；不支持密码与 2FA；`StrictHostKeyChecking=yes`，不自动写 `known_hosts` | 非交互、可预期；不碰用户凭据与信任库 |
| ADR-07 | 主机白名单 | `~/.ssh/config` 具体 `Host` ∪ 配置 `hosts`；有 `allowHosts` 时取交集；拒绝裸 IP / 任意字符串 | 白名单是"能连到哪"的唯一闸门 |

## 会话、作业与连接

| # | 议题 | 决定 | 理由 |
| :--- | :--- | :--- | :--- |
| ADR-08 | 持久 shell 的起点 | 每条新通道（含超时重建）先 `cd` 到项目根；初始化失败 → 结构化报错 + 丢弃通道 + **不执行调用方命令** | 持久 shell 的语义是"在项目里工作"；绝不能把命令跑在错误目录 |
| ADR-09 | 持久 shell 的沙箱 | **不做根沙箱**（它执行模型给的任意命令）；需要沙箱语义时用一次性 exec 或文件层工具 | 假装能约束比不约束更危险 |
| ADR-10 | 超时语义 | **不杀远端进程**：杀本地 ssh、标记 tainted、下次调用重建并说明 cwd / env 已丢失 | 远端进程可能正在做有副作用的事；长任务应走作业模型 |
| ADR-11 | 命名会话 | 强制 `agy-remote-` 前缀（surface 与 core 双重校验），前缀之外一律拒绝 | 防止误杀用户自己的 tmux 会话 |
| ADR-12 | ControlPath 长度 | 目录长度自适应：`<stateDir>/cm` → `os.tmpdir()/agy-remote-<uid>-<hash12>`（0700、非符号链接、属主校验）→ 降级 `ControlMaster=no` | 控制目录 + 58 ≤ 107 才可用，长状态目录会让 ssh 整体失败；**绝不因控制套接字问题让 ssh 不可用** |
| ADR-13 | 输出预算 | payload ≤ `min(maxOutputChars, 9000)`；head+tail 截断并写明省略量；surface 另有硬 clamp 兜底 | 宿主在 10,240 字符处截断并溢盘，必须自己先控制住 |
| ADR-14 | 返回格式 | `remote_job_start` 返回 JSON（需要可靠取 `jobId`）；`JobOutput.returnedBytes` 是**实际返回字节数**，分页游标按窗口字节推进 | 分页正确性；结构化优于可读文本 |

## 内存与失败模式

| # | 议题 | 决定 | 理由 |
| :--- | :--- | :--- | :--- |
| ADR-15 | 输出缓冲上限 | 单次 exec 的 stdout / stderr 各 8 MiB（头 4 MiB + 尾 4 MiB）；持久 shell 单通道 8 MiB 字符（丢最旧、保留 marker）；结果里如实写明省略量 | 模型一句 `yes` 就能把 MCP server 撑爆；失败模式必须可预期，不能静默 OOM |
| ADR-16 | 截断输出不可解析 | 文件层收到被截断的输出直接 `INTERNAL`，**拒绝解析半截结果** | 静默返回半个文件 / 半份列表比报错更糟 |
| ADR-17 | 读文件上限 | 5 MiB 是**硬上限**（超限 `INVALID_ARGUMENT`）；只有更小的 `maxBytesPerFile` 才截断并置 `truncated` | "读到一半"必须是显式选择，而不是默认行为 |
| ADR-18 | 批量上限 | 单次 `remote_edit` 暂存总量 16 MiB；单次 `remote_read` 返回内容总量 16 MiB | 一次调用在远端与本地都要有界 |
| ADR-19 | `verify` 语义 | `verify` 失败**不回滚**已提交的改动，只在结果里报告 | 回滚会毁掉已经正确的改动；需要原子性时用 `dryRun` |
| ADR-20 | `exists` 的返回 | `ok: true` + `detail: "exists" \| "missing"` | "不存在"不是失败，但必须可区分 |
| ADR-21 | 搜索限流 | 远端 awk 按行数 / 字节限流，超限打 `__AGY_SEARCH_CUT__`；生产者退出码经 stderr `__AGY_SEARCH_SRC_RC__` 上报，`cut` 造成的 `rc=141` 视为正常截断 | 不能让一次搜索把远端输出无上限地拉回本地 |
| ADR-22 | 项目根保护 | `remote_fs` 的变更类操作拒绝作用于项目根本身（本地逐项 + 远端双保险） | 一次 `rm` 把工作目录删掉不可恢复 |
| ADR-23 | 远端无 `realpath` | 退化为解析末段符号链接，仍然 **fail-closed** | 沙箱不能因为缺工具而变成纯词法校验 |
| ADR-24 | 哨兵判定 | 按整行匹配哨兵，并结合退出码 126 / 127 | 避免命令输出里恰好出现哨兵字符串导致误判 |

## 权限、审计与护栏

| # | 议题 | 决定 | 理由 |
| :--- | :--- | :--- | :--- |
| ADR-25 | `readOnly` 的边界 | `readOnly` 强制拦文件层写操作；命令类工具**默认仍可用**（它们本来就能改远端）。新增 `denyExec`（默认 false）给需要严格只读审计的人：与 `readOnly` 同为 true 时命令类工具与 `remote_edit.verify` 一律 `READ_ONLY` | 诚实优先：不做做不到的保证，同时给需要的人一个开关 |
| ADR-26 | 审计范围 | 只审计命令类与**变更类**操作（write / edit / fs 的 mkdir·mv·rm），记录 tool、路径、字节数、是否 dryRun、结果；只读操作不写审计 | 审计日志的价值在于"谁改了什么" |
| ADR-27 | 审计脱敏 | 单一实现（core `redactCommand`），surface 直接复用；覆盖 `--flag=value` / `--flag value` / `-p value` / `ENV=value`，**不处理 `-p<紧贴>`**（避免误伤 `-print` 等） | 一套规则，避免两套实现漂移 |
| ADR-28 | 审计字段 | `AuditEntry` 带可选 `session` / `path` / `bytes` / `dryRun` | 审计要能回答"到底改没改、改了哪个文件" |
| ADR-29 | 护栏定位 | hook **fail open**，不是安全边界；真正边界是 MCP server 的白名单 / 沙箱与权限审批 | hook 崩溃不应让会话不可用；把安全寄托在可被绕过的护栏上是自欺 |

## 测试

| # | 议题 | 决定 | 理由 |
| :--- | :--- | :--- | :--- |
| ADR-30 | 集成测试的 tmux 隔离 | 每个 fixture 一台私有 tmux server：`ssh -o SetEnv=TMUX_TMPDIR=<私有目录>` + 隔离 sshd `AcceptEnv TMUX_TMPDIR` | 同一用户共享 tmux server 时，并行或中断的运行会互相污染 `agy-remote-*` 命名空间 |
| ADR-31 | 夹具的 tmux 调用 | 必须显式 `-S <私有 socket>` + 净化环境（不含 `TMUX` / `TMUX_PANE`）+ 硬校验 socket 在 fixture 目录内；**绝不对默认 socket 执行 `kill-server`** | tmux 在 `$TMUX` 存在时优先连 `$TMUX`，继承环境会让清理代码杀掉调用方自己的 server |
| ADR-32 | 夹具的凭据 | 隔离 sshd 自生成一次性 host key 与客户端密钥对，不读 `~/.ssh` | 测试不能依赖、也不能触碰开发机的真实凭据 |
