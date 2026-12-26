---
name: agy-remote
description: Work on a remote SSH host through agy-remote: attach a workspace, run commands and long jobs, read/write/edit/search remote files.
---

# agy-remote

Use this skill when the user wants to work on a remote SSH host: in remote mode
every project tool runs on the host, not in the local workspace.

## Attach

1. Call `remote_connect` with `{ host, root }` (plus `readOnly`, `shell`,
   `jobRunner`, `denyExec` when needed). `host` must be an allowlisted SSH alias
   or a host declared in `config.hosts`; `root` is an absolute remote path.
2. `remote_status` shows the resolved `host:root`, capabilities, `readOnly` and
   whether the connection is alive.
3. In remote mode the guard hook blocks local `run_command`, `read_file`,
   `write_file`, `edit_file` and agy-fast tools. Use the `mcp_agy-remote_remote_*`
   equivalents instead.

## Common tools

- Commands: `remote_exec` (one-shot) and `remote_shell_exec` (persistent shell;
  serialised, keeps cwd/env, respawns after timeout).
- Files: `remote_read`, `remote_write`, `remote_edit`, `remote_search`, `remote_fs`.
- Sessions: `remote_session_list`, `remote_session_kill` (only `agy-remote-*`).
- Long jobs: `remote_job_start`, `remote_job_status`, `remote_job_output`,
  `remote_job_cancel`, `remote_job_list`.

## Jobs

Anything that may run longer than ~60 s must use `remote_job_start`, not
`remote_exec` (which blocks and can time out). Poll with `remote_job_status`,
fetch logs with `remote_job_output` (use `offset` / `tailBytes` to page), stop
with `remote_job_cancel`.

## Editing

`remote_edit` stages every file, returns a unified diff, then commits atomically.
Run with `dryRun: true` first to review the diff, then repeat without `dryRun`.
Use `verify` to run a check in the remote project root after applying; on
failure the edit rolls back unless `bestEffort: true`.

## Troubleshooting

- `HOST_NOT_ALLOWED`: the host is not in `config.hosts` or `~/.ssh/config` (or
  `allowHosts` excludes it); ask the user to allow it.
- `PROJECT_UNMAPPED`: this workspace has no project mapping; call `remote_connect`.
- `PATH_OUTSIDE_ROOT`: the path escapes the remote project root; use a path
  inside the mapped root.
- `READ_ONLY`: the mapping is read-only (or `denyExec` blocks commands); use
  `remote_read` / `remote_search` / `remote_fs` read ops.
- `TIMEOUT`: shorten the command, raise `timeoutSec`, or use `remote_job_start`.
- `SSH_AUTH_FAILED`: SSH authentication failed; ask the user to fix keys/agent.
