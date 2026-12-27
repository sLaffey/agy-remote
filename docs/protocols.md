# 远端协议

本文记录插件与远端主机之间实际使用的脚本骨架、标记协议与限额；改动传输层或文件层时以此为准。三条共同前提：

- 模型 / 用户提供的字符串一律 base64 内嵌（见 [architecture.md](architecture.md) §3.2）。
- 本地只拼固定骨架；ssh 一律 argv 数组，脚本走 stdin。
- 远端只需要 POSIX `sh` + `base64`；`tmux` / `rg` / `bash` 可选，缺失时退化。

## 1. 一次性 exec

`ssh -T <opts> <host> sh -s`，脚本从 stdin 写入。骨架（`src/util/script.ts` 的 `buildExecScript`）：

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

| 情况 | 远端信号 | 映射 |
| :--- | :--- | :--- |
| cwd 或 root 不存在 / 不可进入 | stderr `__AGY_REMOTE_CWD_MISSING__` + exit 126 | `INVALID_ARGUMENT` |
| `pwd -P` 落在根之外 | stderr `__AGY_REMOTE_OUTSIDE_ROOT__` + exit 127 | `PATH_OUTSIDE_ROOT` |
| 正常 | ssh 退出码 | `exitCode` |

根在远端先规范化再比较：根自身是符号链接或位于符号链接之后时允许，根内部的符号链接逃逸仍然拒绝。`cwd` 缺省时用 `project.root`。

stdout / stderr 分离收集；超时则杀本地 ssh 并置 `remoteMayStillRun: true`（远端进程可能仍在跑）。单条流最多保留 8 MiB（头 4 MiB + 尾 4 MiB），超出部分丢弃并在结果里写明 `truncated` / `omittedBytes`。

## 2. 持久 shell

- 进程：一条长连 `ssh -T <opts> <host> <shell>`（无 PTY）。远端有 `bash` 时默认 `bash`，否则 `sh`。
- 每条命令包裹为（**不额外插入前导换行**）：

  ```sh
  { eval "$(printf '%s' '<b64 command>' | base64 -d)"
  } 2>&1
  printf '\n%s %s\n' "<MARKER>" "$?"
  ```

  `eval` 让命令留在当前 shell，cwd / env 因此跨调用保留；stderr 合并进 stdout。
- `<MARKER>` = `__AGY_REMOTE_END_` + 32 位随机 hex + `__`，每条命令重新生成。解析用 `^__AGY_REMOTE_END_([0-9a-f]{32})__ (\d+)$` 逐行匹配：marker 行之前的内容是输出（去掉我们注入的那一个结尾换行），数字是退出码。输出里出现别的 marker 不影响解析。
- 串行队列：同一 shell 的调用排队执行，绝不交错。
- 初始化：每条新通道（含超时重建后的新通道）在第一条调用方命令之前，先跑一次 marker 包裹的初始化命令 `cd` 到项目根（root 同样 base64 内嵌）。初始化失败（非 0 退出 / 超时 / 通道关闭）→ 结构化报错 + 丢弃通道 + **不执行调用方命令**，下次调用重建重试。
- 超时：**不杀远端进程**；标记 shell 为 tainted → 关闭本地 ssh → 下次调用重建，并在 `shellRespawned` / `note` 里说明 cwd / env 已丢失。
- 持久 shell **不做根沙箱**：初始化只保证起点在项目根，之后 `cd` 到哪里由命令决定。需要沙箱语义时用一次性 exec 或文件层工具。
- 输出上限：单通道最多保留 8 MiB 字符，超限丢弃最旧输出（末尾 marker 始终保留），置 `truncated` / `omittedChars`。

## 3. 作业模型

远端目录 `<remoteStateDir>/jobs/<jobId>/`：

| 文件 | 内容 |
| :--- | :--- |
| `cmd.sh` | base64 解码后的命令 |
| `log` | 合并的 stdout / stderr |
| `status` | 退出码（存在即已结束） |
| `meta` | 键值（值均 base64）：jobId / name / cwd / command / host / startedAt / runner / session / setsid |
| `pid` | nohup 运行时的进程号 |

