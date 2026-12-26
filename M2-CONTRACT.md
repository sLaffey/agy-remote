# M2 接口契约（文件层）

> 状态：**冻结候选**（2026-12-26 定稿，M1 集成验收通过后派发）。
> `src/contract.ts` 的增量类型在派发时由架构师一次性加入（**只增不改**）。M1 已有的 core/surface 实现不得因此返工。

## 1. 范围

M2 交付远端文件能力：**批量读、原子写、暂存式多 hunk 编辑（含 dry-run diff 与可选 verify）、批量搜索、fs 操作**。

不含：rsync 同步、符号大纲、hooks/rules（M3）、GUI 原生 diff（已接受缺失，`remote_edit` 返回 diff 文本）。

## 2. 工具面（surface）

| 工具 | 参数 | 语义 |
| :--- | :--- | :--- |
| `remote_read` | `paths: string[]`(1–20)、`ranges?: {startLine?, endLine?}[]`（与 paths 等长，1-based 闭区间）、`maxBytesPerFile?: number`（默认 5 MB，硬上限 5 MB）、`encoding?: "utf8"\|"base64"`（默认 utf8） | 批量读。整文件或按行区间（远端 `sed -n`）。检测到二进制（NUL 字节或非法 UTF-8）默认拒绝该文件并给 `error`；`encoding:"base64"` 时原样返回 base64。目录 → 该项 `error`（用 `remote_fs` 的 `list`）。 |
| `remote_write` | `path`、`content`、`overwrite?: boolean`（默认 true）、`backup?: boolean`（默认 false）、`mode?: string`（如 `"644"`） | 原子写：同目录临时文件 + `mv`。覆盖时默认**保留原权限位**（`mode` 显式给出时覆盖）。`overwrite:false` 且已存在 → `INVALID_ARGUMENT`。内容 > 5 MB → `INVALID_ARGUMENT`（提示分块）。 |
| `remote_edit` | `edits: {path, hunks?: {target, replacement, startLine?, endLine?, replaceAll?}[], create?: string}[]`(1–50)、`dryRun?: boolean`、`bestEffort?: boolean`、`verify?: string`、`verifyTimeoutSec?: number` | 全部文件先暂存到 `<remoteStateDir>/tmp/<nonce>/`，逐文件生成 `diff -u`，再统一提交（备份 + `mv`）。任一失败默认**整体回滚**；`bestEffort:true` 时保留已成功项并在结果里逐项标 `error`。`dryRun` 只返回 diff、**不落盘**。`verify` 在项目根执行一条命令（走 transport.exec）并附输出尾部。`create` 与 `hunks` 互斥。 |
| `remote_search` | `queries: {type: "text"\|"regex"\|"glob"\|"files_with_matches"\|"count", pattern, path?, glob?, caseSensitive?, contextLines?, maxResults?}[]`(1–20)、`maxChars?` | 远端 `rg --json` 批量；无 rg 时退化 `grep -rn`（`engine` 字段如实标注）。默认遵循 rg 默认（跳过 `.git`、隐藏文件、`.gitignore` 命中项）。`path` 默认项目根。 |
| `remote_fs` | `ops: {op: "stat"\|"list"\|"mkdir"\|"mv"\|"rm"\|"exists", path, to?, recursive?}[]`(1–20) | 全部在远端根沙箱内。`rm` 默认**非递归**，`recursive:true` 必须显式；`mv` 的 `to` 同样做沙箱校验；`mkdir` 的 `recursive` 允许 `-p`。 |

- 每个 schema 仍需可选 `toolSummary`、`additionalProperties:false`、单条 ≤ 1280 B。
- 只读工具（便于用户单独 Allow）：`remote_read`、`remote_search`、`remote_fs` 的 `stat`/`list`/`exists`。
- **审计**（D19）：只审计变更类操作（`remote_write`、`remote_edit`、`remote_fs` 的 `mkdir`/`mv`/`rm`），记录 tool、路径、字节数、是否 dryRun、结果；只读操作不写审计。

## 3. core 公开 API 增量（`src/fs/index.ts`）

```ts
export function createRemoteFs(ctx: ResolvedContext, transport: Transport): RemoteFs;
```

`Runtime` **新增可选成员** `fs?(): Promise<RemoteFs>`（可选是为了不破坏 M1 已有实现；M2 surface 必须要求它存在，缺失时返回 `[INTERNAL]`）。

契约新增类型（全部新增，不改既有）：

