# agy-remote (AGY_REMOTE_RULE_OK)

Applies only while remote mode is ON (SessionStart shows `AGY_REMOTE_SESSION_OK`, or `remote_status` has a project mapping). When remote mode is OFF, ignore this rule.

The workspace lives on the remote SSH host. Local `run_command` / `read_file` / `write_file` / `edit_file` and agy-fast tools are blocked by the guard hook.

| Task | Remote tool |
| :--- | :--- |
| Commands | `remote_exec` / `remote_shell_exec` |
| Long task (> ~60 s) | `remote_job_start`, then `remote_job_status` / `remote_job_output` / `remote_job_cancel` |
| Read | `remote_read` |
| Write | `remote_write` |
| Edit | `remote_edit` (`dryRun: true` first to see the diff) |
| Search | `remote_search` |
| Directory / metadata | `remote_fs` |
| Connect / status | `remote_connect` / `remote_status` |

- Never bypass a blocked local tool with another local tool: use the remote equivalent or tell the user.
- Use remote paths (relative to the remote root or remote absolute); do not assume remote files exist in the local workspace.
- Do not block-wait on `remote_exec` for a long task; use `remote_job_start` and poll.