- runner 固定为 `sh <jobdir>/cmd.sh > <jobdir>/log 2>&1; echo $? > <jobdir>/status`。
- tmux：`tmux new-session -d -s agy-remote-<jobId> "<runner>"`；nohup：`setsid nohup sh -c "<runner>"`（便于按进程组取消）。`jobRunner: "auto"` 时有 tmux 用 tmux；显式要求 tmux 而远端没有 → `__AGY_REMOTE_NO_TMUX__` → `REMOTE_MISSING_TOOL`。
- 状态：有 `status` 文件 → `done`（exit 0）或 `failed`（非 0）；否则 `running`；目录不存在 → `JOB_NOT_FOUND`。
- 取消：tmux → `kill-session`；nohup → 杀 `pid` 所在进程组。
- 作业状态全在远端文件系统，**跨插件重启可续查**；`remote_job_list` 也能看到更早会话启动的作业。
- `jobId` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`。单次 `remote_job_output` 最多读 1 MiB 日志；`remote_job_list` 最多列 200 个。

## 4. 命名会话

只管理本插件命名空间内的 tmux 会话：名字必须匹配 `^agy-remote-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`，`remote_session_kill` 对前缀之外的名字在本地就拒绝（core 的 `SessionManager.kill` 同样拒绝），避免误杀用户自己的会话。远端没有 tmux → `__AGY_NO_TMUX__` → `REMOTE_MISSING_TOOL`；会话不存在 → `__AGY_SESSION_NOT_FOUND__` → `SESSION_NOT_FOUND`。

## 5. 连接层

ssh 参数（`src/transport/index.ts`）：

```
-T -o BatchMode=yes -o StrictHostKeyChecking=yes
-o ConnectTimeout=<connectTimeoutSec>
-o ServerAliveInterval=15 -o ServerAliveCountMax=3
-o ControlMaster=auto -o ControlPersist=<controlPersistSec>s -o ControlPath=<控制目录>/%C
[-i <identityFile>] [-p <port>] [-l <user>] [-o <sshOptions...>] <host>
```

- **控制目录长度自适应**（`src/transport/control.ts`）：`%C` 展开为 40 位哈希，ssh 建套接字时再追加 17 位随机后缀，因此控制目录长度 + 58 ≤ 107 才可用（实测 49 字符可用、51 字符报 `unix_listener: path … too long for Unix domain socket`）。顺序：`<stateDir>/cm` → `os.tmpdir()/agy-remote-<uid>-<sha256(stateDir) 前 12 位>`（0700，且必须非符号链接、属主为当前用户）→ 降级 `ControlMaster=no`（功能完整，仅失去连接复用）。**绝不能因为控制套接字问题让 ssh 整体失败。**
- 能力探测 `capabilities()`：一次 exec 里用 `command -v` 探测 `tmux` / `rg` / `rsync` / `base64` / `bash`，并取 `hostname`、`id -un`、`$SHELL`。
- 失败分类（`src/transport/classify.ts`）：认证失败 → `SSH_AUTH_FAILED`；连接 / 握手失败 → `SSH_CONNECT_FAILED`；远端缺工具 → `REMOTE_MISSING_TOOL`；超时 → `TIMEOUT`。

## 6. 文件层

文件层只用一次性 exec（`runFsExec`），**绝不使用持久 shell**。共用一段远端根守卫（`buildFsRootGuard`）：词法校验之外，远端再解析符号链接并复核，越根 → `__AGY_FS_OUTSIDE_ROOT__` → `PATH_OUTSIDE_ROOT`；根不存在 → `__AGY_FS_ROOT_MISSING__`。远端没有 `realpath` 时退化为解析末段符号链接，仍然 fail-closed。收到被传输层截断的输出 → 直接 `INTERNAL`，拒绝解析半截结果。

| 能力 | 远端做法 | 关键标记 |
| :--- | :--- | :--- |
| 读 | 整文件或按行区间取内容，走 base64 通道；探测目录、缺失、非普通文件、不可读、超限 | `__AGY_READ_STATUS__`（`dir` / `missing` / `notfile` / `unreadable` / `readerr` / `toolarge` / `ok`）、`__AGY_READ_SIZE__`、`__AGY_READ_TRUNC__`、`__AGY_READ_TOTAL__`、`__AGY_READ_DATA__` |
| 写 | 同目录临时文件 `.agy-remote-tmp-<nonce>` + `mv`（原子）；覆盖时保留原权限位，`mode` 显式给出时覆盖；`backup` 产生 `<path>.agy-remote-bak-<UTC 时间戳>` | `__AGY_WRITE_STATUS__`（`noparent` / `isdir` / `exists` / `fail` / …） |
| 编辑 | 全部文件先暂存到 `<remoteStateDir>/tmp/<nonce>/`，逐文件生成 `diff -u`，再统一提交（备份 `<target>.agy-remote-edit-bak-<nonce>` + `mv`）；任一失败默认整体回滚，`bestEffort` 时保留已成功项 | `__AGY_EDIT_*`（候选路径、父目录、符号链接、暂存、提交、回滚、逐项结果） |
| 搜索 | `rg --json`，无 rg 时退化 `grep -rn`（`engine` 如实标注）；远端 awk 按行数 / 字节限流 | `__AGY_SEARCH_ENGINE__`、`__AGY_SEARCH_CUT__`、`__AGY_SEARCH_SRC_RC__` |
| fs | `stat` / `list` / `mkdir` / `mv` / `rm` / `exists`；`rm` 默认非递归；变更类操作拒绝作用于项目根本身（本地逐项 + 远端双保险） | `__AGY_FS_*` |

限额（`src/fs/script.ts`）：

| 常量 | 值 | 含义 |
| :--- | :--- | :--- |
| `HARD_MAX_BYTES` | 5 MiB | 单文件读 / 写硬上限，超限 `INVALID_ARGUMENT` |
| `MAX_READ_BATCH_BYTES` | 16 MiB | 单次 `remote_read` 返回内容总量 |
| `MAX_STAGE_TOTAL_BYTES` | 16 MiB | 单次 `remote_edit` 暂存总量 |
| `SEARCH_OUTPUT_MAX_BYTES` | 4 MiB | 单次搜索的远端输出 |
| `DEFAULT_SEARCH_MAX_RESULTS` / `HARD_SEARCH_MAX_RESULTS` | 200 / 1000 | 每次查询的命中数 |
| `MAX_HIT_TEXT_CHARS` | 500 | 单条命中文本 |

其他约定：

- 二进制安全：读写一律 base64 通道；检测到 NUL 或非法 UTF-8 默认拒绝该文件，`encoding: "base64"` 时原样返回。
- 行尾与 BOM 原样保留，不做归一化。
- `remote_write` **不自动创建父目录**（先 `remote_fs` 的 `mkdir`）。
- `remote_edit` 的 `verify` 在项目根执行一条命令（走 `transport.exec`）并附输出尾部；`verify` 失败**不回滚**已提交的改动。
- `contextLines` 只扩大远端检索窗口，命中里不含上下文行（`SearchHit` 没有上下文字段）。
- 搜索限流：`__AGY_SEARCH_CUT__` 表示远端主动截断；生产者退出码经 stderr 的 `__AGY_SEARCH_SRC_RC__` 上报，`cut` 造成的 `rc=141` 视为正常截断。
