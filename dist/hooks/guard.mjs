/**
 * agy-remote guard hook (SessionStart / PreToolUse), fail-open.
 * Bundled from src/guard/hook.ts by scripts/build.mjs — do not edit by hand.
 * Zero runtime dependencies; Node >= 20.
 */

// src/guard/index.ts
import fs from "node:fs";
import path from "node:path";
var MAX_CONFIG_BYTES = 64 * 1024;
var MAX_WALK_UP = 32;
var CONFIG_REL = path.join(".agents", "agy-remote", "config.json");
var REMOTE = "mcp_agy-remote_remote_";
var EXEC = `${REMOTE}exec`;
var SHELL_EXEC = `${REMOTE}shell_exec`;
var JOB_START = `${REMOTE}job_start`;
var READ = `${REMOTE}read`;
var WRITE = `${REMOTE}write`;
var EDIT = `${REMOTE}edit`;
var SEARCH = `${REMOTE}search`;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function defaultReadFile(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}
function locateConfig(cwd, env, readFile, injected) {
  const readIfMock = (candidate, present) => {
    if (injected) {
      const raw = readFile(candidate);
      return raw === null ? null : { configPath: candidate, raw };
    }
    return present ? { configPath: candidate, raw: readFile(candidate) } : null;
  };
  const override = env.AGY_REMOTE_STATE_DIR;
  if (typeof override === "string" && override.trim() !== "") {
    const trimmed = override.trim();
    const stateDir = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd !== "" ? cwd : ".", trimmed);
    const candidate = path.join(stateDir, "config.json");
    return readIfMock(candidate, fs.existsSync(candidate));
  }
  if (cwd === "") return null;
  let dir = path.resolve(cwd);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const candidate = path.join(dir, CONFIG_REL);
    const found = readIfMock(candidate, fs.existsSync(candidate));
    if (found) return found;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function parseConfig(raw) {
  if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function parseGuardMode(value) {
  return value === "off" || value === "ask" || value === "deny" ? value : "deny";
}
function parseAllowReadPrefixes(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "" || item.includes("\0")) continue;
    if (!path.isAbsolute(item)) continue;
    out.push(item);
  }
  return out;
}
function readMapping(entry) {
  if (!isRecord(entry)) return null;
  const { host, root } = entry;
  if (typeof host !== "string" || host === "") return null;
  if (typeof root !== "string" || root === "") return null;
  return { host, root, readOnly: entry.readOnly === true };
}
function findMapping(projects, cwd) {
  const normCwd = path.resolve(cwd);
  const exactKeys = cwd === normCwd ? [cwd] : [cwd, normCwd];
  for (const key of exactKeys) {
    if (hasOwn(projects, key)) {
      const mapping = readMapping(projects[key]);
      if (mapping) return mapping;
    }
  }
  let dir = path.dirname(normCwd);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    if (hasOwn(projects, dir)) {
      const mapping = readMapping(projects[dir]);
      if (mapping) return mapping;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (hasOwn(projects, "default")) {
    const mapping = readMapping(projects["default"]);
    if (mapping) return mapping;
  }
  return null;
}
function resolveGuardState(opts) {
  const env = opts.env ?? {};
  const cwd = typeof opts.cwd === "string" && opts.cwd !== "" ? opts.cwd : "";
  const brainPrefix = `${env.HOME ?? ""}/.gemini/antigravity-cli/brain/`;
  const base = {
    remote: false,
    host: "",
    root: "",
    readOnly: false,
    mode: "deny",
    allowAgyFast: false,
    allowReadPrefixes: [],
    brainPrefix
  };
  try {
    const injected = typeof opts.readFile === "function";
    const readFile = opts.readFile ?? defaultReadFile;
    const located = locateConfig(cwd, env, readFile, injected);
    if (!located || located.raw === null) return base;
    const config = parseConfig(located.raw);
    if (!config) return base;
    const guard = isRecord(config.guard) ? config.guard : {};
    const mode = parseGuardMode(guard.mode);
    const allowAgyFast = guard.allowAgyFast === true;
    const allowReadPrefixes = parseAllowReadPrefixes(guard.allowReadPrefixes);
    const projects = isRecord(config.projects) ? config.projects : {};
    const mapping = cwd !== "" ? findMapping(projects, cwd) : readMapping(projects["default"]);
    if (!mapping) {
      return { ...base, mode, allowAgyFast, allowReadPrefixes };
    }
    return {
      remote: true,
      host: mapping.host,
      root: mapping.root,
      readOnly: mapping.readOnly,
      mode,
      allowAgyFast,
      allowReadPrefixes,
      brainPrefix
    };
  } catch {
    return base;
  }
}
function normalizePosix(p) {
  let norm = path.posix.normalize(p);
  if (norm.startsWith("//")) norm = "/" + norm.replace(/^\/+/, "");
  if (norm.length > 1 && norm.endsWith("/")) norm = norm.replace(/\/+$/, "") || "/";
  return norm;
}
function isUnderPrefix(candidate, prefix) {
  if (typeof candidate !== "string" || candidate === "" || candidate.includes("\0")) return false;
  if (typeof prefix !== "string" || prefix === "" || !path.posix.isAbsolute(prefix)) return false;
  if (!path.posix.isAbsolute(candidate)) return false;
  const normPrefix = normalizePosix(prefix);
  const normCandidate = normalizePosix(candidate);
  if (normPrefix === "/") return normCandidate.startsWith("/");
  return normCandidate === normPrefix || normCandidate.startsWith(`${normPrefix}/`);
}
function isAllowedLocalRead(readPath, state) {
  if (isUnderPrefix(readPath, state.brainPrefix)) return true;
  for (const prefix of state.allowReadPrefixes) {
    if (isUnderPrefix(readPath, prefix)) return true;
  }
  return false;
}
function contextLine(state) {
  return `remote mode is ON for this workspace (${state.host}:${state.root}).`;
}
var RUN_COMMAND_REASON = `run_command is blocked here: run commands on the remote host with ${EXEC} (one-shot) or ${SHELL_EXEC} (persistent shell); for long-running tasks use ${JOB_START}.`;
var WRITE_FILE_REASON = `write_file is blocked here: write remote files with ${WRITE} instead of changing the local workspace.`;
var EDIT_FILE_REASON = `edit_file is blocked here: edit remote files with ${EDIT} (use dryRun first to review the diff).`;
var READ_FILE_REASON = `read_file is blocked for local paths here: read remote files with ${READ} (or search with remote_search). Only Antigravity's spill directory and configured allowReadPrefixes stay readable.`;
var AGY_FAST_REASON = `agy-fast tools are blocked here: use ${SEARCH} to search, ${READ} to read, ${WRITE} to write or ${EDIT} to edit on the remote host.`;
var CALL_MCP_AGY_FAST_REASON = `call_mcp_tool to agy-fast is blocked here: use ${SEARCH} to search, ${READ} to read, ${WRITE} to write or ${EDIT} to edit on the remote host.`;
function decide(state, call) {
  const none = { kind: "none" };
  if (!state.remote) return none;
  if (state.mode === "off") return none;
  const toolName = typeof call.toolName === "string" ? call.toolName.trim() : "";
  if (toolName === "") return none;
  const toolArgs = isRecord(call.toolArgs) ? call.toolArgs : {};
  if (toolName.startsWith(REMOTE)) return none;
  const block = (detail) => ({
    kind: state.mode === "ask" ? "ask" : "deny",
    reason: `${contextLine(state)} ${detail}`
  });
  if (toolName === "run_command") return block(RUN_COMMAND_REASON);
  if (toolName === "write_file") return block(WRITE_FILE_REASON);
  if (toolName === "edit_file") return block(EDIT_FILE_REASON);
  if (toolName === "read_file") {
    const readPath = typeof toolArgs.Path === "string" ? toolArgs.Path : "";
    if (readPath !== "" && isAllowedLocalRead(readPath, state)) return none;
    return block(READ_FILE_REASON);
  }
  if (toolName === "call_mcp_tool") {
    if (state.allowAgyFast) return none;
    let serialized = "";
    try {
      serialized = JSON.stringify(toolArgs) ?? "";
    } catch {
      serialized = "";
    }
    if (/agy-fast/.test(serialized)) return block(CALL_MCP_AGY_FAST_REASON);
    return none;
  }
  if (toolName.startsWith("mcp_agy-fast_")) {
    if (state.allowAgyFast) return none;
    return block(AGY_FAST_REASON);
  }
  return none;
}
function sessionMessage(state) {
  if (!state.remote) {
    return "[agy-remote] remote mode OFF (AGY_REMOTE_SESSION_OFF) — this workspace has no agy-remote project mapping. Call mcp_agy-remote_remote_connect(host, root) to attach it, or ignore this plugin.";
  }
  const lines = [
    `[agy-remote] remote mode ON (AGY_REMOTE_SESSION_OK) — this workspace is attached to ${state.host}:${state.root} (readOnly=${state.readOnly}).`,
    "Project work must go through the remote tools: mcp_agy-remote_remote_exec / _shell_exec (commands), _job_start / _status / _output / _cancel (long tasks), _read / _write / _edit / _search / _fs (files), _status (attach info).",
    "Local run_command / read_file / write_file / edit_file and agy-fast tools are blocked by a guard hook. If a local tool is genuinely needed, tell the user instead of working around the block.",
    "Anything that may run longer than ~60 s must use remote_job_start, not remote_exec."
  ];
  if (state.mode === "off") {
    lines.push('Guard mode is "off": local tools are NOT blocked this session.');
  }
  return lines.join("\n");
}

// src/guard/hook.ts
var MAX_STDIN_BYTES = 1024 * 1024;
function debug(message) {
  if (process.env.AGY_REMOTE_GUARD_DEBUG !== "1") return;
  try {
    process.stderr.write(`[agy-remote guard] ${message}
`);
  } catch {
  }
}
function emit(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}
`);
  } catch {
  }
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
function readStdin(limitBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const onData = (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > limitBytes) {
        process.stdin.off("data", onData);
        settle(null);
        try {
          process.stdin.destroy();
        } catch {
        }
        return;
      }
      chunks.push(buf);
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", () => settle(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", () => settle(null));
  });
}
async function run() {
  if (process.stdin.isTTY) {
    emit({});
    return;
  }
  const raw = await readStdin(MAX_STDIN_BYTES);
  if (raw === null) {
    debug("stdin unreadable or over the size limit");
    emit({});
    return;
  }
  if (raw.trim() === "") {
    emit({});
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    debug(`invalid hook input JSON: ${errorText(err)}`);
    emit({});
    return;
  }
  if (!isRecord2(input)) {
    emit({});
    return;
  }
  const event = typeof input.hookEventName === "string" ? input.hookEventName : "";
  if (event !== "SessionStart" && event !== "PreToolUse") {
    emit({});
    return;
  }
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  const state = resolveGuardState({ cwd, env: process.env });
  if (event === "SessionStart") {
    emit({ injectSteps: [{ systemMessage: { systemMessage: sessionMessage(state) } }] });
    return;
  }
  const toolCall = isRecord2(input.toolCall) ? input.toolCall : {};
  const toolName = typeof toolCall.name === "string" ? toolCall.name : void 0;
  const toolArgs = isRecord2(toolCall.args) ? toolCall.args : void 0;
  const decision = decide(state, {
    ...toolName !== void 0 ? { toolName } : {},
    ...toolArgs !== void 0 ? { toolArgs } : {}
  });
  if (decision.kind === "deny" || decision.kind === "ask") {
    emit({ decision: decision.kind, reason: decision.reason });
    return;
  }
  emit({});
}
run().catch((err) => {
  debug(`guard hook failed: ${errorText(err)}`);
  emit({});
}).finally(() => {
  process.exitCode = 0;
});