```ts
export type ReadRange = { startLine?: number; endLine?: number };
export type ReadOptions = { ranges?: ReadRange[]; maxBytesPerFile?: number; encoding?: 'utf8' | 'base64' };
export type ReadFileResult = {
  path: string; bytes: number; truncated: boolean; binary: boolean;
  encoding: 'utf8' | 'base64'; content: string; lines?: number; error?: string;
};
export type WriteOptions = { overwrite?: boolean; backup?: boolean; mode?: string };
export type WriteResult = { path: string; bytes: number; created: boolean; backupPath?: string; mode?: string };
export type EditHunk = { target: string; replacement: string; startLine?: number; endLine?: number; replaceAll?: boolean };
export type EditSpec = { path: string; hunks?: EditHunk[]; create?: string };
export type EditOptions = { dryRun?: boolean; bestEffort?: boolean; verify?: string; verifyTimeoutSec?: number };
export type EditFileResult = {
  path: string; applied: number; created: boolean; diff: string;
  bytesBefore: number; bytesAfter: number; error?: string;
};
export type EditResult = {
  files: EditFileResult[]; committed: boolean; rolledBack: boolean;
  verify?: { command: string; exitCode: number | null; output: string; timedOut: boolean };
};
export type SearchQuery = {
  type: 'text' | 'regex' | 'glob' | 'files_with_matches' | 'count';
  pattern: string; path?: string; glob?: string; caseSensitive?: boolean;
  contextLines?: number; maxResults?: number;
};
export type SearchHit = { path: string; line?: number; text?: string; count?: number };
export type SearchQueryResult = { query: SearchQuery; hits: SearchHit[]; truncated: boolean; engine: 'rg' | 'grep'; error?: string };
export type FsOp = { op: 'stat' | 'list' | 'mkdir' | 'mv' | 'rm' | 'exists'; path: string; to?: string; recursive?: boolean };
export type FsEntry = { name: string; type: 'file' | 'dir' | 'link' | 'other'; bytes?: number; mode?: string; mtime?: string };
export type FsOpResult = { op: FsOp['op']; path: string; ok: boolean; detail?: string; entries?: FsEntry[]; stat?: FsEntry & { path: string } };

export interface RemoteFs {
  read(paths: string[], opts?: ReadOptions): Promise<ReadFileResult[]>;
  write(path: string, content: string, opts?: WriteOptions): Promise<WriteResult>;
  edit(edits: EditSpec[], opts?: EditOptions): Promise<EditResult>;
  search(queries: SearchQuery[], opts?: { maxChars?: number }): Promise<SearchQueryResult[]>;
  fs(ops: FsOp[]): Promise<FsOpResult[]>;
}
```

`ProjectMapping` / `ConnectArgs` **新增可选字段** `denyExec?: boolean`（D18，默认 false）：`readOnly && denyExec` 时命令类工具与 `remote_edit.verify` 一律 `READ_ONLY`。

## 4. 硬性不变量（在 M1 基础上追加）

1. **路径沙箱**：所有路径先 `assertInsideRoot` 词法校验，再在远端脚本里用 `realpath`（父目录）复核；越根一律 `PATH_OUTSIDE_ROOT`。`mv` 的 `to` 同样校验。**符号链接**：目标本身是链接时按链接解析后的真实路径判定（越根即拒）。
2. **只读强制**：`ctx.readOnly === true` 时 `write` / `edit` / `fs(mkdir|mv|rm)` 直接 `READ_ONLY`（MCP server 自身强制，不依赖工具注解）；`denyExec` 见 §3。
3. **二进制安全**：读写一律 base64 通道（远端 `base64 -d` / `base64`），**绝不**用 shell 拼接内容；单文件读/写上限 5 MB，超限 `INVALID_ARGUMENT` 并提示分块。
4. **原子性**：写与编辑一律“同目录临时文件 → `mv`”；编辑必须“全部暂存 → 全部提交”，失败回滚（删除临时文件、恢复备份）。
5. **权限与行尾**：覆盖写保留原 mode；不做换行归一化（CRLF、BOM 原样保留）；`backup` 产生 `<path>.agy-remote-bak-<UTC 时间戳>`。
6. **输出预算**：每个工具结果仍走 `runtime.sliceOutput`，payload ≤ `min(config.maxOutputChars, 9000)`。`remote_edit` 的 diff 按文件顺序输出，**每个文件的 diff 单独限长**（`maxChars / 文件数`，下限 800 字符）并注明省略；`remote_search` 命中按 `maxResults`（默认 200，硬上限 1000）截断并置 `truncated`。
7. **注入**：延续 M1 铁律——模型文本（内容、路径、pattern、glob、verify 命令）全部 base64 内嵌，远端解码进**变量**后以双引号引用传给命令（`rg --regexp "$PAT"` / `--glob "$GLOB"` / `-- "$PAT"`），**绝不 `eval`、绝不把解码结果拼进脚本文本**。
8. **失败不静默**：批量操作用 `error` 字段逐项报告，不吞错；空结果与失败必须可区分。

## 5. 测试要求

- **core 单元**：hunk 匹配（唯一块 / 行号消歧 / `replaceAll` / 找不到目标 / 重复目标）、路径沙箱（含 `..`、符号链接、越根 `mv`）、base64 通道与注入 payload、diff 生成、搜索结果解析与截断、只读与 `denyExec` 拦截。
- **core 集成**（复用 `scripts/sshd-test.mjs`）：CRLF / UTF-8 / BOM / 空文件 / 5 MB 边界 / 二进制 / 权限位 / 符号链接往返一致；编辑的暂存-提交-回滚；`dryRun` 不落盘；`verify` 超时；搜索命中与 `maxResults`。
- **surface 协议**：5 个新工具的 schema 体积、错误映射、截断 footer、审计（仅变更类）、只读错误透传。

## 6. 归属

- **core**：`src/fs/`、`test/unit/fs*`、`test/integration/fs*`（`src/contract.ts` 的新增类型由架构师执行）。
- **surface**：`src/tools/{read,write,edit,search,fs}.ts`、工具注册表、`plugin.json` / `mcp_config.json`（新增 5 个 eager 工具）、`test/fakes`（fake `RemoteFs`）、`test/protocol`。
