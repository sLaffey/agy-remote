# M0 探针结果（2026-12-26）

> 目的：在写产品代码前，用最小插件实测 [PLAN.md](PLAN.md) §6 列出的 10 项未知。
> 结论：**两项生死线全部通过**（MCP 进程不受 sandbox 约束；`PreToolUse` 能拒绝内置与 agy-fast 工具），8/10 项有定论，1 项需你在 GUI 里手工确认，1 项（swarm worker）仍未验证。

## 环境

- agy CLI **1.6.4**，Node v22.23.3，OpenSSH 10.6p2，tmux 3.8a。
- 探针插件：仓库级 `.agents/plugins/agy-remote-probe`（1 rule / 1 hook 组 / 1 MCP server / 1 agent），`agy plugin validate --strict` 通过。
- SSH 目标：**临时隔离 sshd** `127.0.0.1:2222`（配置、host key、authorized_keys 全在 `.research/m0-sshd/`，**未改动 `~/.ssh` 与系统 sshd**）。
- 会话：7 次 `agy -p`（session1 / 2 / 3 / 3b / 4 / 4b / 5），原始输出在 `.research/m0/`；远端协议探针 `.research/m0/remote-probe.mjs`（无额度消耗）。

## 结论表

| # | 未知项 | 结论 | 证据 |
| :--- | :--- | :--- | :--- |
| 1 | MCP server 进程是否受 terminal sandbox 约束 | **不受约束**。进程可读 `~/.ssh`（9 项）、写 `/tmp`、连 `127.0.0.1:22` 与 `example.com:443`，`ssh -V` 正常，并**从 MCP 进程内成功 ssh 到 127.0.0.1:2222**（exit 0） | session2 `probe_env` / `probe_ssh` |
| 2 | `PreToolUse` 能否拒绝内置工具与 agy-fast 工具 | **能**。`run_command` / `read_file` / `write_file` / `mcp_agy-fast_fast_batch_search` 全部被拦；agent 收到原文 `tool call denied by pre-tool hook: <reason>`；目标文件未被创建 | session3b |
| 3 | `decision` 可用取值 | `deny` / `ask` / `auto_approve` / `deny_unless_prior_grant` **均合法**（无 protojson 报错）；`force_ask` 在 headless 下无法弹窗 → 自动拒绝并**终止本轮**（`no output produced`） | session4 / 4b + CLI 日志 |
| 4 | 子 agent 是否挂载插件 MCP / hooks | **挂载**。自定义 subagent（`subagent: true`）拿到全部 10 个 MCP 工具并成功调用；**hook 对子 agent 会话同样触发**（独立 `conversationId` + `rootConversationId` 指向主会话）。子 agent 内置工具更少（8 个，**无** `run_command` / `write_file` / `edit_file`） | session5 + hook 日志 |
| 5 | 输出截断 / `background` / `timeoutSeconds` | 宿主在 **10,240 字符**截断（头尾各约 4,947 + 约 350 提示），全文溢写到 `~/.gemini/antigravity-cli/brain/<conv>/.system_generated/steps/<n>/output.txt`；`background:"always"` **立即**转后台任务（返回 task id + 本地日志路径），但**仍受 `timeoutSeconds` 约束**（40 s 任务在 25 s 超时） | session2 / session5 |
| 6 | 新增插件是否需要重启 | **不需要**。仓库级插件在新会话即生效；但 `agy plugin list` **只列全局插件** | session1 / 2 |
| 7 | GUI（Desktop / IDE）是否有缺口 | **未验证**（无法 headless 驱动 GUI）→ 见下方"待你确认"清单 | — |
| 8 | 远端 tmux 退出码与日志方案 | **可靠**。`tmux new-session -d` 跑 `cmd > log 2>&1; echo $? > status`：日志完整、退出码 3 正确捕获、会话结束后自动消失；**nohup 退化路径接口完全一致** | remote-probe C1/C2 |
| 9 | ControlMaster | **值得自带**。冷连接 164 ms → 热连接 **14 ms**（约 10×），socket 正常创建 | remote-probe A |
| 10 | 多插件 SessionStart 叠加 | **都执行并注入**。agy-fast 的 `[agy-fast startup snapshot]` 与本插件消息并存；CLI 日志 `loaded 2 named hooks from 2 hooks.json file(s)` | session4b + CLI 日志 |

## 额外发现（都已影响设计）

1. **headless 权限**：`-p` 模式下 Ask 类权限无法弹窗 → 自动拒绝并终止本轮（`a tool required the "mcp" permission that headless mode cannot prompt for`）。探针与 CI 必须用会话级 `--settings '{"permissions":{"allow":["mcp(<plugin>_<server>/*)"]}}'`（不落盘）。权限规则里的 server 名是 **`<plugin>_<server>`**（如 `mcp(agy-fast_fast/apply_edits)`）。
2. **`PLUGIN_DATA` 在仓库级插件下为空**（`PLUGIN_ROOT` 正常）→ 状态目录必须做回退链。
3. **hook 崩溃 = fail open**（实证：hook 语法错误时 `write_file` 照常执行）→ 护栏不能当安全边界。
4. **`overwrite` 生效**：agent 收到 `A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.`，实际执行改写后的命令。
5. **被拒的工具仍留在工具清单里** → 规则层必须同时引导，拒绝理由里要写明替代工具名。
6. **内置工具清单（17 个）**：`read_file, write_file, edit_file, run_command, manage_task, update_steps, ask_question, search_web, define_subagent, invoke_subagent, manage_subagents, send_message, schedule, run_workflow, swarm, list_resources, read_resource`。**没有内置 grep/glob**，搜索完全依赖 agy-fast → 远端模式下必须拦掉 agy-fast。
7. **持久 shell 协议实测**：cwd / env 跨调用保持、退出码准确、stderr 合并、伪造结束符不影响解析、Unicode 与无尾换行正常；超时后放弃 shell 并重建（状态丢失）。注意包裹命令时**不要额外插入前导换行**（否则输出首字符是空行）。
8. **eager 工具的 `toolSummary` 确由宿主注入**（args 里只有它），工具 schema 无需声明。
9. **宿主超时 ≠ 远端终止**：MCP 调用超时后远端进程是否继续未验证 → M1 必须实测并保证"启动/轮询/取回"模型下不产生孤儿进程。

## 对设计的具体影响

- 输出上限：payload 默认 **8,000 字符**（宿主硬顶 10,240，含约 350 提示）。
- 拒绝矩阵：`run_command` / `read_file` / `write_file` / `edit_file` + `mcp_agy-fast_.*` + `call_mcp_tool`；其余内置工具不拦；**溢盘文件（brain/ 路径）放行 `read_file`**。
- 状态目录回退链：`PLUGIN_DATA` → 工作区 `.agents/agy-remote/` → `~/.gemini/agy-remote/`。
- 工具调用全部短运行；`timeoutSeconds` 取 300 不用负值；长任务只用 job 模型。
- 子 agent 会继承 MCP 与 hooks → 仍保留"主 agent 简报"规则，但不再依赖 `--cli` 兜底（可作为 swarm worker 的备用手段）。
- 安全边界：MCP 进程不受 sandbox 约束 → 主机白名单、远端根沙箱、只读模式必须由插件自身强制。

## 遗留项

- **GUI 验证清单**（需要你在 Antigravity App 里确认）：
  1. 仓库级 `.agents/plugins/agy-remote-probe` 是否出现在 Plugins → Installed；
  2. MCP 工具是否可见可调用；
  3. SessionStart / PreToolUse hook 是否生效（可用 `probe-mode.json` 切到 `deny` 观察）；
  4. rules 是否注入；
  5. GUI 下 `background:"always"` 与溢盘行为是否与 CLI 一致。
- **swarm worker** 是否挂载插件 MCP / rules（本次只验证了自定义 subagent）。
- **宿主超时后远端进程是否继续**（M1 首测）。

## 复现方式

```bash
# 1) 起临时隔离 sshd（不动 ~/.ssh）
D=/home/laffey/Projects/agy-remote/.research/m0-sshd
/usr/bin/sshd -f "$D/sshd_config" -E "$D/sshd.log"
# 2) 远端协议探针（无额度消耗）
node .research/m0/remote-probe.mjs
# 3) 跑一次 agy 探针会话（消耗额度）
cd /home/laffey/Projects/agy-remote
agy -p "$(cat .research/m0/prompt2.txt)" --output-format json \
  --settings "$(cat .research/m0/settings2.json)"
# 4) 停掉 sshd
kill "$(cat "$D/sshd.pid")"
```

探针插件的 `probe-mode.json` 可切换 hook 行为：`allow` / `deny` / `overwrite` / `decisions` / `mixed`。
