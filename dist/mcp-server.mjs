/**
 * agy-remote MCP server (stdio, NDJSON JSON-RPC 2.0).
 * Bundled from src/ by scripts/build.mjs — do not edit by hand.
 * Zero runtime dependencies; Node >= 20.
 */

// src/index.ts
import { readFileSync } from "node:fs";

// src/runtime.ts
import path8 from "node:path";

// src/contract.ts
var MARKER_PREFIX = "__AGY_REMOTE_END_";
var MARKER_RE_SOURCE = "^" + MARKER_PREFIX + "([0-9a-f]{32})__ (\\d+)$";
var RemoteError = class extends Error {
  code;
  hint;
  constructor(code, message, hint) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
    this.hint = hint;
  }
};

// src/audit/index.ts
import fs from "node:fs/promises";
import path2 from "node:path";

// src/util/index.ts
import path from "node:path";
function toBase64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}
function sliceNote(omitted, total) {
  return `
… [agy-remote: omitted ${omitted} of ${total} chars; re-run narrower, or page with offset/tailBytes]
`;
}
function noteReserve(total) {
  const digits = String(total).length;
  return sliceNote(Number("9".repeat(digits)), total).length;
}
function sliceOutput(text, maxChars) {
  const originalChars = text.length;
  const cap = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0;
  if (cap <= 0) {
    return { text: "", truncated: originalChars > 0, originalChars, omittedChars: originalChars };
  }
  if (originalChars <= cap) {
    return { text, truncated: false, originalChars, omittedChars: 0 };
  }
  const build = (head2, tail3) => {
    const omitted = originalChars - head2 - tail3;
    const body = text.slice(0, head2) + sliceNote(omitted, originalChars) + (tail3 > 0 ? text.slice(originalChars - tail3) : "");
    return { text: body, omitted };
  };
  const avail = cap - noteReserve(originalChars);
  if (avail < 16) {
    const head2 = text.slice(0, cap);
    return { text: head2, truncated: true, originalChars, omittedChars: originalChars - head2.length };
  }
  let head = Math.ceil(avail * 0.6);
  let tail2 = avail - head;
  for (let i = 0; i < 8; i++) {
    const built = build(head, tail2);
    if (built.text.length <= cap) {
      return { text: built.text, truncated: true, originalChars, omittedChars: built.omitted };
    }
    const over = built.text.length - cap;
    if (tail2 >= over) {
      tail2 -= over;
    } else {
      head -= over - tail2;
      tail2 = 0;
    }
    if (head < 0) head = 0;
    if (head === 0 && tail2 === 0) break;
  }
  const fallback = text.slice(0, cap);
  return { text: fallback, truncated: true, originalChars, omittedChars: originalChars - fallback.length };
}
var SECRET_FLAG_RE = /(--?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?token))(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
var SHORT_SECRET_FLAG_RE = /(^|\s)(-p)(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/g;
var SECRET_ENV_RE = /\b([A-Za-z_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|ACCESS_?KEY)[A-Za-z_]*)=(\S+)/g;
function redactCommand(command, maxChars = 500) {
  let out = typeof command === "string" ? command : String(command ?? "");
  out = out.replace(SECRET_FLAG_RE, (_m, flag, sep) => `${flag}${sep}***`);
  out = out.replace(SHORT_SECRET_FLAG_RE, (_m, pre, flag, sep) => `${pre}${flag}${sep}***`);
  out = out.replace(SECRET_ENV_RE, (_m, name) => `${name}=***`);
  const cap = Number.isFinite(maxChars) ? Math.floor(maxChars) : 500;
  if (cap > 0 && out.length > cap) {
    const keep = Math.max(0, cap - 24);
    const head = out.slice(0, keep);
    out = `${head}…[+${out.length - head.length} chars]`;
  }
  return out;
}
function trimTrailingSlash(p2) {
  if (p2.length > 1 && p2.endsWith("/")) return p2.replace(/\/+$/, "") || "/";
  return p2;
}
function normalizePosix(p2) {
  let norm = path.posix.normalize(p2);
  if (norm.startsWith("//")) norm = "/" + norm.replace(/^\/+/, "");
  return trimTrailingSlash(norm);
}
function assertInsideRoot(root, candidate) {
  const reject = (why) => {
    throw new RemoteError(
      "PATH_OUTSIDE_ROOT",
      `remote path rejected: ${why}`,
      "every remote path must resolve inside the project root"
    );
  };
  if (typeof root !== "string" || root.length === 0) reject("project root is empty");
  if (root.includes("\0")) reject("NUL byte in project root");
  if (typeof candidate !== "string" || candidate.length === 0) reject("empty path");
  if (candidate.includes("\0")) reject("NUL byte in path");
  if (!path.posix.isAbsolute(root)) reject(`project root is not absolute: ${root}`);
  const normRoot = normalizePosix(root);
  const raw = path.posix.isAbsolute(candidate) ? candidate : path.posix.join(normRoot, candidate);
  const norm = normalizePosix(raw);
  const prefix = normRoot === "/" ? "/" : normRoot + "/";
  if (norm !== normRoot && !norm.startsWith(prefix)) {
    reject(`"${candidate}" resolves to "${norm}", outside root "${normRoot}"`);
  }
  return norm;
}

// src/audit/index.ts
function createAuditLog(stateDir, enabled) {
  const file = path2.join(stateDir, "audit.jsonl");
  let chain = Promise.resolve();
  return {
    append(entry) {
      if (!enabled) return Promise.resolve();
      const record = { ...entry };
      if (typeof record.ts !== "string" || record.ts === "") {
        record.ts = (/* @__PURE__ */ new Date()).toISOString();
      }
      if (typeof record.command === "string") {
        record.command = redactCommand(record.command);
      }
      const line = `${JSON.stringify(record)}
`;
      const write = async () => {
        await fs.mkdir(stateDir, { recursive: true, mode: 448 });
        await fs.appendFile(file, line, { encoding: "utf8", mode: 384 });
      };
      const result = chain.then(write);
      chain = result.then(
        () => void 0,
        () => void 0
      );
      return result;
    }
  };
}

// src/config/index.ts
import fs2 from "node:fs/promises";
import os from "node:os";
import path3 from "node:path";
var HARD_MAX_OUTPUT_CHARS = 9e3;
var DEFAULT_MAX_OUTPUT_CHARS = 8e3;
var DEFAULT_CONNECT_TIMEOUT_SEC = 10;
var DEFAULT_CONTROL_PERSIST_SEC = 60;
var DEFAULT_REMOTE_STATE_DIR = "~/.cache/agy-remote";
var JOB_RUNNERS = ["auto", "tmux", "nohup"];
function resolveStateDir(workspacePath, env) {
  const override = env?.AGY_REMOTE_STATE_DIR;
  if (typeof override === "string" && override.trim() !== "") {
    return path3.resolve(override);
  }
  return path3.resolve(workspacePath, ".agents", "agy-remote");
}
function defaultConfig() {
  return {
    version: 1,
    hosts: {},
    projects: {},
    maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
    connectTimeoutSec: DEFAULT_CONNECT_TIMEOUT_SEC,
    controlPersistSec: DEFAULT_CONTROL_PERSIST_SEC,
    remoteStateDir: DEFAULT_REMOTE_STATE_DIR,
    audit: true
  };
}
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function invalid(field, message) {
  return new RemoteError(
    "CONFIG_INVALID",
    `config.${field}: ${message}`,
    "fix the field in <stateDir>/config.json (or delete the file and re-run remote_connect)"
  );
}
function requireString(value, field, what) {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(field, `${what} must be a non-empty string`);
  }
  return value;
}
function validateHostRef(value, field) {
  if (!isPlainObject(value)) throw invalid(field, "must be an object");
  const ref = { host: requireString(value.host, `${field}.host`, "host") };
  if (/\s/.test(ref.host)) throw invalid(`${field}.host`, "must not contain whitespace");
  if (value.user !== void 0) {
    ref.user = requireString(value.user, `${field}.user`, "user");
    if (/\s/.test(ref.user)) throw invalid(`${field}.user`, "must not contain whitespace");
  }
  if (value.port !== void 0) {
    if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
      throw invalid(`${field}.port`, "must be an integer between 1 and 65535");
    }
    ref.port = value.port;
  }
  if (value.identityFile !== void 0) {
    ref.identityFile = requireString(value.identityFile, `${field}.identityFile`, "identityFile");
  }
  if (value.sshOptions !== void 0) {
    if (!Array.isArray(value.sshOptions)) throw invalid(`${field}.sshOptions`, "must be an array of strings");
    ref.sshOptions = value.sshOptions.map(
      (opt, i) => requireString(opt, `${field}.sshOptions[${i}]`, "ssh option")
    );
  }
  return ref;
}
function validateProject(value, field) {
  if (!isPlainObject(value)) throw invalid(field, "must be an object");
  const mapping = {
    host: requireString(value.host, `${field}.host`, "host"),
    root: requireString(value.root, `${field}.root`, "root")
  };
  if (/\s/.test(mapping.host)) throw invalid(`${field}.host`, "must not contain whitespace");
  if (!path3.posix.isAbsolute(mapping.root)) {
    throw invalid(`${field}.root`, "must be an absolute remote path");
  }
  if (mapping.root.includes("\0")) throw invalid(`${field}.root`, "must not contain a NUL byte");
  if (value.readOnly !== void 0) {
    if (typeof value.readOnly !== "boolean") throw invalid(`${field}.readOnly`, "must be a boolean");
    mapping.readOnly = value.readOnly;
  }
  if (value.shell !== void 0) {
    mapping.shell = requireString(value.shell, `${field}.shell`, "shell");
    if (/\s/.test(mapping.shell)) throw invalid(`${field}.shell`, "must not contain whitespace");
  }
  if (value.jobRunner !== void 0) {
    if (typeof value.jobRunner !== "string" || !JOB_RUNNERS.includes(value.jobRunner)) {
      throw invalid(`${field}.jobRunner`, 'must be one of "auto" | "tmux" | "nohup"');
    }
    mapping.jobRunner = value.jobRunner;
  }
  if (value.denyExec !== void 0) {
    if (typeof value.denyExec !== "boolean") throw invalid(`${field}.denyExec`, "must be a boolean");
    mapping.denyExec = value.denyExec;
  }
  return mapping;
}
function validateConfig(value) {
  if (!isPlainObject(value)) throw invalid("$", "must be a JSON object");
  if (value.version !== 1) throw invalid("version", "must be 1");
  const config = defaultConfig();
  if (value.defaultHost !== void 0) {
    config.defaultHost = requireString(value.defaultHost, "defaultHost", "defaultHost");
  }
  if (value.hosts !== void 0) {
    if (!isPlainObject(value.hosts)) throw invalid("hosts", "must be an object keyed by host alias");
    for (const [key, raw] of Object.entries(value.hosts)) {
      if (key.trim() === "") throw invalid("hosts", "host alias must not be empty");
      config.hosts[key] = validateHostRef(raw, `hosts.${key}`);
    }
  }
  if (value.projects !== void 0) {
    if (!isPlainObject(value.projects)) {
      throw invalid("projects", 'must be an object keyed by workspace path or "default"');
    }
    for (const [key, raw] of Object.entries(value.projects)) {
      if (key.trim() === "") throw invalid("projects", "project key must not be empty");
      config.projects[key] = validateProject(raw, `projects.${JSON.stringify(key)}`);
    }
  }
  if (value.allowHosts !== void 0) {
    if (!Array.isArray(value.allowHosts)) throw invalid("allowHosts", "must be an array of host names");
    config.allowHosts = value.allowHosts.map(
      (entry, i) => requireString(entry, `allowHosts[${i}]`, "host name")
    );
  }
  if (value.maxOutputChars !== void 0) {
    const n = value.maxOutputChars;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
      throw invalid("maxOutputChars", "must be a positive integer");
    }
    if (n > HARD_MAX_OUTPUT_CHARS) {
      throw invalid("maxOutputChars", `must not exceed ${HARD_MAX_OUTPUT_CHARS} (host truncates at 10240)`);
    }
    config.maxOutputChars = n;
  }
  if (value.connectTimeoutSec !== void 0) {
    const n = value.connectTimeoutSec;
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
      throw invalid("connectTimeoutSec", "must be a positive number of seconds");
    }
    config.connectTimeoutSec = n;
  }
  if (value.controlPersistSec !== void 0) {
    const n = value.controlPersistSec;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
      throw invalid("controlPersistSec", "must be a non-negative number of seconds");
    }
    config.controlPersistSec = n;
  }
  if (value.remoteStateDir !== void 0) {
    const dir = requireString(value.remoteStateDir, "remoteStateDir", "remoteStateDir");
    if (dir.includes("\0")) throw invalid("remoteStateDir", "must not contain a NUL byte");
    config.remoteStateDir = dir;
  }
  if (value.audit !== void 0) {
    if (typeof value.audit !== "boolean") throw invalid("audit", "must be a boolean");
    config.audit = value.audit;
  }
  if (value.guard !== void 0) {
    if (!isPlainObject(value.guard)) throw invalid("guard", "must be an object");
    const guard = {};
    const rawMode = value.guard.mode;
    if (rawMode !== void 0) {
      if (rawMode !== "off" && rawMode !== "deny" && rawMode !== "ask") {
        throw invalid("guard.mode", 'must be one of "off" | "deny" | "ask"');
      }
      guard.mode = rawMode;
    }
    const rawAllowAgyFast = value.guard.allowAgyFast;
    if (rawAllowAgyFast !== void 0) {
      if (typeof rawAllowAgyFast !== "boolean") {
        throw invalid("guard.allowAgyFast", "must be a boolean");
      }
      guard.allowAgyFast = rawAllowAgyFast;
    }
    const rawPrefixes = value.guard.allowReadPrefixes;
    if (rawPrefixes !== void 0) {
      if (!Array.isArray(rawPrefixes)) {
        throw invalid("guard.allowReadPrefixes", "must be an array of absolute path prefixes");
      }
      guard.allowReadPrefixes = rawPrefixes.map((entry, i) => {
        const prefix = requireString(entry, `guard.allowReadPrefixes[${i}]`, "path prefix");
        if (!path3.posix.isAbsolute(prefix)) {
          throw invalid(`guard.allowReadPrefixes[${i}]`, "must be an absolute path");
        }
        return prefix;
      });
    }
    config.guard = guard;
  }
  return config;
}
async function loadConfig(stateDir) {
  const file = path3.join(stateDir, "config.json");
  let raw;
  try {
    raw = await fs2.readFile(file, "utf8");
  } catch (err) {
    const code = err.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new RemoteError(
        "CONFIG_MISSING",
        `no configuration at ${file}`,
        "run remote_connect for this workspace to create it"
      );
    }
    throw new RemoteError(
      "CONFIG_INVALID",
      `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      "check permissions on the state directory"
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw invalid("$", `not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  return validateConfig(parsed);
}
async function saveConfig(stateDir, config) {
  await fs2.mkdir(stateDir, { recursive: true, mode: 448 });
  const file = path3.join(stateDir, "config.json");
  const tmp = `${file}.tmp-${process.pid}`;
  const body = `${JSON.stringify(config, null, 2)}
`;
  await fs2.writeFile(tmp, body, { encoding: "utf8", mode: 384 });
  await fs2.rename(tmp, file);
}
function resolveProject(config, workspacePath) {
  const projects = config.projects ?? {};
  for (const key of [workspacePath, path3.resolve(workspacePath)]) {
    const mapping = projects[key];
    if (mapping) return mapping;
  }
  const fallback = projects["default"];
  if (fallback) return fallback;
  throw new RemoteError(
    "PROJECT_UNMAPPED",
    `no project mapping for workspace ${workspacePath}`,
    'run remote_connect for this workspace, or add a "default" entry to config.projects'
  );
}
async function listSshConfigHosts(sshConfigPath) {
  const file = sshConfigPath ?? path3.join(os.homedir(), ".ssh", "config");
  let text;
  try {
    text = await fs2.readFile(file, "utf8");
  } catch {
    return [];
  }
  const hosts = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^\s*host\s+(.+)$/i.exec(rawLine);
    if (!match) continue;
    const rest = match[1] ?? "";
    for (const token of rest.split(/\s+/)) {
      if (token === "") continue;
      if (/[*?!'"]/.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      hosts.push(token);
    }
  }
  return hosts;
}
function isHostAllowed(host, config, sshConfigHosts) {
  if (typeof host !== "string") return false;
  const name = host.trim();
  if (name === "" || /[\s*?!]/.test(name)) return false;
  const declared = new Set(sshConfigHosts);
  for (const [alias, ref] of Object.entries(config.hosts ?? {})) {
    declared.add(alias);
    if (ref && typeof ref.host === "string" && ref.host !== "") declared.add(ref.host);
  }
  if (!declared.has(name)) return false;
  if (config.allowHosts !== void 0) {
    if (!config.allowHosts.includes(name)) return false;
  }
  return true;
}

// src/fs/edit.ts
import crypto from "node:crypto";

// src/fs/script.ts
var LF = String.fromCharCode(10);
var CR = String.fromCharCode(13);
var NUL = String.fromCharCode(0);
var BS = String.fromCharCode(92);
var NL = BS + "n";
var HARD_MAX_BYTES = 5 * 1024 * 1024;
var MAX_STAGE_TOTAL_BYTES = 16 * 1024 * 1024;
var MAX_READ_BATCH_BYTES = 16 * 1024 * 1024;
var SEARCH_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
var DEFAULT_SEARCH_MAX_RESULTS = 200;
var HARD_SEARCH_MAX_RESULTS = 1e3;
var MAX_HIT_TEXT_CHARS = 500;
var VERIFY_OUTPUT_TAIL_CHARS = 2e3;
var FS_OUTSIDE_SENTINEL = "__AGY_FS_OUTSIDE_ROOT__";
var FS_ROOT_MISSING_SENTINEL = "__AGY_FS_ROOT_MISSING__";
function decodeLine(name, value) {
  return name + `="$(printf "%s" '` + toBase64(value) + `' | base64 -d)"`;
}
function p(fmt, ...args) {
  const rest = args.length > 0 ? " " + args.join(" ") : "";
  return 'printf "' + fmt + NL + '"' + rest;
}
function buildFsRootGuard(root) {
  return [
    decodeLine("ROOT", root),
    'RP="$(cd -- "$ROOT" 2>/dev/null && pwd -P)" || { echo "' + FS_ROOT_MISSING_SENTINEL + '" >&2; exit 126; }',
    'if [ "$RP" = "/" ]; then RP=""; fi',
    "resolve_inside() {",
    '  CAND="$(realpath -m -- "$1" 2>/dev/null || realpath -- "$1" 2>/dev/null || true)"',
    '  if [ -z "$CAND" ]; then',
    '    P="$1"; case "$P" in /*) ;; *) P="$(pwd)/$P" ;; esac',
    "    N=0",
    '    while [ -L "$P" ]; do',
    '      N=$((N+1)); if [ "$N" -gt 40 ]; then CAND=""; break; fi',
    '      T="$(readlink -- "$P" 2>/dev/null)" || { CAND=""; break; }',
    '      case "$T" in /*) P="$T" ;; *) P="$(dirname -- "$P")/$T" ;; esac',
    "    done",
    '    D="$(dirname -- "$P")"; B="$(basename -- "$P")"',
    '    if [ -d "$D" ]; then CAND="$(cd -- "$D" 2>/dev/null && pwd -P)/$B"; else CAND=""; fi',
    "  fi",
    '  if [ -z "$CAND" ]; then echo "' + FS_OUTSIDE_SENTINEL + '" >&2; exit 127; fi',
    '  case "$CAND" in',
    '    "$RP"/*|"$RP") ;;',
    '    *) echo "' + FS_OUTSIDE_SENTINEL + '" >&2; exit 127 ;;',
    "  esac",
    "}"
  ];
}
function contentAppendLines(targetVar, data, onFail) {
  const lines = [];
  lines.push('if ! : > "$' + targetVar + '"; then ' + onFail + "; fi");
  const chunkSize = 48 * 1024;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const chunk = data.subarray(offset, Math.min(data.length, offset + chunkSize));
    const b64 = chunk.toString("base64");
    lines.push(`printf "%s" '` + b64 + `' | base64 -d >> "$` + targetVar + '" || ' + onFail);
  }
  return lines;
}
function parseTagged(stdout, tag) {
  const prefix = tag + " ";
  const lines = stdout.split(LF);
  for (const raw of lines) {
    const line = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (line === tag) return "";
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return void 0;
}
function tailText(text, max = 300) {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}
async function runFsExec(ctx, transport, script, what, opts) {
  const execOpts = { cwd: ctx.project.root };
  if (opts?.timeoutSec !== void 0) execOpts.timeoutSec = opts.timeoutSec;
  const run = await transport.exec(script, execOpts);
  if (run.timedOut) {
    throw new RemoteError("TIMEOUT", what + " timed out", "the remote host did not answer in time");
  }
  if (run.truncated === true) {
    throw new RemoteError(
      "INTERNAL",
      what + " returned more output than the 8 MiB buffer cap; the file layer refuses to parse a partial result",
      "read the file in smaller chunks (ranges / maxBytesPerFile), or narrow the search"
    );
  }
  if (run.exitCode === 127 && hasExactLine(run.stderr, FS_OUTSIDE_SENTINEL)) {
    throw new RemoteError(
      "PATH_OUTSIDE_ROOT",
      'remote path resolved outside the project root "' + ctx.project.root + '"',
      "the remote check uses realpath, so symlinks cannot escape the root"
    );
  }
  if (run.exitCode === 126 && hasExactLine(run.stderr, FS_ROOT_MISSING_SENTINEL)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      'remote root "' + ctx.project.root + '" does not exist or cannot be entered'
    );
  }
  return run;
}
function hasExactLine(stderr, sentinel) {
  for (const raw of stderr.split(LF)) {
    const line = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (line === sentinel) return true;
  }
  return false;
}

// src/fs/diff.ts
var BS2 = String.fromCharCode(92);
var CONTEXT = 3;
function splitLinesKeepEnd(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}
function myersDiff(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ type: "insert", line }));
  if (m === 0) return a.map((line) => ({ type: "delete", line }));
  const max = n + m;
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace = [];
  let foundD = -1;
  const dLimit = Math.min(max, 4096);
  for (let d = 0; d <= dLimit; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x2;
      if (k === -d || k !== d && v[offset + k - 1] < v[offset + k + 1]) {
        x2 = v[offset + k + 1];
      } else {
        x2 = v[offset + k - 1] + 1;
      }
      let y2 = x2 - k;
      while (x2 < n && y2 < m && a[x2] === b[y2]) {
        x2 += 1;
        y2 += 1;
      }
      v[offset + k] = x2;
      if (x2 >= n && y2 >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }
  if (foundD < 0) {
    const fallback = [];
    for (const line of a) fallback.push({ type: "delete", line });
    for (const line of b) fallback.push({ type: "insert", line });
    return fallback;
  }
  const reversed = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || k !== d && prev[offset + k - 1] < prev[offset + k + 1]) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      reversed.push({ type: "equal", line: a[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      reversed.push({ type: "insert", line: b[y - 1] });
    } else {
      reversed.push({ type: "delete", line: a[x - 1] });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    reversed.push({ type: "equal", line: a[x - 1] });
    x -= 1;
    y -= 1;
  }
  while (x > 0) {
    reversed.push({ type: "delete", line: a[x - 1] });
    x -= 1;
  }
  while (y > 0) {
    reversed.push({ type: "insert", line: b[y - 1] });
    y -= 1;
  }
  reversed.reverse();
  return reversed;
}
function diffLines(a, b) {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1;
  }
  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const ops = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ type: "equal", line: a[i] });
  for (const op of myersDiff(aMid, bMid)) ops.push(op);
  for (let i = a.length - suffix; i < a.length; i += 1) ops.push({ type: "equal", line: a[i] });
  return ops;
}
function rangeHeader(start, count) {
  return count === 1 ? String(start) : String(start) + "," + String(count);
}
function renderLine(prefix, line) {
  if (line.endsWith(LF)) return prefix + line;
  return prefix + line + LF + BS2 + " No newline at end of file" + LF;
}
function unifiedDiff(before, after, headerPath) {
  const a = before === null ? [] : splitLinesKeepEnd(before.toString("utf8"));
  const b = splitLinesKeepEnd(after.toString("utf8"));
  const ops = diffLines(a, b);
  const hasChange = ops.some((op) => op.type !== "equal");
  let out = "--- " + (before === null ? "/dev/null" : headerPath) + LF + "+++ " + headerPath + LF;
  if (!hasChange) return "";
  const groups = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === "equal") {
      idx += 1;
      continue;
    }
    const first = idx;
    let last = idx;
    idx += 1;
    while (idx < ops.length) {
      if (ops[idx].type !== "equal") {
        last = idx;
        idx += 1;
        continue;
      }
      const eqStart = idx;
      while (idx < ops.length && ops[idx].type === "equal") idx += 1;
      if (idx < ops.length && idx - eqStart <= CONTEXT * 2) continue;
      break;
    }
    groups.push({ first, last });
  }
  const oldAt = [];
  const newAt = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    oldAt.push(oldLine);
    newAt.push(newLine);
    if (op.type === "equal") {
      oldLine += 1;
      newLine += 1;
    } else if (op.type === "delete") {
      oldLine += 1;
    } else {
      newLine += 1;
    }
  }
  for (const group of groups) {
    const cs = Math.max(0, group.first - CONTEXT);
    const ce = Math.min(ops.length - 1, group.last + CONTEXT);
    let oldCount = 0;
    let newCount = 0;
    for (let j = cs; j <= ce; j += 1) {
      const t = ops[j].type;
      if (t !== "insert") oldCount += 1;
      if (t !== "delete") newCount += 1;
    }
    let oldStart = oldAt[cs];
    let newStart = newAt[cs];
    if (oldCount === 0) oldStart = Math.max(0, oldStart - 1);
    if (newCount === 0) newStart = Math.max(0, newStart - 1);
    out += "@@ -" + rangeHeader(oldStart, oldCount) + " +" + rangeHeader(newStart, newCount) + " @@" + LF;
    for (let j = cs; j <= ce; j += 1) {
      const op = ops[j];
      const prefix = op.type === "equal" ? " " : op.type === "delete" ? "-" : "+";
      out += renderLine(prefix, op.line);
    }
  }
  return out;
}

// src/fs/hunks.ts
function computeLineSpans(buf) {
  const spans = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 10) {
      spans.push({ start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start < buf.length) spans.push({ start, end: buf.length });
  return spans;
}
function regionFor(buf, startLine, endLine) {
  const spans = computeLineSpans(buf);
  if (spans.length === 0) return { start: buf.length, end: buf.length };
  const first = startLine ?? 1;
  const last = endLine ?? spans.length;
  if (first > spans.length) return { start: buf.length, end: buf.length };
  const clampedLast = last > spans.length ? spans.length : last;
  if (clampedLast < first) return { start: buf.length, end: buf.length };
  const s = spans[first - 1];
  const e = spans[clampedLast - 1];
  return { start: s.start, end: e.end };
}
function findPositions(buf, needle, start, end) {
  const positions = [];
  if (needle.length === 0 || end <= start) return positions;
  const region = buf.subarray(start, end);
  let from = 0;
  for (; ; ) {
    const idx = region.indexOf(needle, from);
    if (idx < 0) break;
    positions.push(start + idx);
    from = idx + needle.length;
  }
  return positions;
}
function replacePositions(buf, positions, needleLen, replacement) {
  const parts = [];
  let cursor = 0;
  for (const pos of positions) {
    parts.push(buf.subarray(cursor, pos));
    parts.push(replacement);
    cursor = pos + needleLen;
  }
  parts.push(buf.subarray(cursor));
  return Buffer.concat(parts);
}
function validLine(value) {
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return void 0;
  return value;
}
function applyHunks(original, hunks) {
  if (!Array.isArray(hunks) || hunks.length === 0) {
    return { ok: false, error: "hunks must be a non-empty array" };
  }
  let current = original;
  for (let i = 0; i < hunks.length; i += 1) {
    const hunk = hunks[i];
    const prefix = "hunk " + (i + 1) + ": ";
    if (hunk === null || typeof hunk !== "object") {
      return { ok: false, error: prefix + "hunk must be an object" };
    }
    if (typeof hunk.target !== "string" || hunk.target.length === 0) {
      return { ok: false, error: prefix + "target must be a non-empty string" };
    }
    if (typeof hunk.replacement !== "string") {
      return { ok: false, error: prefix + "replacement must be a string" };
    }
    const startLine = validLine(hunk.startLine);
    const endLine = validLine(hunk.endLine);
    if (hunk.startLine !== void 0 && startLine === void 0 || hunk.endLine !== void 0 && endLine === void 0) {
      return { ok: false, error: prefix + "startLine/endLine must be integers >= 1" };
    }
    if (startLine !== void 0 && endLine !== void 0 && startLine > endLine) {
      return { ok: false, error: prefix + "startLine " + startLine + " is greater than endLine " + endLine };
    }
    const target = Buffer.from(hunk.target, "utf8");
    const replacement = Buffer.from(hunk.replacement, "utf8");
    const constrained = startLine !== void 0 || endLine !== void 0;
    const region = constrained ? regionFor(current, startLine, endLine) : { start: 0, end: current.length };
    const positions = findPositions(current, target, region.start, region.end);
    if (positions.length === 0) {
      const where = constrained ? " in lines " + (startLine ?? 1) + "-" + (endLine ?? "EOF") : "";
      return { ok: false, error: prefix + "target not found" + where };
    }
    if (positions.length > 1 && hunk.replaceAll !== true) {
      return {
        ok: false,
        error: prefix + "target is ambiguous (" + positions.length + " matches); pass startLine/endLine to narrow the range or replaceAll:true"
      };
    }
    const chosen = hunk.replaceAll === true ? positions : [positions[0]];
    current = replacePositions(current, chosen, target.length, replacement);
  }
  return { ok: true, output: current, applied: hunks.length };
}

// src/fs/paths.ts
import path4 from "node:path";
function normalizeRemotePath(root, candidate, label = "path") {
  if (typeof candidate !== "string") {
    throw new RemoteError("INVALID_ARGUMENT", label + " must be a string");
  }
  return assertInsideRoot(root, candidate);
}
function validateMode(mode) {
  if (typeof mode !== "string" || !/^[0-7]{3,4}$/.test(mode)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      '"mode" must be a 3-4 digit octal string, got ' + JSON.stringify(mode),
      'Pass an octal mode such as "644" or "0755".'
    );
  }
  return mode;
}
function normalizeMode(mode) {
  if (!/^[0-7]+$/.test(mode)) return mode;
  let out = mode;
  while (out.length > 1 && out.startsWith("0")) out = out.slice(1);
  return out;
}
function utcCompactTimestamp(date = /* @__PURE__ */ new Date()) {
  const iso = date.toISOString();
  const base = iso.slice(0, 19);
  return base.replace(/-/g, "").replace(/:/g, "") + "Z";
}
function backupPathFor(remotePath, timestamp) {
  return remotePath + ".agy-remote-bak-" + timestamp;
}
function tmpDirFor(remoteStateDir, nonce) {
  const base = remoteStateDir.replace(/\/+$/, "");
  return path4.posix.join(base === "" ? "/" : base, "tmp", nonce);
}

// src/fs/edit.ts
function describeError(err) {
  if (err instanceof RemoteError) return "[" + err.code + "] " + err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
function clipTail(text, max) {
  return text.length > max ? text.slice(-max) : text;
}
function buildProbeScript(root, path10) {
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("P", path10));
  lines.push('resolve_inside "$P"');
  lines.push('CAND_PATH="$CAND"');
  lines.push(p("__AGY_EDIT_CAND__ %s", '"$(printf "%s" "$CAND_PATH" | base64 | tr -d "' + NL + '")"'));
  lines.push('DIR="$(dirname -- "$CAND_PATH")"');
  lines.push('if [ -d "$DIR" ]; then ' + p("__AGY_EDIT_PARENT__ 1") + "; else " + p("__AGY_EDIT_PARENT__ 0") + "; fi");
  lines.push('if [ -L "$P" ]; then ' + p("__AGY_EDIT_LINK__ 1") + "; else " + p("__AGY_EDIT_LINK__ 0") + "; fi");
  lines.push('if [ -d "$CAND_PATH" ]; then ' + p("__AGY_EDIT_STATUS__ dir") + "; exit 0; fi");
  lines.push('if [ -e "$CAND_PATH" ]; then');
  lines.push('  if [ ! -f "$CAND_PATH" ]; then ' + p("__AGY_EDIT_STATUS__ notfile") + "; exit 0; fi");
  lines.push('  if [ ! -r "$CAND_PATH" ]; then ' + p("__AGY_EDIT_STATUS__ unreadable") + "; exit 0; fi");
  lines.push('  SIZE="$(wc -c < "$CAND_PATH" 2>/dev/null | tr -d "[:space:]")"');
  lines.push('  if [ -z "$SIZE" ]; then ' + p("__AGY_EDIT_STATUS__ readerr") + "; exit 0; fi");
  lines.push('  if [ "$SIZE" -gt ' + String(HARD_MAX_BYTES) + " ]; then");
  lines.push("    " + p("__AGY_EDIT_STATUS__ toolarge"));
  lines.push("    " + p("__AGY_EDIT_SIZE__ %s", '"$SIZE"'));
  lines.push("    exit 0");
  lines.push("  fi");
  lines.push('  RAW="$(base64 < "$CAND_PATH" 2>/dev/null)"; RC=$?');
  lines.push('  if [ "$RC" != "0" ]; then ' + p("__AGY_EDIT_STATUS__ readerr") + "; exit 0; fi");
  lines.push("  " + p("__AGY_EDIT_STATUS__ ok"));
  lines.push("  " + p("__AGY_EDIT_SIZE__ %s", '"$SIZE"'));
  lines.push('  printf "__AGY_EDIT_DATA__ "');
  lines.push('  printf "%s" "$RAW" | tr -d "' + NL + '"');
  lines.push("  " + p(""));
  lines.push("  exit 0");
  lines.push("fi");
  lines.push(p("__AGY_EDIT_STATUS__ missing"));
  return lines.join(LF) + LF;
}
async function probeFile(ctx, transport, path10) {
  const script = buildProbeScript(ctx.project.root, path10);
  const run = await runFsExec(ctx, transport, script, "edit probe " + path10);
  const statusRaw = parseTagged(run.stdout, "__AGY_EDIT_STATUS__");
  if (statusRaw === void 0) {
    throw new RemoteError(
      "INTERNAL",
      "edit probe failed for " + path10 + ": " + tailText(run.stderr || "no status returned")
    );
  }
  let status = "missing";
  if (statusRaw === "ok" || statusRaw === "dir" || statusRaw === "notfile" || statusRaw === "unreadable" || statusRaw === "toolarge" || statusRaw === "readerr") {
    status = statusRaw;
  }
  const canonicalB64 = parseTagged(run.stdout, "__AGY_EDIT_CAND__") ?? "";
  const canonical = Buffer.from(canonicalB64, "base64").toString("utf8");
  if (canonical === "") {
    throw new RemoteError("INTERNAL", "edit probe returned no canonical path for " + path10);
  }
  const dataB64 = parseTagged(run.stdout, "__AGY_EDIT_DATA__") ?? "";
  return {
    status,
    canonical,
    parentExists: parseTagged(run.stdout, "__AGY_EDIT_PARENT__") === "1",
    link: parseTagged(run.stdout, "__AGY_EDIT_LINK__") === "1",
    data: Buffer.from(dataB64, "base64"),
    size: parseTagged(run.stdout, "__AGY_EDIT_SIZE__") ?? "",
    stderr: tailText(run.stderr)
  };
}
function buildStageScript(root, tmpDir, files) {
  const fail = '{ echo "__AGY_EDIT_STAGE_FAIL__" >&2; exit 1; }';
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("TMPDIR", tmpDir));
  lines.push('if ! mkdir -p -m 700 -- "$TMPDIR"; then echo "__AGY_EDIT_STAGE_FAIL__" >&2; exit 1; fi');
  lines.push('if [ -L "$TMPDIR" ]; then echo "__AGY_EDIT_STAGE_FAIL__" >&2; exit 1; fi');
  for (const file of files) {
    lines.push(decodeLine("S", file.stagedPath));
    lines.push(...contentAppendLines("S", file.data, fail));
  }
  lines.push(p("__AGY_EDIT_STAGE__ ok"));
  return lines.join(LF) + LF;
}
function buildAtomicCommitScript(root, tmpDir, items) {
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("TMPDIR", tmpDir));
  lines.push("STATUS=0");
  lines.push('FAILED=""');
  items.forEach((item, index) => {
    const k = String(index + 1);
    lines.push(decodeLine("T_" + k, item.target));
    lines.push(decodeLine("S_" + k, item.stagedPath));
    lines.push(decodeLine("B_" + k, item.backupPath));
    lines.push("HAD_" + k + "=0");
    lines.push("MOVED_" + k + "=0");
    lines.push('if [ "$STATUS" = "0" ]; then');
    if (item.created) {
      lines.push('  if [ -e "$T_' + k + '" ] || [ -L "$T_' + k + '" ]; then STATUS=1; FAILED="' + k + '"; else');
      lines.push(
        '    if mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then MOVED_' + k + '=1; else STATUS=1; FAILED="' + k + '"; fi'
      );
      lines.push("  fi");
    } else {
      lines.push('  if [ ! -e "$T_' + k + '" ]; then STATUS=1; FAILED="' + k + '"; else');
      lines.push(
        '    if cp -p -- "$T_' + k + '" "$B_' + k + '" 2>/dev/null; then HAD_' + k + '=1; else STATUS=1; FAILED="' + k + '"; fi'
      );
      lines.push('    if [ "$STATUS" = "0" ]; then');
      lines.push('      chmod --reference="$B_' + k + '" "$S_' + k + '" 2>/dev/null || true');
      lines.push(
        '      if mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then MOVED_' + k + '=1; else STATUS=1; FAILED="' + k + '"; fi'
      );
      lines.push("    fi");
      lines.push("  fi");
    }
    lines.push("fi");
  });
  lines.push('if [ "$STATUS" = "0" ]; then');
  items.forEach((_item, index) => {
    lines.push('  rm -f -- "$B_' + String(index + 1) + '" 2>/dev/null || true');
  });
  lines.push('  rm -rf -- "$TMPDIR" 2>/dev/null || true');
  lines.push("  " + p("__AGY_EDIT_RESULT__ ok"));
  lines.push("  exit 0");
  lines.push("fi");
  lines.push("ROLLBACK_FAILED=0");
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const k = String(i + 1);
    lines.push('if [ "$MOVED_' + k + '" = "1" ]; then');
    lines.push(
      '  if [ "$HAD_' + k + '" = "1" ]; then mv -f -- "$B_' + k + '" "$T_' + k + '" 2>/dev/null || ROLLBACK_FAILED=1; else rm -f -- "$T_' + k + '" 2>/dev/null || ROLLBACK_FAILED=1; fi'
    );
    lines.push(
      'elif [ "$HAD_' + k + '" = "1" ]; then rm -f -- "$B_' + k + '" 2>/dev/null || true'
    );
    lines.push("fi");
  }
  lines.push('rm -rf -- "$TMPDIR" 2>/dev/null || true');
  lines.push(p("__AGY_EDIT_RESULT__ failed %s", '"$FAILED"'));
  lines.push(p("__AGY_EDIT_ROLLBACK__ %s", '"$ROLLBACK_FAILED"'));
  return lines.join(LF) + LF;
}
function buildBestEffortCommitScript(root, tmpDir, items) {
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("TMPDIR", tmpDir));
  items.forEach((item, index) => {
    const k = String(index + 1);
    lines.push(decodeLine("T_" + k, item.target));
    lines.push(decodeLine("S_" + k, item.stagedPath));
    lines.push(decodeLine("B_" + k, item.backupPath));
    lines.push("OK_" + k + "=1");
    lines.push("HAD_" + k + "=0");
    if (item.created) {
      lines.push('if [ -e "$T_' + k + '" ] || [ -L "$T_' + k + '" ]; then OK_' + k + "=0; else");
      lines.push('  if ! mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then OK_' + k + "=0; fi");
      lines.push("fi");
    } else {
      lines.push('if [ ! -e "$T_' + k + '" ]; then OK_' + k + "=0; else");
      lines.push(
        '  if cp -p -- "$T_' + k + '" "$B_' + k + '" 2>/dev/null; then HAD_' + k + "=1; else OK_" + k + "=0; fi"
      );
      lines.push('  if [ "$OK_' + k + '" = "1" ]; then');
      lines.push('    chmod --reference="$B_' + k + '" "$S_' + k + '" 2>/dev/null || true');
      lines.push('    if ! mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then OK_' + k + "=0; fi");
      lines.push("  fi");
      lines.push(
        '  if [ "$OK_' + k + '" = "1" ] || [ "$HAD_' + k + '" = "1" ]; then rm -f -- "$B_' + k + '" 2>/dev/null || true; fi'
      );
      lines.push("fi");
    }
    lines.push(
      'if [ "$OK_' + k + '" = "1" ]; then ' + p("__AGY_EDIT_ITEM__ " + k + " ok") + "; else " + p("__AGY_EDIT_ITEM__ " + k + " fail") + "; fi"
    );
  });
  lines.push('rm -rf -- "$TMPDIR" 2>/dev/null || true');
  return lines.join(LF) + LF;
}
async function cleanupTmp(ctx, transport, tmpDir) {
  try {
    const script = [
      ...buildFsRootGuard(ctx.project.root),
      decodeLine("TMPDIR", tmpDir),
      'rm -rf -- "$TMPDIR" 2>/dev/null || true',
      ""
    ].join(LF);
    await transport.exec(script, { cwd: ctx.project.root });
  } catch {
  }
}
function validateHunk(hunk, label) {
  if (hunk === null || typeof hunk !== "object") {
    throw new RemoteError("INVALID_ARGUMENT", label + " must be an object");
  }
  if (typeof hunk.target !== "string" || hunk.target.length === 0) {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "target" must be a non-empty string');
  }
  if (typeof hunk.replacement !== "string") {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "replacement" must be a string');
  }
  if (hunk.startLine !== void 0 && (!Number.isInteger(hunk.startLine) || hunk.startLine < 1)) {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "startLine" must be an integer >= 1');
  }
  if (hunk.endLine !== void 0 && (!Number.isInteger(hunk.endLine) || hunk.endLine < 1)) {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "endLine" must be an integer >= 1');
  }
  if (hunk.startLine !== void 0 && hunk.endLine !== void 0 && hunk.startLine > hunk.endLine) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      label + ": startLine " + hunk.startLine + " is greater than endLine " + hunk.endLine
    );
  }
  if (hunk.replaceAll !== void 0 && typeof hunk.replaceAll !== "boolean") {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "replaceAll" must be a boolean');
  }
}
function validateEditSpec(spec, index) {
  const label = "edits[" + index + "]";
  if (spec === null || typeof spec !== "object") {
    throw new RemoteError("INVALID_ARGUMENT", label + " must be an object");
  }
  if (typeof spec.path !== "string" || spec.path.trim() === "") {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "path" must be a non-empty string');
  }
  const hasCreate = spec.create !== void 0;
  const hasHunks = spec.hunks !== void 0;
  if (hasCreate && hasHunks) {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "create" and "hunks" are mutually exclusive');
  }
  if (!hasCreate && !hasHunks) {
    throw new RemoteError("INVALID_ARGUMENT", label + ': provide either "create" or "hunks"');
  }
  if (hasCreate) {
    if (typeof spec.create !== "string") {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "create" must be a string');
    }
    return;
  }
  if (!Array.isArray(spec.hunks) || spec.hunks.length === 0) {
    throw new RemoteError("INVALID_ARGUMENT", label + ': "hunks" must be a non-empty array');
  }
  spec.hunks.forEach((hunk, hunkIndex) => validateHunk(hunk, label + ".hunks[" + hunkIndex + "]"));
}
async function runEdit(ctx, transport, edits, opts) {
  const verifyCmd = opts?.verify;
  if (verifyCmd !== void 0) {
    if (typeof verifyCmd !== "string" || verifyCmd.trim() === "") {
      throw new RemoteError("INVALID_ARGUMENT", '"verify" must be a non-empty string');
    }
    if (verifyCmd.includes(String.fromCharCode(0))) {
      throw new RemoteError("INVALID_ARGUMENT", '"verify" must not contain a NUL byte');
    }
  }
  if (ctx.readOnly === true && verifyCmd !== void 0 && ctx.project.denyExec === true) {
    throw new RemoteError(
      "READ_ONLY",
      "command execution is refused: project is read-only and denyExec is enabled",
      "Re-run remote_connect with readOnly:false (or denyExec:false) to allow commands."
    );
  }
  if (ctx.readOnly === true) {
    throw new RemoteError(
      "READ_ONLY",
      "remote is read-only; remote_edit is refused",
      "Re-run remote_connect with readOnly:false to allow writes."
    );
  }
  if (!Array.isArray(edits)) {
    throw new RemoteError("INVALID_ARGUMENT", '"edits" must be an array');
  }
  const verifyTimeoutSec = opts?.verifyTimeoutSec;
  if (verifyTimeoutSec !== void 0 && (!Number.isInteger(verifyTimeoutSec) || verifyTimeoutSec < 1 || verifyTimeoutSec > 3600)) {
    throw new RemoteError("INVALID_ARGUMENT", '"verifyTimeoutSec" must be an integer between 1 and 3600');
  }
  edits.forEach((spec, index) => validateEditSpec(spec, index));
  const normalizedPaths = edits.map(
    (spec, index) => normalizeRemotePath(ctx.project.root, spec.path, "edits[" + index + "].path")
  );
  const seen = /* @__PURE__ */ new Set();
  for (const p2 of normalizedPaths) {
    if (seen.has(p2)) {
      throw new RemoteError("INVALID_ARGUMENT", "duplicate edit path: " + p2 + " (combine hunks for one file in a single edit)");
    }
    seen.add(p2);
  }
  const dryRun = opts?.dryRun === true;
  const bestEffort = opts?.bestEffort === true;
  const results = [];
  const plans = [];
  for (let i = 0; i < edits.length; i += 1) {
    const spec = edits[i];
    const normalized = normalizedPaths[i];
    const result = {
      path: normalized,
      applied: 0,
      created: false,
      diff: "",
      bytesBefore: 0,
      bytesAfter: 0
    };
    results.push(result);
    try {
      if (spec.create !== void 0) {
        const contentBuf = Buffer.from(spec.create, "utf8");
        if (contentBuf.length > HARD_MAX_BYTES) {
          result.error = "[INVALID_ARGUMENT] " + normalized + " (" + String(contentBuf.length) + " bytes) exceeds the 5 MB per-file limit (" + String(HARD_MAX_BYTES) + " bytes)";
          continue;
        }
        const probe = await probeFile(ctx, transport, normalized);
        if (probe.status !== "missing" || probe.link) {
          result.error = "[INVALID_ARGUMENT] file already exists: " + normalized;
          continue;
        }
        if (!probe.parentExists) {
          result.error = "[INVALID_ARGUMENT] parent directory does not exist for " + normalized;
          continue;
        }
        result.applied = 1;
        result.created = true;
        result.bytesBefore = 0;
        result.bytesAfter = contentBuf.length;
        result.diff = unifiedDiff(null, contentBuf, normalized);
        plans.push({ result, target: probe.canonical, created: true, buffer: contentBuf });
      } else {
        const probe = await probeFile(ctx, transport, normalized);
        if (probe.status === "missing") {
          result.error = "[INVALID_ARGUMENT] file not found: " + normalized;
          continue;
        }
        if (probe.status === "dir") {
          result.error = "[INVALID_ARGUMENT] " + normalized + " is a directory";
          continue;
        }
        if (probe.status === "notfile") {
          result.error = "[INVALID_ARGUMENT] " + normalized + " is not a regular file";
          continue;
        }
        if (probe.status === "unreadable") {
          result.error = "[INVALID_ARGUMENT] " + normalized + " is not readable (permission denied)";
          continue;
        }
        if (probe.status === "readerr") {
          result.error = "[INTERNAL] read failed for " + normalized + (probe.stderr !== "" ? ": " + probe.stderr : "");
          continue;
        }
        if (probe.status === "toolarge") {
          result.error = "[INVALID_ARGUMENT] " + normalized + " (" + (probe.size !== "" ? probe.size : "unknown size") + " bytes) exceeds the 5 MB per-file limit (" + String(HARD_MAX_BYTES) + " bytes)";
          continue;
        }
        const original = probe.data;
        result.bytesBefore = original.length;
        result.bytesAfter = original.length;
        const hunks = spec.hunks;
        const applied = applyHunks(original, hunks);
        if (!applied.ok) {
          result.error = "[INVALID_ARGUMENT] " + applied.error;
          continue;
        }
        if (applied.output.length > HARD_MAX_BYTES) {
          result.error = "[INVALID_ARGUMENT] " + normalized + " (" + String(applied.output.length) + " bytes) exceeds the 5 MB per-file limit (" + String(HARD_MAX_BYTES) + " bytes)";
          continue;
        }
        result.applied = applied.applied;
        result.created = false;
        result.bytesAfter = applied.output.length;
        result.diff = unifiedDiff(original, applied.output, normalized);
        plans.push({ result, target: probe.canonical, created: false, buffer: applied.output });
      }
    } catch (err) {
      if (err instanceof RemoteError && err.code === "PATH_OUTSIDE_ROOT") throw err;
      result.error = describeError(err);
    }
  }
  if (dryRun) {
    return { files: results, committed: false, rolledBack: false };
  }
  const anyError = results.some((item) => item.error !== void 0 && item.error !== "");
  if (!bestEffort && anyError) {
    return { files: results, committed: false, rolledBack: false };
  }
  if (plans.length === 0) {
    return { files: results, committed: false, rolledBack: false };
  }
  let stageTotalBytes = 0;
  for (const plan of plans) stageTotalBytes += plan.buffer.length;
  if (stageTotalBytes > MAX_STAGE_TOTAL_BYTES) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      "this edit stages " + String(stageTotalBytes) + " bytes across " + String(plans.length) + " files; the per-call limit is " + String(MAX_STAGE_TOTAL_BYTES) + " bytes",
      "split the edit into smaller calls (fewer files, or smaller files)"
    );
  }
  const nonce = crypto.randomBytes(8).toString("hex");
  const tmpDir = tmpDirFor(ctx.remoteStateDir, nonce);
  const stageEntries = plans.map((plan) => ({
    plan,
    stagedPath: tmpDir + "/" + String(results.indexOf(plan.result)) + ".new"
  }));
  const stageScript = buildStageScript(
    ctx.project.root,
    tmpDir,
    stageEntries.map((entry) => ({ stagedPath: entry.stagedPath, data: entry.plan.buffer }))
  );
  let stageRun;
  try {
    stageRun = await runFsExec(ctx, transport, stageScript, "edit stage");
  } catch (err) {
    await cleanupTmp(ctx, transport, tmpDir);
    throw err;
  }
  const stagedOk = stageRun.exitCode === 0 && parseTagged(stageRun.stdout, "__AGY_EDIT_STAGE__") === "ok";
  if (!stagedOk) {
    await cleanupTmp(ctx, transport, tmpDir);
    const message = "[INTERNAL] staging failed: " + tailText(stageRun.stderr || "exit " + String(stageRun.exitCode));
    for (const entry of stageEntries) entry.plan.result.error = message;
    return { files: results, committed: false, rolledBack: true };
  }
  const commitItems = stageEntries.map((entry) => ({
    result: entry.plan.result,
    target: entry.plan.target,
    created: entry.plan.created,
    stagedPath: entry.stagedPath,
    backupPath: entry.plan.target + ".agy-remote-edit-bak-" + nonce
  }));
  let committed = false;
  let rolledBack = false;
  if (bestEffort) {
    const script = buildBestEffortCommitScript(ctx.project.root, tmpDir, commitItems);
    let run;
    try {
      run = await runFsExec(ctx, transport, script, "edit commit");
    } catch (err) {
      throw commitFailureError(nonce, err);
    }
    const markers = /* @__PURE__ */ new Map();
    for (const value of extractItemMarkers(run.stdout)) {
      const parts = value.split(" ");
      const idx = Number.parseInt(parts[0] ?? "", 10);
      if (Number.isInteger(idx) && idx >= 1) markers.set(idx, parts[1] ?? "");
    }
    let okCount = 0;
    commitItems.forEach((item, index) => {
      const state = markers.get(index + 1);
      if (state === "ok") {
        okCount += 1;
      } else {
        const detail = tailText(run.stderr);
        item.result.error = "[INTERNAL] commit failed for " + item.result.path + (detail !== "" ? ": " + detail : "");
      }
    });
    committed = okCount > 0;
    rolledBack = false;
  } else {
    const script = buildAtomicCommitScript(ctx.project.root, tmpDir, commitItems);
    let run;
    try {
      run = await runFsExec(ctx, transport, script, "edit commit");
    } catch (err) {
      throw commitFailureError(nonce, err);
    }
    const value = parseTagged(run.stdout, "__AGY_EDIT_RESULT__");
    if (value === "ok") {
      committed = true;
      rolledBack = false;
    } else if (value !== void 0 && value.startsWith("failed ")) {
      const failedIndex = Number.parseInt(value.slice("failed ".length).trim(), 10);
      const failedItem = Number.isInteger(failedIndex) ? commitItems[failedIndex - 1] : void 0;
      if (failedItem !== void 0) {
        const detail = tailText(run.stderr);
        failedItem.result.error = "[INTERNAL] commit failed for " + failedItem.result.path + (detail !== "" ? ": " + detail : "");
      }
      const rollbackFlag = parseTagged(run.stdout, "__AGY_EDIT_ROLLBACK__") === "1";
      committed = false;
      rolledBack = !rollbackFlag;
    } else {
      const message = "[INTERNAL] commit failed: " + tailText(run.stderr || "no result returned");
      for (const item of commitItems) item.result.error = message;
      committed = false;
      rolledBack = true;
    }
  }
  const out = { files: results, committed, rolledBack };
  if (committed && verifyCmd !== void 0) {
    let verify;
    try {
      const execOpts = { cwd: ctx.project.root };
      if (verifyTimeoutSec !== void 0) execOpts.timeoutSec = verifyTimeoutSec;
      const res = await transport.exec(verifyCmd, execOpts);
      let output = res.stdout;
      if (res.stderr !== "") {
        const sep = output === "" || output.endsWith(LF) ? "" : LF;
        output += sep + "--- stderr ---" + LF + res.stderr;
      }
      verify = {
        command: verifyCmd,
        exitCode: res.exitCode,
        output: clipTail(output, VERIFY_OUTPUT_TAIL_CHARS),
        timedOut: res.timedOut
      };
    } catch (err) {
      const timedOut = err instanceof RemoteError && err.code === "TIMEOUT";
      verify = {
        command: verifyCmd,
        exitCode: null,
        output: clipTail(describeError(err), VERIFY_OUTPUT_TAIL_CHARS),
        timedOut
      };
    }
    out.verify = verify;
  }
  return out;
}
function commitFailureError(nonce, err) {
  const code = err instanceof RemoteError ? err.code : "INTERNAL";
  const message = err instanceof RemoteError ? err.message : "edit commit failed: " + describeError(err);
  return new RemoteError(
    code,
    message,
    "the remote commit may have partially applied; backup files named .agy-remote-edit-bak-" + nonce + " may remain"
  );
}
function extractItemMarkers(stdout) {
  const prefix = "__AGY_EDIT_ITEM__ ";
  const values = [];
  for (const raw of stdout.split(LF)) {
    const line = raw.endsWith(String.fromCharCode(13)) ? raw.slice(0, -1) : raw;
    if (line.startsWith(prefix)) values.push(line.slice(prefix.length));
  }
  return values;
}

// src/fs/fsops.ts
import path5 from "node:path";
var FS_OPS = /* @__PURE__ */ new Set(["stat", "list", "mkdir", "mv", "rm", "exists"]);
var MUTATING_OPS = /* @__PURE__ */ new Set(["mkdir", "mv", "rm"]);
var ENTRY_TYPES = /* @__PURE__ */ new Set(["file", "dir", "link", "other"]);
function entryHelpers() {
  return [
    "entry_info() {",
    '  ENTRY_T="other"',
    '  if [ -L "$1" ]; then ENTRY_T="link"; elif [ -d "$1" ]; then ENTRY_T="dir"; elif [ -f "$1" ]; then ENTRY_T="file"; fi',
    '  ENTRY_B="-"',
    '  if [ "$ENTRY_T" = "file" ]; then ENTRY_B="$(stat -c "%s" -- "$1" 2>/dev/null || stat -f "%z" -- "$1" 2>/dev/null || printf "%s" "-")"; fi',
    '  ENTRY_M="$(stat -c "%a" -- "$1" 2>/dev/null || stat -f "%Lp" -- "$1" 2>/dev/null || true)"',
    '  ENTRY_MT="$(stat -c "%Y" -- "$1" 2>/dev/null || stat -f "%m" -- "$1" 2>/dev/null || true)"',
    '  if [ -n "$ENTRY_MT" ]; then ENTRY_MT="$(date -u -d "@$ENTRY_MT" "+%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -r "$ENTRY_MT" "+%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || true)"; fi',
    '  if [ -z "$ENTRY_M" ]; then ENTRY_M="-"; fi',
    '  if [ -z "$ENTRY_MT" ]; then ENTRY_MT="-"; fi',
    "}",
    'b64_of() { printf "%s" "$1" | base64 | tr -d "' + NL + '"; }'
  ];
}
function okDetail(okValue, detailExpr) {
  return [
    p("__AGY_FS_OK__ " + okValue),
    p("__AGY_FS_DETAIL__ %s", '"$(b64_of ' + detailExpr + ')"')
  ];
}
function buildPreflightScript(root, paths) {
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  paths.forEach((item, index) => {
    lines.push(decodeLine("P_" + String(index), item));
    lines.push('resolve_inside "$P_' + String(index) + '"');
  });
  lines.push(p("__AGY_FS_PREFLIGHT__ ok"));
  return lines.join(LF) + LF;
}
function buildOpScript(root, op, normalizedPath, normalizedTo, recursive) {
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(...entryHelpers());
  lines.push(decodeLine("P", normalizedPath));
  lines.push('resolve_inside "$P"');
  if (op === "mkdir" || op === "rm" || op === "mv") {
    lines.push('if [ "$CAND" = "$RP" ]; then');
    lines.push(
      ...okDetail("0", '"refusing to modify the project root itself"').map((line) => "  " + line)
    );
    lines.push("  exit 0");
    lines.push("fi");
  }
  if (op === "mv" && normalizedTo !== void 0) {
    lines.push(decodeLine("TO", normalizedTo));
    lines.push('resolve_inside "$TO"');
    lines.push('if [ "$CAND" = "$RP" ]; then');
    lines.push(
      ...okDetail("0", '"refusing to modify the project root itself"').map((line) => "  " + line)
    );
    lines.push("  exit 0");
    lines.push("fi");
  }
  if (op === "stat") {
    lines.push('if [ ! -e "$P" ] && [ ! -L "$P" ]; then');
    lines.push(...okDetail("0", '"not found"').map((line) => "  " + line));
    lines.push("  exit 0");
    lines.push("fi");
    lines.push('entry_info "$P"');
    lines.push(p("__AGY_FS_OK__ 1"));
    lines.push(
      p("__AGY_FS_STAT__ %s %s %s %s", '"$ENTRY_T"', '"$ENTRY_B"', '"$ENTRY_M"', '"$ENTRY_MT"')
    );
  } else if (op === "list") {
    lines.push('if [ ! -e "$P" ]; then');
    lines.push(...okDetail("0", '"not found"').map((line) => "  " + line));
    lines.push("  exit 0");
    lines.push("fi");
    lines.push('if [ ! -d "$P" ]; then');
    lines.push(...okDetail("0", '"not a directory"').map((line) => "  " + line));
    lines.push("  exit 0");
    lines.push("fi");
    lines.push('if [ ! -r "$P" ] || [ ! -x "$P" ]; then');
    lines.push(...okDetail("0", '"permission denied"').map((line) => "  " + line));
    lines.push("  exit 0");
    lines.push("fi");
    lines.push(p("__AGY_FS_OK__ 1"));
    lines.push('for __AGY_E in "$P"/* "$P"/.[!.]* "$P"/..?*; do');
    lines.push('  if [ -e "$__AGY_E" ] || [ -L "$__AGY_E" ]; then');
    lines.push('    __AGY_N="$(basename -- "$__AGY_E")"');
    lines.push('    entry_info "$__AGY_E"');
    lines.push(
      "    " + p(
        "__AGY_FS_ENTRY__ %s %s %s %s %s",
        '"$(b64_of "$__AGY_N")"',
        '"$ENTRY_T"',
        '"$ENTRY_B"',
        '"$ENTRY_M"',
        '"$ENTRY_MT"'
      )
    );
    lines.push("  fi");
    lines.push("done");
  } else if (op === "mkdir") {
    const cmd = recursive === true ? 'mkdir -p -- "$P"' : 'mkdir -- "$P"';
    lines.push('if __AGY_ERR="$(' + cmd + ' 2>&1)"; then');
    lines.push(...okDetail("1", '"created"').map((line) => "  " + line));
    lines.push("else");
    lines.push("  " + p("__AGY_FS_OK__ 0"));
    lines.push('  if [ -z "$__AGY_ERR" ]; then __AGY_ERR="mkdir failed"; fi');
    lines.push("  " + p("__AGY_FS_DETAIL__ %s", '"$(b64_of "$__AGY_ERR")"'));
    lines.push("fi");
  } else if (op === "mv") {
    lines.push('if [ ! -e "$P" ] && [ ! -L "$P" ]; then');
    lines.push(...okDetail("0", '"source not found"').map((line) => "  " + line));
    lines.push("  exit 0");
    lines.push("fi");
    lines.push('if __AGY_ERR="$(mv -- "$P" "$TO" 2>&1)"; then');
    lines.push(...okDetail("1", '"moved"').map((line) => "  " + line));
    lines.push("else");
    lines.push("  " + p("__AGY_FS_OK__ 0"));
    lines.push('  if [ -z "$__AGY_ERR" ]; then __AGY_ERR="mv failed"; fi');
    lines.push("  " + p("__AGY_FS_DETAIL__ %s", '"$(b64_of "$__AGY_ERR")"'));
    lines.push("fi");
  } else if (op === "rm") {
    if (recursive !== true) {
      lines.push('if [ -d "$P" ] && [ ! -L "$P" ]; then');
      lines.push(
        ...okDetail("0", '"is a directory; pass recursive:true to remove it recursively"').map(
          (line) => "  " + line
        )
      );
      lines.push("  exit 0");
      lines.push("fi");
    }
    lines.push('if [ ! -e "$P" ] && [ ! -L "$P" ]; then');
    lines.push(...okDetail("0", '"not found"').map((line) => "  " + line));
    lines.push("  exit 0");
    lines.push("fi");
    const cmd = recursive === true ? 'rm -r -- "$P"' : 'rm -- "$P"';
    lines.push('if __AGY_ERR="$(' + cmd + ' 2>&1)"; then');
    lines.push(...okDetail("1", '"removed"').map((line) => "  " + line));
    lines.push("else");
    lines.push("  " + p("__AGY_FS_OK__ 0"));
    lines.push('  if [ -z "$__AGY_ERR" ]; then __AGY_ERR="rm failed"; fi');
    lines.push("  " + p("__AGY_FS_DETAIL__ %s", '"$(b64_of "$__AGY_ERR")"'));
    lines.push("fi");
  } else if (op === "exists") {
    lines.push('if [ -e "$P" ] || [ -L "$P" ]; then');
    lines.push('  entry_info "$P"');
    lines.push(...okDetail("1", '"exists"').map((line) => "  " + line));
    lines.push(
      "  " + p("__AGY_FS_STAT__ %s %s %s %s", '"$ENTRY_T"', '"$ENTRY_B"', '"$ENTRY_M"', '"$ENTRY_MT"')
    );
    lines.push("else");
    lines.push(...okDetail("1", '"missing"').map((line) => "  " + line));
    lines.push("fi");
  }
  return lines.join(LF) + LF;
}
function parseMeta(typeRaw, bytesRaw, modeRaw, mtimeRaw) {
  const type = ENTRY_TYPES.has(typeRaw) ? typeRaw : "other";
  const meta = { type };
  if (/^[0-9]+$/.test(bytesRaw)) meta.bytes = Number.parseInt(bytesRaw, 10);
  if (modeRaw !== "-" && /^[0-7]+$/.test(modeRaw)) meta.mode = normalizeMode(modeRaw);
  if (mtimeRaw !== "-" && mtimeRaw !== "") meta.mtime = mtimeRaw;
  return meta;
}
function buildEntry(name, meta) {
  const entry = { name, type: meta.type };
  if (meta.bytes !== void 0) entry.bytes = meta.bytes;
  if (meta.mode !== void 0) entry.mode = meta.mode;
  if (meta.mtime !== void 0) entry.mtime = meta.mtime;
  return entry;
}
function parseFsOutput(op, normalizedPath, stdout, stderr, exitCode) {
  const okRaw = parseTagged(stdout, "__AGY_FS_OK__");
  if (okRaw === void 0) {
    return {
      op,
      path: normalizedPath,
      ok: false,
      detail: "[INTERNAL] fs " + op + " failed (exit " + String(exitCode ?? "null") + "): " + tailText(stderr || "no status returned")
    };
  }
  const ok = okRaw === "1";
  const detailB64 = parseTagged(stdout, "__AGY_FS_DETAIL__");
  const result = { op, path: normalizedPath, ok };
  if (detailB64 !== void 0) {
    const detail = Buffer.from(detailB64, "base64").toString("utf8");
    if (detail !== "") result.detail = detail;
  }
  if (op === "list") {
    const entries = [];
    const prefix = "__AGY_FS_ENTRY__ ";
    for (const raw of stdout.split(LF)) {
      const line = raw.endsWith(String.fromCharCode(13)) ? raw.slice(0, -1) : raw;
      if (!line.startsWith(prefix)) continue;
      const fields = line.slice(prefix.length).split(" ");
      const nameB64 = fields[0] ?? "";
      const name = Buffer.from(nameB64, "base64").toString("utf8");
      const meta = parseMeta(fields[1] ?? "other", fields[2] ?? "-", fields[3] ?? "-", fields[4] ?? "-");
      entries.push(buildEntry(name, meta));
    }
    result.entries = entries;
  }
  const statRaw = parseTagged(stdout, "__AGY_FS_STAT__");
  if ((op === "stat" || op === "exists") && statRaw !== void 0) {
    const fields = statRaw.split(" ");
    const meta = parseMeta(fields[0] ?? "other", fields[1] ?? "-", fields[2] ?? "-", fields[3] ?? "-");
    const baseName = path5.posix.basename(normalizedPath);
    const stat = {
      ...buildEntry(baseName === "" ? normalizedPath : baseName, meta),
      path: normalizedPath
    };
    result.stat = stat;
  }
  return result;
}
async function runFsOps(ctx, transport, ops) {
  if (!Array.isArray(ops)) {
    throw new RemoteError("INVALID_ARGUMENT", '"ops" must be an array');
  }
  const normalizedRoot = normalizeRemotePath(ctx.project.root, ".", "project root");
  const prepared = [];
  for (let i = 0; i < ops.length; i += 1) {
    const item = ops[i];
    const label = "ops[" + i + "]";
    if (item === null || typeof item !== "object") {
      throw new RemoteError("INVALID_ARGUMENT", label + " must be an object");
    }
    if (!FS_OPS.has(item.op)) {
      throw new RemoteError("INVALID_ARGUMENT", label + ": unsupported op " + JSON.stringify(item.op));
    }
    if (typeof item.path !== "string") {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "path" must be a string');
    }
    if (item.recursive !== void 0 && typeof item.recursive !== "boolean") {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "recursive" must be a boolean');
    }
    const normalizedPath = normalizeRemotePath(ctx.project.root, item.path, label + ".path");
    if (item.op === "mv") {
      if (typeof item.to !== "string" || item.to.trim() === "") {
        throw new RemoteError("INVALID_ARGUMENT", label + ': "to" is required for mv');
      }
      const normalizedTo = normalizeRemotePath(ctx.project.root, item.to, label + ".to");
      const rootRefused = normalizedPath === normalizedRoot || normalizedTo === normalizedRoot;
      prepared.push({ op: item, normalizedPath, normalizedTo, rootRefused });
    } else {
      if (item.to !== void 0) {
        throw new RemoteError("INVALID_ARGUMENT", label + ': "to" is only valid for mv');
      }
      const rootRefused = MUTATING_OPS.has(item.op) && normalizedPath === normalizedRoot;
      prepared.push({ op: item, normalizedPath, rootRefused });
    }
  }
  const hasMutating = prepared.some((entry) => MUTATING_OPS.has(entry.op.op));
  if (ctx.readOnly === true && hasMutating) {
    throw new RemoteError(
      "READ_ONLY",
      "remote is read-only; remote_fs mkdir/mv/rm is refused",
      "Re-run remote_connect with readOnly:false to allow writes."
    );
  }
  if (prepared.length === 0) return [];
  const hasActiveMutating = prepared.some(
    (entry) => MUTATING_OPS.has(entry.op.op) && entry.rootRefused !== true
  );
  if (hasActiveMutating) {
    const allPaths = [];
    for (const entry of prepared) {
      if (entry.rootRefused === true) continue;
      allPaths.push(entry.normalizedPath);
      if (entry.normalizedTo !== void 0) allPaths.push(entry.normalizedTo);
    }
    const uniquePaths = Array.from(new Set(allPaths));
    const preflight = buildPreflightScript(ctx.project.root, uniquePaths);
    await runFsExec(ctx, transport, preflight, "fs sandbox check");
  }
  const results = [];
  for (const entry of prepared) {
    if (entry.rootRefused === true) {
      results.push({
        op: entry.op.op,
        path: entry.normalizedPath,
        ok: false,
        detail: "refusing to modify the project root itself"
      });
      continue;
    }
    const script = buildOpScript(
      ctx.project.root,
      entry.op.op,
      entry.normalizedPath,
      entry.normalizedTo,
      entry.op.recursive
    );
    const run = await runFsExec(ctx, transport, script, "fs " + entry.op.op + " " + entry.normalizedPath);
    results.push(parseFsOutput(entry.op.op, entry.normalizedPath, run.stdout, run.stderr, run.exitCode));
  }
  return results;
}

// src/fs/read.ts
import { isUtf8 } from "node:buffer";
function countLines(content) {
  if (content.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) lines += 1;
  }
  if (content.charCodeAt(content.length - 1) !== 10) lines += 1;
  return lines;
}
function trimIncompleteUtf8(buf) {
  if (isUtf8(buf)) return buf;
  let cur = buf;
  for (let i = 0; i < 3 && cur.length > 0; i += 1) {
    cur = cur.subarray(0, cur.length - 1);
    if (isUtf8(cur)) return cur;
  }
  return cur;
}
function validateOptionalLine(value, label) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RemoteError("INVALID_ARGUMENT", label + " must be an integer >= 1");
  }
  return value;
}
function validateRange(value, index) {
  if (value === void 0 || value === null || typeof value !== "object") {
    throw new RemoteError("INVALID_ARGUMENT", "ranges[" + index + "] must be an object");
  }
  const raw = value;
  const startLine = validateOptionalLine(raw.startLine, "ranges[" + index + "].startLine");
  const endLine = validateOptionalLine(raw.endLine, "ranges[" + index + "].endLine");
  if (startLine !== void 0 && endLine !== void 0 && startLine > endLine) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      "ranges[" + index + "]: startLine " + startLine + " is greater than endLine " + endLine
    );
  }
  const range = {};
  if (startLine !== void 0) range.startLine = startLine;
  if (endLine !== void 0) range.endLine = endLine;
  return range;
}
function sedRange(range) {
  if (range === void 0) return null;
  const start = range.startLine;
  const end = range.endLine;
  if (start === void 0 && end === void 0) return null;
  const startPart = start === void 0 ? "1" : String(start);
  const endPart = end === void 0 ? "$" : String(end);
  return startPart + "," + endPart + "p";
}
function buildReadScript(path10, range, limit, root) {
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("P", path10));
  lines.push('resolve_inside "$P"');
  lines.push('if [ -d "$CAND" ]; then ' + p("__AGY_READ_STATUS__ dir") + "; exit 0; fi");
  lines.push('if [ ! -e "$CAND" ]; then ' + p("__AGY_READ_STATUS__ missing") + "; exit 0; fi");
  lines.push('if [ ! -f "$CAND" ]; then ' + p("__AGY_READ_STATUS__ notfile") + "; exit 0; fi");
  lines.push('if [ ! -r "$CAND" ]; then ' + p("__AGY_READ_STATUS__ unreadable") + "; exit 0; fi");
  const rangeStr = sedRange(range);
  if (rangeStr !== null) {
    lines.push(decodeLine("RANGE", rangeStr));
    lines.push('emit_content() { sed -n "$RANGE" -- "$CAND"; }');
  } else {
    lines.push('emit_content() { cat -- "$CAND"; }');
  }
  lines.push(
    "if ! emit_content >/dev/null; then " + p("__AGY_READ_STATUS__ readerr") + "; exit 0; fi"
  );
  lines.push('TOTAL="$(emit_content | wc -c | tr -d "[:space:]")"');
  if (rangeStr === null) {
    lines.push('REAL="$(wc -c < "$CAND" 2>/dev/null | tr -d "[:space:]")"');
    lines.push(
      'if [ "$REAL" != "$TOTAL" ]; then ' + p("__AGY_READ_STATUS__ readerr") + "; exit 0; fi"
    );
  }
  lines.push("LIMIT=" + String(limit));
  lines.push("HARD=" + String(HARD_MAX_BYTES));
  lines.push(
    'if [ "$TOTAL" -gt "$HARD" ] && [ "$LIMIT" -ge "$HARD" ]; then ' + p("__AGY_READ_STATUS__ toolarge") + "; " + p("__AGY_READ_SIZE__ %s", '"$TOTAL"') + "; exit 0; fi"
  );
  lines.push("TRUNC=0");
  lines.push('if [ "$TOTAL" -gt "$LIMIT" ]; then TRUNC=1; fi');
  lines.push(p("__AGY_READ_STATUS__ ok"));
  lines.push(p("__AGY_READ_TRUNC__ %s", '"$TRUNC"'));
  lines.push(p("__AGY_READ_TOTAL__ %s", '"$TOTAL"'));
  lines.push('printf "__AGY_READ_DATA__ "');
  lines.push(
    'if [ "$TRUNC" = "1" ]; then emit_content | head -c "$LIMIT" | base64 | tr -d "' + NL + '"; else emit_content | base64 | tr -d "' + NL + '"; fi'
  );
  lines.push(p(""));
  return lines.join(LF) + LF;
}
function parseReadResult(path10, stdout, stderr, exitCode, encoding, limit) {
  const errorResult2 = (error, binary2 = false) => {
    const result2 = {
      path: path10,
      bytes: 0,
      truncated: false,
      binary: binary2,
      encoding,
      content: "",
      error
    };
    if (encoding === "utf8") result2.lines = 0;
    return result2;
  };
  const status = parseTagged(stdout, "__AGY_READ_STATUS__");
  if (status === "dir") {
    return errorResult2(
      "[INVALID_ARGUMENT] " + path10 + ' is a directory; use remote_fs with op "list" to inspect directories'
    );
  }
  if (status === "missing") {
    return errorResult2("[INVALID_ARGUMENT] " + path10 + " does not exist");
  }
  if (status === "notfile") {
    return errorResult2("[INVALID_ARGUMENT] " + path10 + " is not a regular file");
  }
  if (status === "toolarge") {
    const size = parseTagged(stdout, "__AGY_READ_SIZE__") ?? "unknown size";
    return errorResult2(
      "[INVALID_ARGUMENT] " + path10 + " (" + size + " bytes) exceeds the 5 MB per-file limit (" + HARD_MAX_BYTES + " bytes)"
    );
  }
  if (status === "unreadable") {
    return errorResult2("[INVALID_ARGUMENT] " + path10 + " is not readable (permission denied)");
  }
  if (status === "readerr") {
    return errorResult2(
      "[INTERNAL] read failed for " + path10 + ": " + tailText(stderr || "no error output")
    );
  }
  if (status !== "ok") {
    return errorResult2(
      "[INTERNAL] read failed (exit " + String(exitCode ?? "null") + "): " + tailText(stderr || "no status returned")
    );
  }
  const dataB64 = parseTagged(stdout, "__AGY_READ_DATA__") ?? "";
  let buf = Buffer.from(dataB64, "base64");
  let truncated = parseTagged(stdout, "__AGY_READ_TRUNC__") === "1";
  if (buf.length > HARD_MAX_BYTES) {
    if (limit >= HARD_MAX_BYTES) {
      return errorResult2(
        "[INVALID_ARGUMENT] " + path10 + " (" + String(buf.length) + " bytes) exceeds the 5 MB per-file limit (" + String(HARD_MAX_BYTES) + " bytes)"
      );
    }
    buf = buf.subarray(0, limit);
    truncated = true;
  }
  if (buf.length > limit) {
    buf = buf.subarray(0, limit);
    truncated = true;
  }
  if (encoding === "utf8" && truncated) buf = trimIncompleteUtf8(buf);
  const binary = buf.includes(0) || !isUtf8(buf);
  if (encoding === "utf8" && binary) {
    return errorResult2("[INVALID_ARGUMENT] binary file refused (NUL byte or invalid UTF-8)", true);
  }
  if (encoding === "utf8") {
    const text = buf.toString("utf8");
    const result2 = {
      path: path10,
      bytes: buf.length,
      truncated,
      binary,
      encoding,
      content: text,
      lines: countLines(text)
    };
    return result2;
  }
  const result = {
    path: path10,
    bytes: buf.length,
    truncated,
    binary,
    encoding,
    content: buf.toString("base64")
  };
  return result;
}
async function runRead(ctx, transport, paths, opts) {
  if (!Array.isArray(paths)) {
    throw new RemoteError("INVALID_ARGUMENT", '"paths" must be an array');
  }
  const encoding = opts?.encoding ?? "utf8";
  if (encoding !== "utf8" && encoding !== "base64") {
    throw new RemoteError("INVALID_ARGUMENT", '"encoding" must be "utf8" or "base64"');
  }
  let limit = HARD_MAX_BYTES;
  if (opts?.maxBytesPerFile !== void 0) {
    const requested = opts.maxBytesPerFile;
    if (!Number.isInteger(requested) || requested < 1) {
      throw new RemoteError("INVALID_ARGUMENT", '"maxBytesPerFile" must be an integer >= 1');
    }
    if (requested > HARD_MAX_BYTES) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        '"maxBytesPerFile" ' + requested + " exceeds the 5 MB per-file limit (" + HARD_MAX_BYTES + " bytes)",
        'Read the file in chunks with "ranges" or lower maxBytesPerFile.'
      );
    }
    limit = requested;
  }
  let ranges;
  if (opts?.ranges !== void 0) {
    if (!Array.isArray(opts.ranges)) {
      throw new RemoteError("INVALID_ARGUMENT", '"ranges" must be an array');
    }
    if (opts.ranges.length !== paths.length) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        '"ranges" must have the same length as "paths" (paths=' + paths.length + ", ranges=" + opts.ranges.length + ")"
      );
    }
    ranges = opts.ranges.map((range, index) => validateRange(range, index));
  }
  const normalized = paths.map((item, index) => normalizeRemotePath(ctx.project.root, item, "paths[" + index + "]"));
  const results = [];
  let budgetUsed = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const path10 = normalized[i];
    if (budgetUsed >= MAX_READ_BATCH_BYTES) {
      const budgetResult = {
        path: path10,
        bytes: 0,
        truncated: false,
        binary: false,
        encoding,
        content: "",
        error: "[INVALID_ARGUMENT] batch budget exceeded (16 MiB of content); re-run with fewer paths"
      };
      if (encoding === "utf8") budgetResult.lines = 0;
      results.push(budgetResult);
      continue;
    }
    const range = ranges?.[i];
    const script = buildReadScript(path10, range, limit, ctx.project.root);
    const run = await runFsExec(ctx, transport, script, "read " + path10);
    const result = parseReadResult(path10, run.stdout, run.stderr, run.exitCode, encoding, limit);
    results.push(result);
    budgetUsed += result.bytes;
  }
  return results;
}

// src/fs/search-parse.ts
import path6 from "node:path";
function splitSearchEnvelope(stdout) {
  const enginePrefix = "__AGY_SEARCH_ENGINE__ ";
  const rcPrefix = "__AGY_SEARCH_RC__ ";
  const cutMarker = "__AGY_SEARCH_CUT__ 1";
  let engine = "rg";
  let rc = 0;
  let cut = false;
  const body = [];
  for (const raw of stdout.split(LF)) {
    if (raw.startsWith(enginePrefix)) {
      const value = raw.slice(enginePrefix.length).trim();
      engine = value === "grep" ? "grep" : "rg";
      continue;
    }
    if (raw.startsWith(rcPrefix)) {
      const parsed = Number.parseInt(raw.slice(rcPrefix.length).trim(), 10);
      if (Number.isFinite(parsed)) rc = parsed;
      continue;
    }
    const noCr = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (noCr === cutMarker) {
      cut = true;
      continue;
    }
    body.push(raw);
  }
  return { engine, rc, cut, body };
}
function parseSearchStderr(stderr) {
  const srcPrefix = "__AGY_SEARCH_SRC_RC__ ";
  let rc;
  const kept = [];
  for (const raw of stderr.split(LF)) {
    if (raw.startsWith(srcPrefix)) {
      const parsed = Number.parseInt(raw.slice(srcPrefix.length).trim(), 10);
      if (Number.isFinite(parsed)) rc = parsed;
      continue;
    }
    kept.push(raw);
  }
  return { rc, text: kept.join(LF).trim() };
}
function truncateHitText(text) {
  let cleaned = text;
  if (cleaned.endsWith(LF)) cleaned = cleaned.slice(0, -1);
  if (cleaned.endsWith(CR)) cleaned = cleaned.slice(0, -1);
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_HIT_TEXT_CHARS) return cleaned;
  return chars.slice(0, MAX_HIT_TEXT_CHARS - 1).join("") + "…";
}
function normalizeHitPath(root, raw) {
  if (raw === "") return "";
  const joined = raw.startsWith("/") ? raw : path6.posix.join(root, raw);
  return path6.posix.normalize(joined);
}
function fieldText(field) {
  if (field === null || typeof field !== "object") return null;
  const obj = field;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.bytes === "string") {
    try {
      return Buffer.from(obj.bytes, "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  return null;
}
function parseRgJsonHits(root, bodyLines) {
  const hits = [];
  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (trimmed === "" || !trimmed.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object") continue;
    const event = parsed;
    if (event.type !== "match") continue;
    const data = event.data;
    if (data === null || typeof data !== "object") continue;
    const fields = data;
    const rawPath = fieldText(fields.path);
    if (rawPath === null) continue;
    const hit = { path: normalizeHitPath(root, rawPath) };
    if (typeof fields.line_number === "number" && Number.isFinite(fields.line_number)) {
      hit.line = fields.line_number;
    }
    const text = fieldText(fields.lines);
    if (text !== null) hit.text = truncateHitText(text);
    hits.push(hit);
  }
  return hits;
}
function parseGrepLineHits(root, bodyLines) {
  const hits = [];
  for (const raw of bodyLines) {
    if (raw === "") continue;
    const first = raw.indexOf(":");
    if (first <= 0) continue;
    const second = raw.indexOf(":", first + 1);
    if (second < 0) continue;
    const lineText = raw.slice(first + 1, second);
    if (!/^[0-9]+$/.test(lineText)) continue;
    const lineNumber = Number.parseInt(lineText, 10);
    if (!Number.isFinite(lineNumber) || lineNumber < 1) continue;
    const rawPath = raw.slice(0, first);
    const content = raw.slice(second + 1);
    hits.push({
      path: normalizeHitPath(root, rawPath),
      line: lineNumber,
      text: truncateHitText(content)
    });
  }
  return hits;
}
function parsePathHits(root, bodyLines) {
  const hits = [];
  for (const raw of bodyLines) {
    const trimmed = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (trimmed === "") continue;
    hits.push({ path: normalizeHitPath(root, trimmed) });
  }
  return hits;
}
function parseCountHits(root, bodyLines) {
  const hits = [];
  for (const raw of bodyLines) {
    const trimmed = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (trimmed === "") continue;
    const idx = trimmed.lastIndexOf(":");
    if (idx <= 0) continue;
    const countText = trimmed.slice(idx + 1).trim();
    if (!/^[0-9]+$/.test(countText)) continue;
    const count = Number.parseInt(countText, 10);
    if (!Number.isFinite(count) || count <= 0) continue;
    hits.push({ path: normalizeHitPath(root, trimmed.slice(0, idx)), count });
  }
  return hits;
}
function parseSearchHits(type, engine, root, bodyLines) {
  if (type === "glob" || type === "files_with_matches") {
    return parsePathHits(root, bodyLines);
  }
  if (type === "count") {
    return parseCountHits(root, bodyLines);
  }
  if (engine === "rg") {
    return parseRgJsonHits(root, bodyLines);
  }
  return parseGrepLineHits(root, bodyLines);
}

// src/fs/search.ts
var QUERY_TYPES = /* @__PURE__ */ new Set(["text", "regex", "glob", "files_with_matches", "count"]);
var SEARCH_AWK_PROGRAM = 'BEGIN{total=0} { if (NR > maxlines || total + length($0) + 1 > maxbytes) { print "__AGY_SEARCH_CUT__ 1"; exit } total += length($0) + 1; print }';
function rgCommand(query, hasGlob) {
  const args = ["rg"];
  if (query.type === "glob") {
    const globFlag = query.caseSensitive === false ? "--iglob" : "--glob";
    args.push("--files", globFlag, '"$PAT"');
    if (hasGlob) args.push("--glob", '"$GLOB"');
    args.push("--", '"$SEARCH_PATH"');
    return args.join(" ");
  }
  if (query.type === "text" || query.type === "regex") {
    args.push("--json");
  } else if (query.type === "files_with_matches") {
    args.push("--files-with-matches");
  } else {
    args.push("--count");
  }
  if (query.type !== "regex") args.push("--fixed-strings");
  if (query.caseSensitive === true) args.push("--case-sensitive");
  else if (query.caseSensitive === false) args.push("--ignore-case");
  if ((query.type === "text" || query.type === "regex") && query.contextLines !== void 0 && query.contextLines > 0) {
    args.push("--context", String(query.contextLines));
  }
  if (hasGlob) args.push("--glob", '"$GLOB"');
  args.push("--regexp", '"$PAT"', "--", '"$SEARCH_PATH"');
  return args.join(" ");
}
function grepCommand(query, hasGlob) {
  if (query.type === "glob") {
    return 'find "$SEARCH_PATH" -name ".git" -prune -o -type f -name "$PAT" -print';
  }
  const args = ["grep", "-r"];
  if (query.type === "files_with_matches") args.push("-l");
  else if (query.type === "count") args.push("-c");
  else args.push("-n");
  args.push("-I");
  if (query.caseSensitive === false) args.push("-i");
  if (query.type !== "regex") args.push("-F");
  if ((query.type === "text" || query.type === "regex") && query.contextLines !== void 0 && query.contextLines > 0) {
    args.push("-C", String(query.contextLines));
  }
  if (hasGlob) args.push("--include", '"$GLOB"');
  args.push("--", '"$PAT"', '"$SEARCH_PATH"');
  return args.join(" ");
}
function searchPipeline(command, maxLines) {
  const awkLine = "awk -v maxlines=" + String(maxLines) + " -v maxbytes=" + String(SEARCH_OUTPUT_MAX_BYTES) + ' "$AWKPROG"';
  return "{ " + command + '; printf "__AGY_SEARCH_SRC_RC__ %s' + NL + '" "$?" >&2; } | ' + awkLine;
}
function buildSearchScript(root, query, searchPath, maxResults = DEFAULT_SEARCH_MAX_RESULTS) {
  const hasGlob = query.glob !== void 0 && query.glob !== "";
  const maxLines = maxResults * (2 * (query.contextLines ?? 0) + 4) + 64;
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("SEARCH_PATH", searchPath));
  lines.push('resolve_inside "$SEARCH_PATH"');
  lines.push(decodeLine("PAT", query.pattern));
  if (hasGlob) lines.push(decodeLine("GLOB", query.glob ?? ""));
  lines.push(decodeLine("AWKPROG", SEARCH_AWK_PROGRAM));
  lines.push("if command -v rg >/dev/null 2>&1; then");
  lines.push("  " + p("__AGY_SEARCH_ENGINE__ rg"));
  lines.push("  " + searchPipeline(rgCommand(query, hasGlob), maxLines));
  lines.push("else");
  lines.push("  " + p("__AGY_SEARCH_ENGINE__ grep"));
  lines.push("  " + searchPipeline(grepCommand(query, hasGlob), maxLines));
  lines.push("fi");
  lines.push("exit 0");
  return lines.join(LF) + LF;
}
function describeError2(err) {
  if (err instanceof RemoteError) return "[" + err.code + "] " + err.message;
  if (err instanceof Error) return "[INTERNAL] " + err.message;
  return "[INTERNAL] " + String(err);
}
function firstLine(text) {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const line = trimmed.split(LF)[0] ?? trimmed;
  return line.length > 500 ? line.slice(0, 500) : line;
}
function hitCost(hit) {
  const lineCost = hit.line !== void 0 ? String(hit.line).length + 1 : 0;
  const countCost = hit.count !== void 0 ? String(hit.count).length + 1 : 0;
  return hit.path.length + (hit.text?.length ?? 0) + lineCost + countCost + 6;
}
async function runSearch(ctx, transport, queries, opts) {
  if (!Array.isArray(queries)) {
    throw new RemoteError("INVALID_ARGUMENT", '"queries" must be an array');
  }
  let budget;
  if (opts?.maxChars !== void 0) {
    if (!Number.isFinite(opts.maxChars) || opts.maxChars <= 0) {
      throw new RemoteError("INVALID_ARGUMENT", '"maxChars" must be a positive number');
    }
    budget = Math.floor(opts.maxChars);
  }
  const plans = [];
  for (let i = 0; i < queries.length; i += 1) {
    const query = queries[i];
    const label = "queries[" + i + "]";
    if (query === null || typeof query !== "object") {
      throw new RemoteError("INVALID_ARGUMENT", label + " must be an object");
    }
    if (!QUERY_TYPES.has(query.type)) {
      throw new RemoteError("INVALID_ARGUMENT", label + ": unsupported type " + JSON.stringify(query.type));
    }
    if (typeof query.pattern !== "string" || query.pattern === "") {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "pattern" must be a non-empty string');
    }
    if (query.glob !== void 0 && (typeof query.glob !== "string" || query.glob === "")) {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "glob" must be a non-empty string');
    }
    if (query.caseSensitive !== void 0 && typeof query.caseSensitive !== "boolean") {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "caseSensitive" must be a boolean');
    }
    if (query.contextLines !== void 0 && (!Number.isInteger(query.contextLines) || query.contextLines < 0)) {
      throw new RemoteError("INVALID_ARGUMENT", label + ': "contextLines" must be an integer >= 0');
    }
    let maxResults = DEFAULT_SEARCH_MAX_RESULTS;
    if (query.maxResults !== void 0) {
      if (!Number.isInteger(query.maxResults) || query.maxResults < 1) {
        throw new RemoteError("INVALID_ARGUMENT", label + ': "maxResults" must be an integer >= 1');
      }
      if (query.maxResults > HARD_SEARCH_MAX_RESULTS) {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          label + ': "maxResults" ' + query.maxResults + " exceeds the hard limit of " + HARD_SEARCH_MAX_RESULTS
        );
      }
      maxResults = query.maxResults;
    }
    const searchPath = normalizeRemotePath(ctx.project.root, query.path ?? ctx.project.root, label + ".path");
    plans.push({
      query,
      searchPath,
      maxResults,
      script: buildSearchScript(ctx.project.root, query, searchPath, maxResults)
    });
  }
  const results = [];
  let remaining = budget;
  for (const plan of plans) {
    const base = {
      query: plan.query,
      hits: [],
      truncated: false,
      engine: "rg"
    };
    try {
      const run = await runFsExec(ctx, transport, plan.script, "search " + plan.query.type);
      const envelope = splitSearchEnvelope(run.stdout);
      base.engine = envelope.engine;
      const stderrInfo = parseSearchStderr(run.stderr);
      const rc = stderrInfo.rc !== void 0 ? stderrInfo.rc : envelope.rc;
      const stderrText = stderrInfo.text;
      const cutSigpipe = envelope.cut && rc === 141;
      if (!cutSigpipe && rc !== 0 && rc !== 1) {
        const detail = firstLine(stderrText) || "search command exited with " + String(rc);
        base.error = "[INVALID_ARGUMENT] " + detail;
        results.push(base);
        continue;
      }
      if (!cutSigpipe && rc !== 0 && stderrText !== "") {
        base.error = "[INVALID_ARGUMENT] " + firstLine(stderrText);
        results.push(base);
        continue;
      }
      if (envelope.cut) base.truncated = true;
      let parsed = parseSearchHits(plan.query.type, envelope.engine, ctx.project.root, envelope.body);
      if (parsed.length > plan.maxResults) {
        parsed = parsed.slice(0, plan.maxResults);
        base.truncated = true;
      }
      let cutByBudget = false;
      for (const hit of parsed) {
        if (remaining !== void 0) {
          const cost = hitCost(hit);
          if (cost > remaining) {
            cutByBudget = true;
            remaining = 0;
            break;
          }
          remaining -= cost;
        }
        base.hits.push(hit);
      }
      if (cutByBudget) base.truncated = true;
    } catch (err) {
      if (err instanceof RemoteError && err.code === "PATH_OUTSIDE_ROOT") throw err;
      base.error = describeError2(err);
      base.hits = [];
      base.truncated = false;
    }
    results.push(base);
  }
  return results;
}

// src/fs/write.ts
import crypto2 from "node:crypto";
function buildWriteScript(root, path10, content, opts) {
  const data = Buffer.from(content, "utf8");
  const fail = '{ rm -f -- "$TMP"; rm -f -- "$BAK"; ' + p("__AGY_WRITE_STATUS__ fail") + "; exit 0; }";
  const lines = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine("P", path10));
  lines.push('resolve_inside "$P"');
  lines.push('CAND_PATH="$CAND"');
  lines.push("OVERWRITE=" + (opts.overwrite ? "1" : "0"));
  lines.push("BACKUP=" + (opts.backup ? "1" : "0"));
  lines.push("HAS_MODE=" + (opts.mode !== void 0 ? "1" : "0"));
  lines.push(decodeLine("MODE", opts.mode ?? ""));
  lines.push(decodeLine("BAK", opts.backupPath));
  lines.push('DIR="$(dirname -- "$CAND_PATH")"');
  lines.push('if [ ! -d "$DIR" ]; then ' + p("__AGY_WRITE_STATUS__ noparent") + "; exit 0; fi");
  lines.push('if [ -d "$CAND_PATH" ]; then ' + p("__AGY_WRITE_STATUS__ isdir") + "; exit 0; fi");
  lines.push("EXISTS=0");
  lines.push('if [ -e "$CAND_PATH" ] || [ -L "$CAND_PATH" ]; then EXISTS=1; fi');
  lines.push('if [ "$EXISTS" = "0" ]; then CREATED=1; else CREATED=0; fi');
  lines.push(
    'if [ "$EXISTS" = "1" ] && [ "$OVERWRITE" = "0" ]; then ' + p("__AGY_WRITE_STATUS__ exists") + "; exit 0; fi"
  );
  lines.push('TMP="$DIR/.agy-remote-tmp-' + opts.nonce + '"');
  lines.push(...contentAppendLines("TMP", data, fail));
  lines.push('if [ "$HAS_MODE" = "1" ]; then');
  lines.push('  chmod "$MODE" "$TMP" || ' + fail);
  lines.push("else");
  lines.push('  if [ "$EXISTS" = "1" ]; then chmod --reference="$CAND_PATH" "$TMP" 2>/dev/null || true; fi');
  lines.push("fi");
  lines.push(
    'if [ "$BACKUP" = "1" ] && [ "$EXISTS" = "1" ]; then cp -p -- "$CAND_PATH" "$BAK" || ' + fail + "; fi"
  );
  lines.push('if ! mv -f -- "$TMP" "$CAND_PATH"; then');
  lines.push('  rm -f -- "$TMP"');
  lines.push('  if [ "$BACKUP" = "1" ] && [ "$EXISTS" = "1" ]; then rm -f -- "$BAK"; fi');
  lines.push("  " + p("__AGY_WRITE_STATUS__ fail"));
  lines.push("  exit 0");
  lines.push("fi");
  lines.push('M="$(stat -c "%a" -- "$CAND_PATH" 2>/dev/null || stat -f "%Lp" -- "$CAND_PATH" 2>/dev/null || true)"');
  lines.push(p("__AGY_WRITE_STATUS__ ok"));
  lines.push(p("__AGY_WRITE_CREATED__ %s", '"$CREATED"'));
  lines.push(p("__AGY_WRITE_EXISTED__ %s", '"$EXISTS"'));
  lines.push(p("__AGY_WRITE_MODE__ %s", '"$M"'));
  return lines.join(LF) + LF;
}
async function runWrite(ctx, transport, path10, content, opts) {
  if (ctx.readOnly === true) {
    throw new RemoteError(
      "READ_ONLY",
      "remote is read-only; write is refused",
      "Re-run remote_connect with readOnly:false to allow writes."
    );
  }
  if (typeof content !== "string") {
    throw new RemoteError("INVALID_ARGUMENT", '"content" must be a string');
  }
  const normalized = normalizeRemotePath(ctx.project.root, path10, "path");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > HARD_MAX_BYTES) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      "content is " + bytes + " bytes; the 5 MB per-file limit is " + HARD_MAX_BYTES + " bytes",
      "Write the file in chunks: create it with remote_edit or remote_write, then append/replace parts with remote_edit hunks."
    );
  }
  const overwrite = opts?.overwrite ?? true;
  const backup = opts?.backup ?? false;
  if (typeof overwrite !== "boolean") {
    throw new RemoteError("INVALID_ARGUMENT", '"overwrite" must be a boolean');
  }
  if (typeof backup !== "boolean") {
    throw new RemoteError("INVALID_ARGUMENT", '"backup" must be a boolean');
  }
  let mode;
  if (opts?.mode !== void 0) {
    mode = validateMode(opts.mode);
  }
  const timestamp = utcCompactTimestamp();
  const backupPath = backupPathFor(normalized, timestamp);
  const nonce = crypto2.randomBytes(8).toString("hex");
  const script = buildWriteScript(ctx.project.root, normalized, content, {
    overwrite,
    backup,
    ...mode !== void 0 ? { mode } : {},
    backupPath,
    nonce
  });
  const run = await runFsExec(ctx, transport, script, "write " + normalized);
  const status = parseTagged(run.stdout, "__AGY_WRITE_STATUS__");
  if (status === "exists") {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      "remote file already exists and overwrite is false: " + normalized,
      "Pass overwrite:true to replace the file."
    );
  }
  if (status === "isdir") {
    throw new RemoteError("INVALID_ARGUMENT", "remote path is a directory: " + normalized);
  }
  if (status === "noparent") {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      "parent directory does not exist for " + normalized,
      "Create the parent directory first with remote_fs mkdir."
    );
  }
  if (status !== "ok") {
    throw new RemoteError(
      "INTERNAL",
      "write failed for " + normalized + ": " + tailText(run.stderr || "no status returned")
    );
  }
  const created = parseTagged(run.stdout, "__AGY_WRITE_CREATED__") === "1";
  const existed = parseTagged(run.stdout, "__AGY_WRITE_EXISTED__") === "1";
  const modeOut = parseTagged(run.stdout, "__AGY_WRITE_MODE__") ?? "";
  const result = { path: normalized, bytes, created };
  if (backup && existed) result.backupPath = backupPath;
  if (modeOut !== "") result.mode = normalizeMode(modeOut);
  return result;
}

// src/fs/index.ts
function createRemoteFs(ctx, transport) {
  return {
    read(paths, opts) {
      return runRead(ctx, transport, paths, opts);
    },
    write(path10, content, opts) {
      return runWrite(ctx, transport, path10, content, opts);
    },
    edit(edits, opts) {
      return runEdit(ctx, transport, edits, opts);
    },
    search(queries, opts) {
      return runSearch(ctx, transport, queries, opts);
    },
    fs(ops) {
      return runFsOps(ctx, transport, ops);
    }
  };
}

// src/jobs/index.ts
import crypto3 from "node:crypto";

// src/util/script.ts
var CWD_MISSING_SENTINEL = "__AGY_REMOTE_CWD_MISSING__";
var OUTSIDE_ROOT_SENTINEL = "__AGY_REMOTE_OUTSIDE_ROOT__";
var NO_TMUX_SENTINEL = "__AGY_REMOTE_NO_TMUX__";
function buildRootGuard(root, cwd) {
  const rootB64 = toBase64(root);
  const cwdB64 = toBase64(cwd);
  return [
    `cd -- "$(printf '%s' '${cwdB64}' | base64 -d)" 2>/dev/null || { echo '${CWD_MISSING_SENTINEL}' >&2; exit 126; }`,
    `R="$(printf '%s' '${rootB64}' | base64 -d)"`,
    `RP="$(cd -- "$R" 2>/dev/null && pwd -P)" || { echo '${CWD_MISSING_SENTINEL}' >&2; exit 126; }`,
    'if [ "$RP" = / ]; then RP=""; fi',
    'case "$(pwd -P)" in',
    '  "$RP"/*|"$RP") ;;',
    `  *) echo '${OUTSIDE_ROOT_SENTINEL}' >&2; exit 127 ;;`,
    "esac"
  ];
}
function buildExecScript(input) {
  const cmd = toBase64(input.command);
  return [
    ...buildRootGuard(input.root, input.cwd),
    `printf '%s' '${cmd}' | base64 -d | sh`,
    ""
  ].join("\n");
}
function buildShellWrapper(command, marker) {
  const cmd = toBase64(command);
  return [
    `{ eval "$(printf '%s' '${cmd}' | base64 -d)"`,
    "} 2>&1",
    `printf '\\n%s %s\\n' "${marker}" "$?"`,
    ""
  ].join("\n");
}
function buildShellInitCommand(root) {
  return `cd -- "$(printf '%s' '${toBase64(root)}' | base64 -d)"`;
}
function buildCapabilitiesScript() {
  return [
    `printf 'hostname=%s\\n' "$(hostname 2>/dev/null || echo unknown)"`,
    `printf 'user=%s\\n' "$(id -un 2>/dev/null || echo unknown)"`,
    `printf 'shell=%s\\n' "\${SHELL:-}"`,
    `printf 'home=%s\\n' "\${HOME:-}"`,
    "for t in tmux rg rsync base64 bash; do",
    `  if command -v "$t" >/dev/null 2>&1; then printf 'has_%s=1\\n' "$t"; else printf 'has_%s=0\\n' "$t"; fi`,
    "done",
    ""
  ].join("\n");
}

// src/jobs/index.ts
var JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
var READ_CAP_BYTES = 1024 * 1024;
var LIST_CAP = 200;
var HARD_MAX_CHARS = 9e3;
var NOT_FOUND = "__AGY_JOB_NOT_FOUND__";
var META_TAG = "__AGY_META__";
var STATUS_TAG = "__AGY_STATUS__";
var LOGBYTES_TAG = "__AGY_LOGBYTES__";
var JOB_TAG = "__AGY_JOB__";
var END_TAG = "__AGY_END__";
var TOTAL_TAG = "__AGY_TOTAL__";
var START_TAG = "__AGY_START__";
var LEN_TAG = "__AGY_LEN__";
var DATA_TAG = "__AGY_DATA__";
var CANCEL_TAG = "__AGY_CANCEL__";
function newJobId() {
  return `j${Date.now().toString(36)}${crypto3.randomBytes(4).toString("hex")}`;
}
function assertJobId(jobId) {
  if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `invalid job id: ${String(jobId)}`,
      "job ids come from remote_job_start / remote_job_list"
    );
  }
  return jobId;
}
function intArg(value, field, min) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new RemoteError("INVALID_ARGUMENT", `${field} must be an integer >= ${min}`);
  }
  return value;
}
function b64Line(key, value) {
  return `printf '%s\\n' '${key}=${toBase64(value)}' >> "$JOB_DIR/meta"`;
}
function parseMeta2(b64) {
  const meta = {};
  if (b64.trim() === "") return meta;
  let text;
  try {
    text = Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return meta;
  }
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawValue = line.slice(idx + 1).trim();
    let value;
    try {
      value = Buffer.from(rawValue, "base64").toString("utf8");
    } catch {
      continue;
    }
    switch (key) {
      case "jobId":
        meta.jobId = value;
        break;
      case "name":
        meta.name = value;
        break;
      case "cwd":
        meta.cwd = value;
        break;
      case "command":
        meta.command = value;
        break;
      case "host":
        meta.host = value;
        break;
      case "startedAt":
        meta.startedAt = value;
        break;
      case "runner":
        meta.runner = value === "tmux" ? "tmux" : "nohup";
        break;
      case "session":
        meta.session = value;
        break;
      case "setsid":
        meta.setsid = value === "1";
        break;
      default:
        break;
    }
  }
  return meta;
}
function statusFrom(statusText) {
  const trimmed = statusText.trim();
  if (trimmed === "") return { status: "running", exitCode: null };
  const code = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(code)) return { status: "unknown", exitCode: null };
  return { status: code === 0 ? "done" : "failed", exitCode: code };
}
function tailText2(text, max = 400) {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}
function createJobManager(ctx, transport) {
  const stateB64 = toBase64(ctx.remoteStateDir);
  const jobDirLine = (jobId) => `JOB_DIR="$(printf '%s' '${stateB64}' | base64 -d)/jobs/${jobId}"`;
  const runScript = async (script, what) => {
    const run = await transport.exec(script);
    if (run.timedOut) {
      throw new RemoteError("TIMEOUT", `${what} timed out`, "the remote host did not answer in time");
    }
    if (run.exitCode !== 0) {
      if (run.stderr.includes(CWD_MISSING_SENTINEL)) {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          `job working directory or project root does not exist on ${ctx.host.host}`,
          "the remote path does not exist or is not a directory"
        );
      }
      if (run.stderr.includes(OUTSIDE_ROOT_SENTINEL)) {
        throw new RemoteError(
          "PATH_OUTSIDE_ROOT",
          `job working directory resolved outside the project root "${ctx.project.root}"`,
          "the remote check uses `pwd -P`, so symlinks cannot escape the root"
        );
      }
      if (run.stderr.includes(NO_TMUX_SENTINEL)) {
        throw new RemoteError(
          "REMOTE_MISSING_TOOL",
          "tmux is not installed on the remote host",
          'use runner "nohup" (or "auto") instead'
        );
      }
      throw new RemoteError(
        "INTERNAL",
        `${what} failed (exit ${run.exitCode ?? "null"}): ${tailText2(run.stderr)}`,
        "check the remote state directory permissions"
      );
    }
    return run.stdout;
  };
  const infoFrom = (jobId, meta, statusText, logBytes, hasMeta) => {
    const { status, exitCode } = statusFrom(statusText);
    const info = {
      jobId,
      runner: meta.runner ?? "nohup",
      host: meta.host ?? ctx.host.host,
      cwd: meta.cwd ?? ctx.project.root,
      command: meta.command ?? "",
      startedAt: meta.startedAt ?? "",
      status: hasMeta ? status : "unknown",
      exitCode,
      logBytes
    };
    if (meta.name !== void 0 && meta.name !== "") info.name = meta.name;
    if (meta.session !== void 0 && meta.session !== "") info.session = meta.session;
    return info;
  };
  const readFields = (stdout) => {
    const fields = /* @__PURE__ */ new Map();
    for (const line of stdout.split("\n")) {
      for (const tag of [META_TAG, STATUS_TAG, LOGBYTES_TAG, TOTAL_TAG, START_TAG, LEN_TAG, DATA_TAG]) {
        if (line.startsWith(`${tag} `)) {
          fields.set(tag, line.slice(tag.length + 1));
        } else if (line === tag) {
          fields.set(tag, "");
        }
      }
    }
    return fields;
  };
  const assertFound = (stdout, jobId) => {
    if (stdout.includes(NOT_FOUND)) {
      throw new RemoteError(
        "JOB_NOT_FOUND",
        `job ${jobId} does not exist on ${ctx.host.host}`,
        "run remote_job_list to see the jobs on this host"
      );
    }
  };
  return {
    async start(opts) {
      const command = opts?.command;
      if (typeof command !== "string" || command.trim() === "") {
        throw new RemoteError("INVALID_ARGUMENT", "command must be a non-empty string");
      }
      if (command.includes("\0")) {
        throw new RemoteError("INVALID_ARGUMENT", "command must not contain a NUL byte");
      }
      const name = opts.name;
      if (name !== void 0 && (typeof name !== "string" || name.includes("\0"))) {
        throw new RemoteError("INVALID_ARGUMENT", "name must be a string without NUL bytes");
      }
      const want = opts.runner ?? ctx.project.jobRunner ?? "auto";
      if (want !== "auto" && want !== "tmux" && want !== "nohup") {
        throw new RemoteError("INVALID_ARGUMENT", 'runner must be "auto", "tmux" or "nohup"');
      }
      const cwd = assertInsideRoot(ctx.project.root, opts.cwd ?? ctx.project.root);
      const jobId = newJobId();
      const session = `agy-remote-${jobId}`;
      const startedAt = (/* @__PURE__ */ new Date()).toISOString();
      const cmdB64 = toBase64(command);
      const metaLines = [
        b64Line("jobId", jobId),
        b64Line("cwd", cwd),
        b64Line("command", command),
        b64Line("host", ctx.host.host),
        b64Line("startedAt", startedAt)
      ];
      if (name !== void 0) metaLines.push(b64Line("name", name));
      const script = [
        jobDirLine(jobId),
        'mkdir -p "$JOB_DIR" || exit 1',
        `printf '%s' '${cmdB64}' | base64 -d > "$JOB_DIR/cmd.sh" || exit 1`,
        ': > "$JOB_DIR/meta" || exit 1',
        ...metaLines,
        ...buildRootGuard(ctx.project.root, cwd),
        'RUNNER="sh \\"$JOB_DIR/cmd.sh\\" > \\"$JOB_DIR/log\\" 2>&1; echo \\$? > \\"$JOB_DIR/status\\""',
        "HAVE_TMUX=0",
        "if command -v tmux >/dev/null 2>&1; then HAVE_TMUX=1; fi",
        `if [ "$HAVE_TMUX" = 0 ] && [ '${want}' = tmux ]; then echo '${NO_TMUX_SENTINEL}' >&2; exit 127; fi`,
        `if [ "$HAVE_TMUX" = 1 ] && [ '${want}' != nohup ]; then`,
        `  tmux new-session -d -s '${session}' "$RUNNER" || exit 1`,
        `  printf '%s\\n' 'runner=${toBase64("tmux")}' 'session=${toBase64(session)}' >> "$JOB_DIR/meta"`,
        "  printf 'runner=tmux\\n'",
        "else",
        "  if command -v setsid >/dev/null 2>&1; then",
        '    setsid nohup sh -c "$RUNNER" >/dev/null 2>&1 &',
        `    printf '%s\\n' 'setsid=${toBase64("1")}' >> "$JOB_DIR/meta"`,
        "  else",
        '    nohup sh -c "$RUNNER" >/dev/null 2>&1 &',
        `    printf '%s\\n' 'setsid=${toBase64("0")}' >> "$JOB_DIR/meta"`,
        "  fi",
        `  printf '%s\\n' "$!" > "$JOB_DIR/pid"`,
        `  printf '%s\\n' 'runner=${toBase64("nohup")}' >> "$JOB_DIR/meta"`,
        "  printf 'runner=nohup\\n'",
        "fi",
        ""
      ].join("\n");
      const stdout = await runScript(script, "job start");
      const runner = stdout.includes("runner=tmux") ? "tmux" : "nohup";
      const info = {
        jobId,
        runner,
        host: ctx.host.host,
        cwd,
        command,
        startedAt,
        status: "running",
        exitCode: null,
        logBytes: 0
      };
      if (name !== void 0) info.name = name;
      if (runner === "tmux") info.session = session;
      return info;
    },
    async status(jobId) {
      const id = assertJobId(jobId);
      const script = [
        jobDirLine(id),
        `if [ ! -d "$JOB_DIR" ]; then printf '${NOT_FOUND}\\n'; exit 0; fi`,
        `printf '${META_TAG} '`,
        `if [ -f "$JOB_DIR/meta" ]; then base64 < "$JOB_DIR/meta" | tr -d '\\n'; fi`,
        "printf '\\n'",
        `printf '${STATUS_TAG} '`,
        `if [ -f "$JOB_DIR/status" ]; then tr -d ' \\n' < "$JOB_DIR/status"; fi`,
        "printf '\\n'",
        `printf '${LOGBYTES_TAG} '`,
        `if [ -f "$JOB_DIR/log" ]; then wc -c < "$JOB_DIR/log" | tr -d ' \\n'; else printf '0'; fi`,
        "printf '\\n'",
        ""
      ].join("\n");
      const stdout = await runScript(script, `job status ${id}`);
      assertFound(stdout, id);
      const fields = readFields(stdout);
      const metaB64 = fields.get(META_TAG) ?? "";
      const meta = parseMeta2(metaB64);
      const logBytes = Number.parseInt((fields.get(LOGBYTES_TAG) ?? "0").trim(), 10);
      return infoFrom(id, meta, fields.get(STATUS_TAG) ?? "", Number.isFinite(logBytes) ? logBytes : 0, metaB64 !== "");
    },
    async output(jobId, opts) {
      const id = assertJobId(jobId);
      if (opts?.offset !== void 0 && opts?.tailBytes !== void 0) {
        throw new RemoteError("INVALID_ARGUMENT", "offset and tailBytes are mutually exclusive");
      }
      const offset = opts?.offset !== void 0 ? intArg(opts.offset, "offset", 0) : 0;
      const tailBytes = opts?.tailBytes !== void 0 ? intArg(opts.tailBytes, "tailBytes", 1) : null;
      const maxCharsRaw = opts?.maxChars !== void 0 ? intArg(opts.maxChars, "maxChars", 1) : ctx.config.maxOutputChars;
      const maxChars = Math.min(maxCharsRaw, HARD_MAX_CHARS);
      const script = [
        jobDirLine(id),
        `if [ ! -d "$JOB_DIR" ]; then printf '${NOT_FOUND}\\n'; exit 0; fi`,
        'LOG="$JOB_DIR/log"',
        "TOTAL=0",
        `if [ -f "$LOG" ]; then TOTAL=$(wc -c < "$LOG" | tr -d ' \\n'); fi`,
        `START=${offset}`,
        `if [ 'tail' = '${tailBytes === null ? "offset" : "tail"}' ]; then`,
        `  START=$(( TOTAL - ${tailBytes ?? 0} ))`,
        '  if [ "$START" -lt 0 ]; then START=0; fi',
        "fi",
        "LEN=$(( TOTAL - START ))",
        'if [ "$LEN" -lt 0 ]; then LEN=0; fi',
        `if [ "$LEN" -gt ${READ_CAP_BYTES} ]; then LEN=${READ_CAP_BYTES}; fi`,
        `printf '${TOTAL_TAG} %s\\n' "$TOTAL"`,
        `printf '${START_TAG} %s\\n' "$START"`,
        `printf '${LEN_TAG} %s\\n' "$LEN"`,
        `printf '${STATUS_TAG} '`,
        `if [ -f "$JOB_DIR/status" ]; then tr -d ' \\n' < "$JOB_DIR/status"; fi`,
        "printf '\\n'",
        `printf '${DATA_TAG} '`,
        `if [ "$LEN" -gt 0 ]; then tail -c "+$(( START + 1 ))" "$LOG" | head -c "$LEN" | base64 | tr -d '\\n'; fi`,
        "printf '\\n'",
        ""
      ].join("\n");
      const stdout = await runScript(script, `job output ${id}`);
      assertFound(stdout, id);
      const fields = readFields(stdout);
      const total = Number.parseInt((fields.get(TOTAL_TAG) ?? "0").trim(), 10) || 0;
      const start = Number.parseInt((fields.get(START_TAG) ?? "0").trim(), 10) || 0;
      const len = Number.parseInt((fields.get(LEN_TAG) ?? "0").trim(), 10) || 0;
      const windowBytes = tailBytes === null ? Math.max(0, total - start) : Math.min(tailBytes, total);
      let text = Buffer.from((fields.get(DATA_TAG) ?? "").trim(), "base64").toString("utf8");
      let truncated = len < windowBytes;
      const slice = sliceOutput(text, maxChars);
      if (slice.truncated) {
        text = slice.text;
        truncated = true;
      }
      const { status, exitCode } = statusFrom(fields.get(STATUS_TAG) ?? "");
      return {
        text,
        totalBytes: total,
        returnedBytes: Buffer.byteLength(text, "utf8"),
        // Bytes read from the log for this window, before character slicing.
        windowBytes: len,
        truncated,
        status,
        exitCode
      };
    },
    async cancel(jobId) {
      const id = assertJobId(jobId);
      const script = [
        jobDirLine(id),
        `if [ ! -d "$JOB_DIR" ]; then printf '${NOT_FOUND}\\n'; exit 0; fi`,
        `if [ -f "$JOB_DIR/status" ]; then printf '${CANCEL_TAG} already-finished\\n'; exit 0; fi`,
        'META="$JOB_DIR/meta"',
        'RUNNER=""',
        'SESSION=""',
        "SETSID=0",
        'if [ -f "$META" ]; then',
        `  RUNNER=$(sed -n 's/^runner=//p' "$META" | head -n 1 | base64 -d 2>/dev/null)`,
        `  SESSION=$(sed -n 's/^session=//p' "$META" | head -n 1 | base64 -d 2>/dev/null)`,
        `  S=$(sed -n 's/^setsid=//p' "$META" | head -n 1 | base64 -d 2>/dev/null)`,
        '  if [ "$S" = 1 ]; then SETSID=1; fi',
        "fi",
        "DETAIL=unknown",
        'if [ "$RUNNER" = tmux ]; then',
        '  if command -v tmux >/dev/null 2>&1 && [ -n "$SESSION" ] && tmux has-session -t "$SESSION" 2>/dev/null; then',
        '    if tmux kill-session -t "$SESSION" 2>/dev/null; then DETAIL=tmux-session-killed; else DETAIL=tmux-kill-failed; fi',
        "  else",
        "    DETAIL=tmux-session-already-gone",
        "  fi",
        "else",
        '  PID=""',
        `  if [ -f "$JOB_DIR/pid" ]; then PID=$(tr -d ' \\n' < "$JOB_DIR/pid"); fi`,
        '  case "$PID" in',
        `    ''|*[!0-9]*) printf '${CANCEL_TAG} no-pid\\n'; printf '143' > "$JOB_DIR/status"; exit 0 ;;`,
        "  esac",
        "  KILLED=0",
        '  if [ "$SETSID" = 1 ]; then',
        '    if kill -TERM -- "-$PID" 2>/dev/null || kill -TERM "-$PID" 2>/dev/null; then KILLED=1; fi',
        "  fi",
        '  if [ "$KILLED" = 0 ]; then',
        '    if kill -TERM "$PID" 2>/dev/null; then KILLED=1; fi',
        "  fi",
        "  sleep 1",
        '  if [ "$SETSID" = 1 ]; then',
        '    kill -KILL -- "-$PID" 2>/dev/null || kill -KILL "-$PID" 2>/dev/null || true',
        "  else",
        '    kill -KILL "$PID" 2>/dev/null || true',
        "  fi",
        '  if [ "$KILLED" = 1 ]; then DETAIL=process-group-killed; else DETAIL=process-already-gone; fi',
        "fi",
        `printf '143' > "$JOB_DIR/status"`,
        `printf '${CANCEL_TAG} %s\\n' "$DETAIL"`,
        ""
      ].join("\n");
      const stdout = await runScript(script, `job cancel ${id}`);
      assertFound(stdout, id);
      const line = stdout.split("\n").find((l) => l.startsWith(`${CANCEL_TAG} `)) ?? "";
      const detail = line.slice(CANCEL_TAG.length + 1).trim() || "unknown";
      const cancelled = detail === "tmux-session-killed" || detail === "process-group-killed";
      return { jobId: id, cancelled, detail };
    },
    async list() {
      const script = [
        `JOBS="$(printf '%s' '${stateB64}' | base64 -d)/jobs"`,
        'if [ ! -d "$JOBS" ]; then exit 0; fi',
        "COUNT=0",
        'for D in "$JOBS"/*; do',
        '  [ -d "$D" ] || continue',
        "  COUNT=$(( COUNT + 1 ))",
        `  if [ "$COUNT" -gt ${LIST_CAP} ]; then break; fi`,
        `  printf '${JOB_TAG} %s\\n' "$(basename "$D")"`,
        `  printf '${META_TAG} '`,
        `  if [ -f "$D/meta" ]; then base64 < "$D/meta" | tr -d '\\n'; fi`,
        "  printf '\\n'",
        `  printf '${STATUS_TAG} '`,
        `  if [ -f "$D/status" ]; then tr -d ' \\n' < "$D/status"; fi`,
        "  printf '\\n'",
        `  printf '${LOGBYTES_TAG} '`,
        `  if [ -f "$D/log" ]; then wc -c < "$D/log" | tr -d ' \\n'; else printf '0'; fi`,
        "  printf '\\n'",
        `  printf '${END_TAG}\\n'`,
        "done",
        ""
      ].join("\n");
      const stdout = await runScript(script, "job list");
      const jobs = [];
      let current = null;
      for (const line of stdout.split("\n")) {
        if (line.startsWith(`${JOB_TAG} `)) {
          const id = line.slice(JOB_TAG.length + 1).trim();
          current = JOB_ID_RE.test(id) ? { id, metaB64: "", status: "", logBytes: 0 } : null;
          continue;
        }
        if (!current) continue;
        if (line === END_TAG) {
          const meta = parseMeta2(current.metaB64);
          jobs.push(infoFrom(current.id, meta, current.status, current.logBytes, current.metaB64 !== ""));
          current = null;
          continue;
        }
        if (line.startsWith(`${META_TAG} `)) current.metaB64 = line.slice(META_TAG.length + 1);
        else if (line.startsWith(`${STATUS_TAG} `)) current.status = line.slice(STATUS_TAG.length + 1);
        else if (line.startsWith(`${LOGBYTES_TAG} `)) {
          const n = Number.parseInt(line.slice(LOGBYTES_TAG.length + 1).trim(), 10);
          current.logBytes = Number.isFinite(n) ? n : 0;
        }
      }
      jobs.sort((a, b) => a.startedAt === b.startedAt ? a.jobId.localeCompare(b.jobId) : b.startedAt.localeCompare(a.startedAt));
      return jobs;
    }
  };
}

// src/sessions/index.ts
var SESSION_PREFIX = "agy-remote-";
var SESSION_NAME_RE = /^agy-remote-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
var NO_TMUX = "__AGY_NO_TMUX__";
var NOT_FOUND2 = "__AGY_SESSION_NOT_FOUND__";
var KILLED = "__AGY_KILLED__";
function tailText3(text, max = 300) {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}
function createSessionManager(ctx, transport) {
  const run = async (script, what) => {
    const result = await transport.exec(script);
    if (result.timedOut) {
      throw new RemoteError("TIMEOUT", `${what} timed out`, "the remote host did not answer in time");
    }
    if (result.stderr.includes(NO_TMUX)) {
      throw new RemoteError(
        "REMOTE_MISSING_TOOL",
        "tmux is not installed on the remote host",
        'sessions require tmux; jobs can still run with runner "nohup"'
      );
    }
    if (result.exitCode !== 0) {
      throw new RemoteError(
        "INTERNAL",
        `${what} failed (exit ${result.exitCode ?? "null"}): ${tailText3(result.stderr)}`
      );
    }
    return result.stdout;
  };
  return {
    async list() {
      const script = [
        "if ! command -v tmux >/dev/null 2>&1; then",
        `  echo '${NO_TMUX}' >&2; exit 127`,
        "fi",
        "tmux list-sessions -F '#{session_name} #{session_windows} #{session_created} #{session_attached}' 2>/dev/null || true",
        ""
      ].join("\n");
      const stdout = await run(script, "session list");
      const sessions = [];
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        const parts = trimmed.split(/\s+/);
        const name = parts[0] ?? "";
        if (!name.startsWith(SESSION_PREFIX)) continue;
        const windows = Number.parseInt(parts[1] ?? "", 10);
        const created = Number.parseInt(parts[2] ?? "", 10);
        const attached = Number.parseInt(parts[3] ?? "", 10);
        sessions.push({
          name,
          windows: Number.isFinite(windows) ? windows : 0,
          createdAt: Number.isFinite(created) ? new Date(created * 1e3).toISOString() : "",
          attached: Number.isFinite(attached) && attached > 0
        });
      }
      sessions.sort((a, b) => a.name.localeCompare(b.name));
      return sessions;
    },
    async kill(name) {
      if (typeof name !== "string" || !SESSION_NAME_RE.test(name)) {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          `refusing to kill "${String(name)}": only ${SESSION_PREFIX}* sessions are managed here`,
          `names must match ${SESSION_NAME_RE.source}`
        );
      }
      const script = [
        "if ! command -v tmux >/dev/null 2>&1; then",
        `  echo '${NO_TMUX}' >&2; exit 127`,
        "fi",
        `S="$(printf '%s' '${toBase64(name)}' | base64 -d)"`,
        'if tmux has-session -t "$S" 2>/dev/null; then',
        `  tmux kill-session -t "$S" && printf '${KILLED}\\n'`,
        "else",
        `  printf '${NOT_FOUND2}\\n'`,
        "fi",
        ""
      ].join("\n");
      const stdout = await run(script, `session kill ${name}`);
      if (stdout.includes(NOT_FOUND2)) {
        throw new RemoteError(
          "SESSION_NOT_FOUND",
          `tmux session ${name} does not exist on ${ctx.host.host}`,
          "run remote_session_list to see the managed sessions"
        );
      }
      return { name, killed: stdout.includes(KILLED), detail: "tmux session killed" };
    }
  };
}

// src/transport/index.ts
import { spawn } from "node:child_process";

// src/session/marker.ts
import crypto4 from "node:crypto";
function newMarker() {
  const nonce = crypto4.randomBytes(16).toString("hex");
  return { nonce, text: MARKER_PREFIX + nonce + "__" };
}
function findMarker(buffer, nonce, from = 0) {
  const re = new RegExp(MARKER_RE_SOURCE, "gm");
  re.lastIndex = Math.max(0, from);
  let match;
  while ((match = re.exec(buffer)) !== null) {
    const foundNonce = match[1];
    const code = match[2];
    if (foundNonce !== nonce || code === void 0) continue;
    const end = match.index + match[0].length;
    if (end >= buffer.length || buffer[end] !== "\n") return null;
    const exitCode = Number.parseInt(code, 10);
    if (!Number.isFinite(exitCode)) continue;
    return { index: match.index, length: match[0].length, exitCode };
  }
  return null;
}

// src/session/shell.ts
var DEFAULT_TIMEOUT_SEC = 300;
var TIMEOUT_NOTE = "shell was abandoned after a timeout: the remote command may still be running, and cwd/env were lost";
var RESPAWN_NOTE = "shell was abandoned after a previous timeout and recreated; cwd/env were lost";
var INIT_TIMEOUT_MS = 3e4;
var DEFAULT_OUTPUT_CAP_CHARS = 8 * 1024 * 1024;
var formatCapChars = (chars) => chars % (1024 * 1024) === 0 ? `${chars / (1024 * 1024)} MiB` : `${chars} chars`;
var capNote = (omitted, capChars) => `
… [agy-remote: omitted ${omitted} chars of shell output (${formatCapChars(capChars)} buffer cap); narrow the command, or use remote_job_start for large output]
`;
var withCapNote = (text, dropped, capChars) => dropped > 0 ? text + capNote(dropped, capChars) : text;
function createPersistentShell(deps) {
  const defaultTimeoutSec = deps.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const outputCapChars = deps.outputCapChars ?? DEFAULT_OUTPUT_CAP_CHARS;
  let proc = null;
  let buf = "";
  let stderrBuf = "";
  let closed = false;
  let tainted = false;
  let startedOnce = false;
  let needsInit = false;
  let droppedTotal = 0;
  let mustRespawn = false;
  let respawnAfterTimeout = false;
  let spawnCount = 0;
  let lastExit = null;
  let spawnError = null;
  let generation = 0;
  const waiters = /* @__PURE__ */ new Set();
  let queue = Promise.resolve();
  const wake = () => {
    for (const w of [...waiters]) w();
  };
  const respawnCount = () => Math.max(0, spawnCount - 1);
  const start = () => {
    buf = "";
    stderrBuf = "";
    closed = false;
    tainted = false;
    needsInit = true;
    droppedTotal = 0;
    lastExit = null;
    spawnError = null;
    startedOnce = true;
    spawnCount += 1;
    generation += 1;
    const gen = generation;
    let child;
    try {
      child = deps.spawn();
    } catch (err) {
      closed = true;
      throw new RemoteError(
        "SSH_CONNECT_FAILED",
        `failed to start the persistent shell: ${err instanceof Error ? err.message : String(err)}`,
        "check that the ssh binary exists and is executable"
      );
    }
    proc = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (gen !== generation) return;
      buf += chunk;
      if (buf.length > outputCapChars) {
        const cut = buf.length - outputCapChars;
        buf = buf.slice(cut);
        droppedTotal += cut;
      }
      wake();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (gen !== generation) return;
      stderrBuf += chunk;
      if (stderrBuf.length > 65536) stderrBuf = stderrBuf.slice(-32768);
    });
    child.stdin.on("error", () => {
    });
    child.on("error", (err) => {
      if (gen !== generation) return;
      spawnError = err;
      closed = true;
      wake();
    });
    child.on("close", (code, signal) => {
      if (gen !== generation) return;
      lastExit = { code, signal };
      closed = true;
      wake();
    });
  };
  const killLocal = () => {
    const child = proc;
    proc = null;
    generation += 1;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
    }
    try {
      child.kill("SIGKILL");
    } catch {
    }
  };
  const waitFor = async (nonce, from, fromDropped, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (; ; ) {
      const dropped = droppedTotal - fromDropped;
      const adjFrom = Math.max(0, from - dropped);
      const hit = findMarker(buf, nonce, adjFrom);
      if (hit) {
        const body = buf.slice(adjFrom, hit.index);
        const output = body.endsWith("\n") ? body.slice(0, -1) : body;
        buf = buf.slice(hit.index + hit.length + 1);
        return { kind: "ok", output, exitCode: hit.exitCode, dropped };
      }
      if (closed) return { kind: "closed" };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: "timeout", partial: buf.slice(adjFrom), dropped };
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          resolve();
        }, Math.min(remaining, 250));
        const waiter = () => {
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve();
        };
        waiters.add(waiter);
      });
    }
  };
  const tailText4 = (text) => {
    const trimmed = text.trim();
    return trimmed.length > 500 ? trimmed.slice(-500) : trimmed;
  };
  const send = (command) => {
    const child = proc;
    if (!child) throw new RemoteError("INTERNAL", "persistent shell is not available");
    const marker = newMarker();
    const wrapper = buildShellWrapper(command, marker.text);
    const from = buf.length;
    try {
      child.stdin.write(wrapper);
    } catch (err) {
      throw new RemoteError(
        "INTERNAL",
        `failed to write to the persistent shell: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return { nonce: marker.nonce, from, fromDropped: droppedTotal };
  };
  const initialise = async () => {
    const initCommand = deps.initCommand;
    if (!initCommand) return;
    const sent = send(initCommand);
    const waited = await waitFor(sent.nonce, sent.from, sent.fromDropped, INIT_TIMEOUT_MS);
    if (waited.kind === "ok" && waited.exitCode === 0) return;
    const stderr = stderrBuf;
    killLocal();
    closed = true;
    mustRespawn = true;
    respawnAfterTimeout = false;
    if (waited.kind === "ok") {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `the persistent shell could not enter the project root (initialisation exited ${waited.exitCode})`,
        tailText4(waited.output) || "check that the remote project root exists and is a directory"
      );
    }
    if (waited.kind === "timeout") {
      throw new RemoteError(
        "TIMEOUT",
        "the persistent shell did not answer its initialisation command in time",
        "the remote host may be slow, or a shell startup file may block the channel"
      );
    }
    throw deps.classify(stderr, lastExit?.code ?? null) ?? new RemoteError(
      "INTERNAL",
      `the persistent shell closed during initialisation (exit ${lastExit?.code ?? "null"})`,
      tailText4(stderr) || "the ssh channel was closed by the remote side"
    );
  };
  const runInternal = async (command, opts) => {
    if (typeof command !== "string" || command.trim() === "") {
      throw new RemoteError("INVALID_ARGUMENT", "command must be a non-empty string");
    }
    if (command.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "command must not contain a NUL byte");
    }
    const t0 = Date.now();
    const respawned = startedOnce && (mustRespawn || proc === null || closed) && respawnAfterTimeout;
    if (mustRespawn || proc === null || closed) {
      mustRespawn = false;
      respawnAfterTimeout = false;
      start();
    }
    if (!proc) {
      throw new RemoteError("INTERNAL", "persistent shell is not available");
    }
    if (needsInit) {
      needsInit = false;
      await initialise();
    }
    const sent = send(command);
    const timeoutSec = opts?.timeoutSec ?? defaultTimeoutSec;
    const timeoutMs = Math.max(1, Math.floor(timeoutSec * 1e3));
    const waited = await waitFor(sent.nonce, sent.from, sent.fromDropped, timeoutMs);
    const durationMs = Date.now() - t0;
    if (waited.kind === "ok") {
      const result = {
        output: withCapNote(waited.output, waited.dropped, outputCapChars),
        exitCode: waited.exitCode,
        durationMs,
        timedOut: false,
        shellRespawned: respawned
      };
      if (waited.dropped > 0) {
        result.truncated = true;
        result.omittedChars = waited.dropped;
      }
      if (respawned) result.note = RESPAWN_NOTE;
      return result;
    }
    if (waited.kind === "timeout") {
      tainted = true;
      mustRespawn = true;
      respawnAfterTimeout = true;
      killLocal();
      closed = true;
      return {
        output: withCapNote(waited.partial, waited.dropped, outputCapChars),
        exitCode: null,
        durationMs,
        timedOut: true,
        shellRespawned: false,
        note: TIMEOUT_NOTE,
        ...waited.dropped > 0 ? { truncated: true, omittedChars: waited.dropped } : {}
      };
    }
    mustRespawn = true;
    respawnAfterTimeout = false;
    const stderr = stderrBuf;
    const classified = deps.classify(stderr, lastExit?.code ?? null) ?? new RemoteError(
      "INTERNAL",
      `persistent shell closed unexpectedly (exit ${lastExit?.code ?? "null"}${lastExit?.signal ? `, signal ${lastExit.signal}` : ""})${spawnError ? `: ${spawnError.message}` : ""}`,
      stderr.trim() ? stderr.trim().slice(-500) : "the ssh channel was closed by the remote side"
    );
    proc = null;
    throw classified;
  };
  const enqueue = (fn) => {
    const result = queue.then(fn);
    queue = result.then(
      () => void 0,
      () => void 0
    );
    return result;
  };
  return {
    run(command, opts) {
      return enqueue(() => runInternal(command, opts));
    },
    async state() {
      const aliveNow = () => proc !== null && !closed && !tainted && !mustRespawn;
      if (!aliveNow()) {
        return { alive: false, cwd: "", respawnCount: respawnCount() };
      }
      let cwd = "";
      try {
        const probe = await enqueue(() => runInternal("pwd -P", { timeoutSec: 15 }));
        cwd = probe.output.trim();
      } catch {
        cwd = "";
      }
      return { alive: aliveNow(), cwd, respawnCount: respawnCount() };
    },
    async close() {
      mustRespawn = true;
      respawnAfterTimeout = false;
      tainted = true;
      closed = true;
      killLocal();
    }
  };
}

// src/transport/capped.ts
var STREAM_CAP_BYTES = 8 * 1024 * 1024;
var CappedStream = class {
  half;
  head = [];
  headBytes = 0;
  tail = Buffer.alloc(0);
  omittedBytes = 0;
  totalBytes = 0;
  constructor(capBytes = STREAM_CAP_BYTES) {
    this.half = Math.max(1, Math.floor(capBytes / 2));
  }
  push(chunk) {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    let rest = chunk;
    if (this.headBytes < this.half) {
      const take = Math.min(this.half - this.headBytes, rest.length);
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    const combined = this.tail.length === 0 ? rest : Buffer.concat([this.tail, rest]);
    if (combined.length > this.half) {
      const cut = combined.length - this.half;
      this.omittedBytes += cut;
      this.tail = Buffer.from(combined.subarray(cut));
    } else {
      this.tail = Buffer.from(combined);
    }
  }
  get omitted() {
    return this.omittedBytes;
  }
  get total() {
    return this.totalBytes;
  }
  /** Decoded text; `note` is inserted between head and tail when bytes were dropped. */
  text(note) {
    const headText = this.head.length > 0 ? Buffer.concat(this.head).toString("utf8") : "";
    const tailText4 = this.tail.length > 0 ? this.tail.toString("utf8") : "";
    if (this.omittedBytes === 0) return headText + tailText4;
    return headText + (note ? note(this.omittedBytes, this.totalBytes) : "") + tailText4;
  }
};

// src/transport/classify.ts
var AUTH_RE = /permission denied \(publickey|permission denied, please try again|authentication failed|no supported authentication methods|agent refused operation|too many authentication failures|no such identity/i;
var CONNECT_RE = /connect to host .* port \d+:|connection refused|connection timed out|no route to host|host key verification failed|kex_exchange_identification|connection reset by peer|closed by remote host|network is unreachable|could not resolve hostname|name or service not known/i;
var SSH_OWN_RE = /^ssh: |^OpenSSH_/m;
function tail(text, max = 400) {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}
function classifySshFailure(stderr, exitCode) {
  if (exitCode !== 255) return null;
  if (AUTH_RE.test(stderr)) {
    return new RemoteError(
      "SSH_AUTH_FAILED",
      `ssh authentication failed: ${tail(stderr)}`,
      "load the key into ssh-agent or point IdentityFile at it; password/interactive auth is disabled (BatchMode=yes)"
    );
  }
  if (CONNECT_RE.test(stderr) || SSH_OWN_RE.test(stderr)) {
    return new RemoteError(
      "SSH_CONNECT_FAILED",
      `ssh connection failed: ${tail(stderr)}`,
      "check host/port, network reachability and the known_hosts entry"
    );
  }
  return null;
}

// src/transport/control.ts
import crypto5 from "node:crypto";
import fs3 from "node:fs";
import os2 from "node:os";
import path7 from "node:path";
var CONTROL_PATH_SUFFIX = 58;
var CONTROL_DIR_MAX_LENGTH = 100;
function prepareDir(dir, uid) {
  try {
    fs3.mkdirSync(dir, { recursive: true, mode: 448 });
    fs3.chmodSync(dir, 448);
    const lstat = fs3.lstatSync(dir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    if (uid !== void 0 && fs3.statSync(dir).uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}
function resolveControlDir(stateDir, opts = {}) {
  const uid = opts.uid ?? process.getuid?.();
  const preferred = path7.join(stateDir, "cm");
  if (preferred.length + CONTROL_PATH_SUFFIX <= CONTROL_DIR_MAX_LENGTH) {
    if (prepareDir(preferred, uid)) return { dir: preferred, degraded: false };
  }
  const hash = crypto5.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  const fallback = path7.join(opts.tmpDir ?? os2.tmpdir(), `agy-remote-${uid ?? 0}-${hash}`);
  if (fallback.length + CONTROL_PATH_SUFFIX <= CONTROL_DIR_MAX_LENGTH && prepareDir(fallback, uid)) {
    return { dir: fallback, degraded: false };
  }
  return {
    dir: null,
    degraded: true,
    reason: `no usable ControlMaster directory (tried "${preferred}" and "${fallback}")`
  };
}

// src/transport/index.ts
var DEFAULT_EXEC_TIMEOUT_SEC = 300;
var MISSING_BASE64_RE = /base64: (?:command )?not found|base64: no such file|base64: not found/i;
var formatCap = (bytes) => bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;
var capNote2 = (name, capBytes) => (omitted, total) => `
… [agy-remote: omitted ${omitted} of ${total} bytes from ${name} (${formatCap(capBytes)} buffer cap); narrow the command, or write the output to a file and read it with remote_read / remote_job_output]
`;
function createSshTransport(ctx, opts) {
  const sshBinary = opts?.sshBinary ?? "ssh";
  const knownHostsFile = opts?.knownHostsFile;
  const streamCapBytes = opts?.streamCapBytes ?? STREAM_CAP_BYTES;
  const shellOutputCapChars = opts?.shellOutputCapChars;
  let controlPlan = null;
  const control = () => {
    if (!controlPlan) {
      controlPlan = resolveControlDir(ctx.stateDir);
      if (controlPlan.degraded) {
        process.stderr.write(
          `agy-remote: ControlMaster disabled (${controlPlan.reason ?? "no usable control directory"}); connections still work, only connection reuse is lost
`
        );
      }
    }
    return controlPlan;
  };
  const baseArgs = () => {
    const plan = control();
    const args = ["-T", "-o", "BatchMode=yes"];
    if (plan.dir) {
      args.push(
        "-o",
        "ControlMaster=auto",
        "-o",
        `ControlPersist=${ctx.config.controlPersistSec}s`,
        "-o",
        `ControlPath=${plan.dir}/%C`
      );
    }
    args.push(
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      `ConnectTimeout=${ctx.config.connectTimeoutSec}`,
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "LogLevel=ERROR"
    );
    if (knownHostsFile) args.push("-o", `UserKnownHostsFile=${knownHostsFile}`);
    if (ctx.host.identityFile) args.push("-i", ctx.host.identityFile);
    if (typeof ctx.host.port === "number") args.push("-p", String(ctx.host.port));
    if (ctx.host.user) args.push("-l", ctx.host.user);
    for (const extra of ctx.host.sshOptions ?? []) args.push("-o", extra);
    args.push(ctx.host.host);
    return args;
  };
  const runSsh = (tailArgs, script, timeoutSec) => new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(sshBinary, [...baseArgs(), ...tailArgs], {
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = new CappedStream(streamCapBytes);
    const stderr = new CappedStream(streamCapBytes);
    let timedOut = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const omittedBytes = stdout.omitted + stderr.omitted;
      resolve({
        stdout: stdout.text(capNote2("stdout", streamCapBytes)),
        stderr: stderr.text(capNote2("stderr", streamCapBytes)),
        code,
        timedOut,
        durationMs: Date.now() - t0,
        truncated: omittedBytes > 0,
        omittedBytes
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }, Math.max(1, Math.floor(timeoutSec * 1e3)));
    child.stdout.on("data", (chunk) => {
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr.push(chunk);
    });
    child.stdin.on("error", () => {
    });
    child.on("error", (err) => {
      stderr.push(Buffer.from(`
${err.message}`, "utf8"));
      finish(null);
    });
    child.on("close", (code) => finish(code));
    try {
      child.stdin.end(script);
    } catch {
    }
  });
  const assertCommand = (command) => {
    if (typeof command !== "string" || command.trim() === "") {
      throw new RemoteError("INVALID_ARGUMENT", "command must be a non-empty string");
    }
    if (command.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "command must not contain a NUL byte");
    }
  };
  let capsPromise = null;
  let shellInstance = null;
  const probe = () => {
    if (!capsPromise) {
      capsPromise = doProbe().catch((err) => {
        capsPromise = null;
        throw err;
      });
    }
    return capsPromise;
  };
  const doProbe = async () => {
    const run = await runSsh(["sh", "-s"], buildCapabilitiesScript(), ctx.config.connectTimeoutSec + 20);
    if (run.timedOut) {
      throw new RemoteError("TIMEOUT", "capability probe timed out", "the host did not answer in time");
    }
    const failure = classifySshFailure(run.stderr, run.code);
    if (failure) throw failure;
    if (run.code !== 0) {
      throw new RemoteError(
        "INTERNAL",
        `capability probe failed with exit ${run.code ?? "null"}: ${tail(run.stderr)}`
      );
    }
    const caps = {
      hostname: "",
      user: "",
      shell: "",
      tmux: false,
      rg: false,
      rsync: false,
      base64: false
    };
    let hasBash = false;
    for (const line of run.stdout.split("\n")) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx);
      const value = line.slice(idx + 1);
      switch (key) {
        case "hostname":
          caps.hostname = value;
          break;
        case "user":
          caps.user = value;
          break;
        case "shell":
          caps.shell = value;
          break;
        case "has_tmux":
          caps.tmux = value === "1";
          break;
        case "has_rg":
          caps.rg = value === "1";
          break;
        case "has_rsync":
          caps.rsync = value === "1";
          break;
        case "has_base64":
          caps.base64 = value === "1";
          break;
        case "has_bash":
          hasBash = value === "1";
          break;
        default:
          break;
      }
    }
    return { caps, hasBash };
  };
  const transport = {
    kind: "ssh",
    async exec(command, opts2) {
      assertCommand(command);
      const root = ctx.project.root;
      const cwd = assertInsideRoot(root, opts2?.cwd ?? root);
      const script = buildExecScript({ root, cwd, command });
      const timeoutSec = opts2?.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC;
      const run = await runSsh(["sh", "-s"], script, timeoutSec);
      if (run.timedOut) {
        const timedOut = {
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: null,
          durationMs: run.durationMs,
          timedOut: true,
          remoteMayStillRun: true
        };
        if (run.truncated) {
          timedOut.truncated = true;
          timedOut.omittedBytes = run.omittedBytes;
        }
        return timedOut;
      }
      const failure = classifySshFailure(run.stderr, run.code);
      if (failure) throw failure;
      if (run.stderr.includes(CWD_MISSING_SENTINEL)) {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          `remote cwd or project root does not exist (or cannot be entered): cwd "${cwd}", root "${root}"`,
          "the remote path does not exist or is not a directory"
        );
      }
      if (run.stderr.includes(OUTSIDE_ROOT_SENTINEL)) {
        throw new RemoteError(
          "PATH_OUTSIDE_ROOT",
          `remote cwd "${cwd}" resolved outside the project root "${root}"`,
          "the remote check uses `pwd -P`, so symlinks cannot escape the root"
        );
      }
      if (MISSING_BASE64_RE.test(run.stderr)) {
        throw new RemoteError(
          "REMOTE_MISSING_TOOL",
          "the remote host has no `base64`, which this transport requires",
          "install coreutils on the remote host"
        );
      }
      const result = {
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: run.code,
        durationMs: run.durationMs,
        timedOut: false,
        remoteMayStillRun: false
      };
      if (run.truncated) {
        result.truncated = true;
        result.omittedBytes = run.omittedBytes;
      }
      return result;
    },
    async shell() {
      if (shellInstance) return shellInstance;
      const resolvedShell = ctx.project.shell ?? ((await probe()).hasBash ? "bash" : "sh");
      shellInstance = createPersistentShell({
        spawn: () => spawn(sshBinary, [...baseArgs(), resolvedShell], {
          stdio: ["pipe", "pipe", "pipe"]
        }),
        classify: classifySshFailure,
        // A fresh channel starts in the login shell's $HOME; enter the project
        // root first (re-applied after every timeout respawn).
        initCommand: buildShellInitCommand(ctx.project.root),
        ...shellOutputCapChars !== void 0 ? { outputCapChars: shellOutputCapChars } : {}
      });
      return shellInstance;
    },
    async capabilities() {
      return (await probe()).caps;
    },
    async close() {
      const shell = shellInstance;
      shellInstance = null;
      if (shell) await shell.close();
    }
  };
  return transport;
}

// src/runtime.ts
var JOB_RUNNERS2 = /* @__PURE__ */ new Set(["auto", "tmux", "nohup"]);
function createRuntime(opts) {
  const workspacePath = path8.resolve(opts.workspacePath);
  const stateDir = resolveStateDir(workspacePath, opts.env);
  let config = null;
  let ctx = null;
  let transport = null;
  let transportKey = "";
  let transportCtx = null;
  let jobManager = null;
  let sessionManager = null;
  let fsLayer = null;
  const remoteHomeCache = /* @__PURE__ */ new Map();
  const describe = (err) => {
    if (err instanceof RemoteError) return `${err.code}: ${err.message}`;
    return err instanceof Error ? err.message : String(err);
  };
  const transportKeyOf = (c) => JSON.stringify([
    c.stateDir,
    c.host,
    c.project.root,
    c.remoteStateDir,
    c.config.connectTimeoutSec,
    c.config.controlPersistSec
  ]);
  const hostHint = (name) => `add "${name}" as a concrete Host in ~/.ssh/config, or declare it in config.hosts (hosts.<alias>.host)`;
  const probeRemoteHome = async (c) => {
    const key = JSON.stringify([c.stateDir, c.host]);
    const cached = remoteHomeCache.get(key);
    if (cached) return cached;
    const probeCtx = {
      ...c,
      project: { host: c.project.host, root: "/" },
      remoteStateDir: "/tmp"
    };
    const probe = createSshTransport(probeCtx);
    try {
      const run = await probe.exec('printf %s "$HOME"');
      if (run.exitCode !== 0) {
        throw new RemoteError(
          "SSH_CONNECT_FAILED",
          `cannot read the remote home directory (exit ${run.exitCode ?? "null"}): ${run.stderr.trim().slice(-300)}`,
          "check the remote login shell and that $HOME is set"
        );
      }
      const home = run.stdout.trim();
      if (home === "" || !path8.posix.isAbsolute(home)) {
        throw new RemoteError(
          "SSH_CONNECT_FAILED",
          `remote $HOME is not an absolute path: "${home}"`,
          "set HOME for the remote login shell"
        );
      }
      remoteHomeCache.set(key, home);
      return home;
    } finally {
      await probe.close();
    }
  };
  const verifyRemoteRoot = async (c, root) => {
    const probeCtx = {
      ...c,
      project: { host: c.project.host, root: "/" },
      remoteStateDir: "/tmp"
    };
    const probe = createSshTransport(probeCtx);
    try {
      const command = `R="$(printf '%s' '${toBase64(root)}' | base64 -d)"; test -d "$R" && cd -- "$R" 2>/dev/null && pwd -P`;
      const run = await probe.exec(command);
      if (run.exitCode !== 0 || run.stdout.trim() === "") {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          `remote root "${root}" is not an existing, enterable directory on ${c.host.host}`,
          "check the path: it must exist, be a directory, and be enterable by the ssh user"
        );
      }
    } finally {
      await probe.close();
    }
  };
  const expandRemoteStateDir = async (c) => {
    const raw = c.config.remoteStateDir;
    if (raw === "~" || raw.startsWith("~/")) {
      const home = await probeRemoteHome(c);
      const rest = raw === "~" ? "" : raw.slice(2);
      const joined = rest === "" ? home : `${home.replace(/\/+$/, "")}/${rest}`;
      return path8.posix.normalize(joined);
    }
    if (!path8.posix.isAbsolute(raw)) {
      throw new RemoteError(
        "CONFIG_INVALID",
        `config.remoteStateDir: must be absolute or start with "~/" (got "${raw}")`
      );
    }
    return path8.posix.normalize(raw);
  };
  const buildContext = async (cfg, mapping, hostRef) => {
    const base = {
      workspacePath,
      stateDir,
      config: cfg,
      host: hostRef,
      project: mapping,
      remoteStateDir: "/",
      readOnly: mapping.readOnly ?? false
    };
    const remoteStateDir = await expandRemoteStateDir(base);
    return { ...base, remoteStateDir };
  };
  const hostRefFor = (name, cfg, sshHosts) => {
    const declared = cfg.hosts[name];
    if (declared) return declared;
    if (sshHosts.includes(name)) return { host: name };
    throw new RemoteError("HOST_NOT_ALLOWED", `host "${name}" is not allowed`, hostHint(name));
  };
  const assertHostAllowed = (name, cfg, sshHosts) => {
    if (!isHostAllowed(name, cfg, sshHosts)) {
      throw new RemoteError(
        "HOST_NOT_ALLOWED",
        `host "${name}" is not in the allowlist`,
        `${hostHint(name)}; config.allowHosts narrows the allowlist further when set`
      );
    }
  };
  const degradedContext = () => ({
    workspacePath,
    stateDir,
    config: config ?? defaultConfig(),
    host: { host: "" },
    project: { host: "", root: "" },
    remoteStateDir: "",
    readOnly: false
  });
  const resolve = async () => {
    const cfg = await loadConfig(stateDir);
    config = cfg;
    const mapping = resolveProject(cfg, workspacePath);
    const sshHosts = await listSshConfigHosts();
    assertHostAllowed(mapping.host, cfg, sshHosts);
    const hostRef = hostRefFor(mapping.host, cfg, sshHosts);
    const next = await buildContext(cfg, mapping, hostRef);
    ctx = next;
    return next;
  };
  const dropTransport = async () => {
    const old = transport;
    transport = null;
    transportKey = "";
    transportCtx = null;
    jobManager = null;
    sessionManager = null;
    fsLayer = null;
    if (old) {
      try {
        await old.close();
      } catch {
      }
    }
  };
  const getTransport = async () => {
    const current = ctx ?? await resolve();
    const key = transportKeyOf(current);
    if (!transport || key !== transportKey || transportCtx === null) {
      await dropTransport();
      transport = createSshTransport(current);
      transportKey = key;
      transportCtx = current;
    }
    return transport;
  };
  const connect = async (args) => {
    let cfg;
    try {
      cfg = await loadConfig(stateDir);
    } catch (err) {
      if (err instanceof RemoteError && err.code === "CONFIG_MISSING") {
        cfg = defaultConfig();
      } else {
        throw err;
      }
    }
    const sshHosts = await listSshConfigHosts();
    const existing = cfg.projects[workspacePath] ?? cfg.projects[path8.resolve(workspacePath)] ?? cfg.projects["default"];
    const wanted = args.host ?? cfg.defaultHost ?? existing?.host;
    if (typeof wanted !== "string" || wanted.trim() === "") {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        "host is required",
        "pass host (a concrete ~/.ssh/config alias or a host declared in config.hosts)"
      );
    }
    assertHostAllowed(wanted, cfg, sshHosts);
    const hostRef = hostRefFor(wanted, cfg, sshHosts);
    const root = args.root ?? existing?.root;
    if (typeof root !== "string" || root.trim() === "") {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        "root is required (absolute remote path)",
        "pass root, e.g. /home/user/project"
      );
    }
    if (root.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "root must not contain a NUL byte");
    }
    if (!path8.posix.isAbsolute(root)) {
      throw new RemoteError("INVALID_ARGUMENT", `root must be an absolute remote path: ${root}`);
    }
    if (args.jobRunner !== void 0 && !JOB_RUNNERS2.has(args.jobRunner)) {
      throw new RemoteError("INVALID_ARGUMENT", 'jobRunner must be "auto", "tmux" or "nohup"');
    }
    const normRoot = path8.posix.normalize(root).replace(/\/+$/, "") || "/";
    const mapping = {
      host: wanted,
      root: normRoot,
      readOnly: args.readOnly ?? existing?.readOnly ?? false
    };
    const denyExec = args.denyExec ?? existing?.denyExec;
    if (denyExec !== void 0) mapping.denyExec = denyExec;
    const shell = args.shell ?? existing?.shell;
    if (shell !== void 0) mapping.shell = shell;
    const jobRunner = args.jobRunner ?? existing?.jobRunner;
    if (jobRunner !== void 0) mapping.jobRunner = jobRunner;
    const draft = {
      workspacePath,
      stateDir,
      config: cfg,
      host: hostRef,
      project: mapping,
      remoteStateDir: "/",
      readOnly: mapping.readOnly ?? false
    };
    await verifyRemoteRoot(draft, normRoot);
    const remoteStateDir = await expandRemoteStateDir(draft);
    cfg.projects[workspacePath] = mapping;
    await saveConfig(stateDir, cfg);
    config = cfg;
    await dropTransport();
    const next = { ...draft, remoteStateDir };
    ctx = next;
    return next;
  };
  const status = async () => {
    try {
      const current = await resolve();
      const active = await getTransport();
      const capabilities = await active.capabilities();
      return {
        context: current,
        capabilities,
        connected: true,
        mode: "remote",
        readOnly: current.readOnly
      };
    } catch (err) {
      const fallback = ctx ?? degradedContext();
      return {
        context: fallback,
        capabilities: null,
        connected: false,
        mode: "remote",
        readOnly: fallback.readOnly,
        error: describe(err)
      };
    }
  };
  let auditLog = null;
  let auditEnabled = null;
  const audit = {
    async append(entry) {
      let enabled = defaultConfig().audit;
      try {
        const cfg = config ?? await loadConfig(stateDir);
        config = cfg;
        enabled = cfg.audit;
      } catch {
      }
      if (!auditLog || auditEnabled !== enabled) {
        auditLog = createAuditLog(stateDir, enabled);
        auditEnabled = enabled;
      }
      await auditLog.append(entry);
    }
  };
  return {
    resolve,
    connect,
    status,
    async transport() {
      return getTransport();
    },
    async jobs() {
      const active = await getTransport();
      if (!jobManager) {
        jobManager = createJobManager(transportCtx ?? (ctx ?? await resolve()), active);
      }
      return jobManager;
    },
    async sessions() {
      const active = await getTransport();
      if (!sessionManager) {
        sessionManager = createSessionManager(transportCtx ?? (ctx ?? await resolve()), active);
      }
      return sessionManager;
    },
    async fs() {
      const active = await getTransport();
      if (!fsLayer) {
        fsLayer = createRemoteFs(transportCtx ?? (ctx ?? await resolve()), active);
      }
      return fsLayer;
    },
    audit,
    sliceOutput(text, maxChars) {
      const cap = maxChars ?? config?.maxOutputChars ?? defaultConfig().maxOutputChars;
      return sliceOutput(text, cap);
    }
  };
}

// src/tools/schema.ts
var TOOL_SUMMARY_PROPERTY = {
  type: "string",
  description: "Host-injected one-line summary of this call. Ignored by the server."
};
function objectSchema(properties, required = []) {
  const schema = {
    type: "object",
    properties: { ...properties, toolSummary: TOOL_SUMMARY_PROPERTY },
    additionalProperties: false
  };
  if (required.length > 0) schema.required = [...required];
  return schema;
}

// src/tools/common.ts
var HARD_MAX_OUTPUT_CHARS2 = 9e3;
var DEFAULT_MAX_OUTPUT_CHARS2 = 8e3;
var FOOTER_RESERVE_CHARS = 400;
var JOB_HEADER_RESERVE_CHARS = 600;
var MAX_AUDIT_COMMAND_CHARS = 500;
var MAX_FILE_BYTES = 5 * 1024 * 1024;
var HOW_NARROW = "Re-run with a narrower command (pipe to head/tail), or page job logs with remote_job_output offset/tailBytes.";
function clampOutputChars(value) {
  if (!Number.isFinite(value)) return DEFAULT_MAX_OUTPUT_CHARS2;
  const rounded = Math.floor(value);
  if (rounded <= 0) return DEFAULT_MAX_OUTPUT_CHARS2;
  return Math.min(rounded, HARD_MAX_OUTPUT_CHARS2);
}
async function outputBudget(runtime) {
  try {
    const resolved = await runtime.resolve();
    return clampOutputChars(resolved.config.maxOutputChars);
  } catch {
    return DEFAULT_MAX_OUTPUT_CHARS2;
  }
}
function textResult(text) {
  return { content: [{ type: "text", text }] };
}
function jsonText(value) {
  return JSON.stringify(value, null, 2) ?? "null";
}
function finalizeOutput(runtime, body, cap, how) {
  const reserve = Math.min(FOOTER_RESERVE_CHARS, Math.max(0, Math.floor(cap / 4)));
  const slice = runtime.sliceOutput(body, Math.max(1, cap - reserve));
  let text = slice.text;
  if (slice.truncated) {
    text += `
[truncated] ${slice.omittedChars} of ${slice.originalChars} chars omitted (payload cap ${cap}). ${how}`;
  }
  if (text.length > cap) text = text.slice(0, cap);
  return { text, truncated: slice.truncated };
}
async function jsonResult(ctx, value) {
  const cap = await outputBudget(ctx.runtime);
  const { text } = finalizeOutput(ctx.runtime, jsonText(value), cap, HOW_NARROW);
  return textResult(text);
}
function structuredObjectSchema(properties, required = []) {
  return objectSchema(properties, required);
}
async function requireRemoteFs(runtime) {
  if (typeof runtime.fs !== "function") {
    throw new RemoteError(
      "INTERNAL",
      "remote file layer is unavailable (Runtime.fs is not implemented)",
      "Use a runtime that provides Runtime.fs() (agy-remote M2 core)."
    );
  }
  return await runtime.fs();
}
async function assertNotReadOnly(runtime, action) {
  const resolved = await runtime.resolve();
  if (resolved.readOnly === true) {
    throw new RemoteError(
      "READ_ONLY",
      `remote is read-only; ${action} is refused`,
      "Re-run remote_connect with readOnly:false to allow writes."
    );
  }
  return resolved;
}
async function assertExecAllowed(runtime) {
  let resolved;
  try {
    resolved = await runtime.resolve();
  } catch {
    return null;
  }
  if (resolved.readOnly === true && resolved.project.denyExec === true) {
    throw new RemoteError(
      "READ_ONLY",
      "command execution is refused: project is read-only and denyExec is enabled",
      "Re-run remote_connect with readOnly:false (or denyExec:false) to allow commands."
    );
  }
  return resolved;
}
function describeError3(err) {
  if (err instanceof RemoteError) return `[${err.code}] ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}
function formatErrorText(err) {
  if (err instanceof RemoteError) {
    const hint = err.hint !== void 0 && err.hint !== "" ? `
Hint: ${err.hint}` : "";
    return `[${err.code}] ${err.message}${hint}`;
  }
  if (err instanceof Error) return `[INTERNAL] ${err.message}`;
  return `[INTERNAL] ${String(err)}`;
}
async function errorResult(ctx, err) {
  const cap = await outputBudget(ctx.runtime);
  const { text } = finalizeOutput(
    ctx.runtime,
    formatErrorText(err),
    cap,
    "Fix the reported problem and call the tool again."
  );
  return { content: [{ type: "text", text }], isError: true };
}
function defineTool(def) {
  const handler = async (args, ctx) => {
    try {
      return await def.handler(args, ctx);
    } catch (err) {
      ctx.log(`${def.name} failed: ${describeError3(err)}`);
      return await errorResult(ctx, err);
    }
  };
  return { ...def, handler };
}
function requireString2(args, key, hint) {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be a non-empty string`, hint);
  }
  return value;
}
function optionalString(args, key) {
  const value = args[key];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string") {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must not be empty`);
  }
  return value;
}
function optionalBoolean(args, key) {
  const value = args[key];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "boolean") {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be a boolean`);
  }
  return value;
}
function optionalNumber(args, key, opts = {}) {
  const value = args[key];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be a number`);
  }
  if (opts.integer === true && !Number.isInteger(value)) {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be an integer`);
  }
  if (opts.min !== void 0 && value < opts.min) {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be >= ${opts.min}`);
  }
  if (opts.max !== void 0 && value > opts.max) {
    throw new RemoteError("INVALID_ARGUMENT", `"${key}" must be <= ${opts.max}`);
  }
  return value;
}
function optionalEnum(args, key, allowed) {
  const value = args[key];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${key}" must be one of: ${allowed.join(", ")}`,
      `Pass one of: ${allowed.map((item) => `"${item}"`).join(", ")}.`
    );
  }
  return value;
}
function requireEnum(args, key, allowed) {
  const value = optionalEnum(args, key, allowed);
  if (value === void 0) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${key}" must be one of: ${allowed.join(", ")}`,
      `Pass one of: ${allowed.map((item) => `"${item}"`).join(", ")}.`
    );
  }
  return value;
}
function requireArray(args, key, min, max) {
  const value = args[key];
  if (!Array.isArray(value)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${key}" must be an array`,
      `Pass an array with ${min}-${max} items.`
    );
  }
  if (value.length < min || value.length > max) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${key}" must contain ${min}-${max} items (got ${value.length})`
    );
  }
  return value;
}
function requireStringItem(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RemoteError("INVALID_ARGUMENT", `${label} must be a non-empty string`);
  }
  return value;
}
function requireObject(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RemoteError("INVALID_ARGUMENT", `${label} must be an object`);
  }
  return value;
}
function requireStringAllowEmpty(args, key) {
  const value = args[key];
  if (typeof value !== "string") {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${key}" must be a string`,
      `Pass "${key}" as a string (it may be empty).`
    );
  }
  return value;
}
var IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function requireIdentifier(args, key) {
  const value = requireString2(args, key);
  if (!IDENTIFIER_RE.test(value)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${key}" contains characters that are not allowed`,
      "Use the exact id returned by remote_job_list / remote_session_list (letters, digits and . _ - : only)."
    );
  }
  return value;
}
async function currentHost(ctx) {
  try {
    return (await ctx.runtime.resolve()).host.host;
  } catch {
    return "unknown";
  }
}
async function auditBase(ctx, plan) {
  let host = "unknown";
  let cwd = plan.cwd;
  try {
    const resolved = await ctx.runtime.resolve();
    host = resolved.host.host;
    if (cwd === void 0) cwd = resolved.project.root;
  } catch {
  }
  const entry = { ts: (/* @__PURE__ */ new Date()).toISOString(), tool: plan.tool, host };
  if (cwd !== void 0) entry.cwd = cwd;
  if (plan.command !== void 0) {
    entry.command = redactCommand(plan.command, MAX_AUDIT_COMMAND_CHARS);
  }
  if (plan.jobId !== void 0) entry.jobId = plan.jobId;
  if (plan.session !== void 0) entry.session = plan.session;
  if (plan.path !== void 0) entry.path = plan.path;
  if (plan.bytes !== void 0) entry.bytes = plan.bytes;
  return entry;
}
async function appendAudit(ctx, entry) {
  try {
    await ctx.runtime.audit.append(entry);
  } catch (err) {
    ctx.log(`audit append failed: ${describeError3(err)}`);
  }
}
async function runAudited(ctx, plan, run, render) {
  const startedAt = Date.now();
  const base = await auditBase(ctx, plan);
  try {
    const value = await run();
    const { body, how, extra } = render(value, base);
    const cap = await outputBudget(ctx.runtime);
    const { text, truncated } = finalizeOutput(ctx.runtime, body, cap, how);
    const entry = { ...base, ...extra, durationMs: Date.now() - startedAt, truncated };
    await appendAudit(ctx, entry);
    return textResult(text);
  } catch (err) {
    await appendAudit(ctx, { ...base, durationMs: Date.now() - startedAt, error: describeError3(err) });
    throw err;
  }
}
function section(title, body) {
  return `--- ${title} ---
${body === "" ? "(empty)" : body}`;
}
function formatExitCode(exitCode) {
  return exitCode === null ? "unknown (killed locally before an exit code was seen)" : String(exitCode);
}

// src/tools/connection.ts
var JOB_RUNNERS3 = ["auto", "tmux", "nohup"];
function contextSummary(ctx) {
  return {
    workspacePath: ctx.workspacePath,
    stateDir: ctx.stateDir,
    remoteStateDir: ctx.remoteStateDir,
    host: ctx.host.host,
    user: ctx.host.user ?? null,
    port: ctx.host.port ?? null,
    root: ctx.project.root,
    readOnly: ctx.readOnly,
    denyExec: ctx.project.denyExec ?? false,
    shell: ctx.project.shell ?? null,
    jobRunner: ctx.project.jobRunner ?? "auto",
    maxOutputChars: ctx.config.maxOutputChars,
    audit: ctx.config.audit
  };
}
var statusTool = defineTool({
  name: "remote_status",
  description: "Report the remote host, project root, read-only mode and probed capabilities for this workspace. Call it first when unsure where the session is attached.",
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const report = await ctx.runtime.status();
    const payload = {
      connected: report.connected,
      mode: report.mode,
      ...contextSummary(report.context),
      capabilities: report.capabilities ?? null
    };
    if (report.error !== void 0) payload.error = report.error;
    return await jsonResult(ctx, payload);
  }
});
var connectTool = defineTool({
  name: "remote_connect",
  description: "Create or update this workspace project mapping: which allowed SSH host, which remote root, read-only mode, shell and job runner. Omitted fields keep their current value.",
  inputSchema: objectSchema({
    host: { type: "string", description: "SSH host alias from ~/.ssh/config or plugin config hosts." },
    root: { type: "string", description: "Absolute remote project root; every remote path must stay inside it." },
    readOnly: { type: "boolean", description: "true refuses write and destructive operations with READ_ONLY." },
    denyExec: {
      type: "boolean",
      description: "With readOnly, also refuse command tools (exec, shell, job start)."
    },
    shell: { type: "string", description: "Remote shell for the persistent shell (default bash, else sh)." },
    jobRunner: {
      type: "string",
      enum: [...JOB_RUNNERS3],
      description: "Background job runner: auto (tmux when present), tmux or nohup."
    }
  }),
  handler: async (args, ctx) => {
    const connect = {};
    const host = optionalString(args, "host");
    if (host !== void 0) connect.host = host;
    const root = optionalString(args, "root");
    if (root !== void 0) connect.root = root;
    const readOnly = optionalBoolean(args, "readOnly");
    if (readOnly !== void 0) connect.readOnly = readOnly;
    const denyExec = optionalBoolean(args, "denyExec");
    if (denyExec !== void 0) connect.denyExec = denyExec;
    const shell = optionalString(args, "shell");
    if (shell !== void 0) connect.shell = shell;
    const jobRunner = optionalEnum(args, "jobRunner", JOB_RUNNERS3);
    if (jobRunner !== void 0) connect.jobRunner = jobRunner;
    const resolved = await ctx.runtime.connect(connect);
    return await jsonResult(ctx, contextSummary(resolved));
  }
});
var shellStateTool = defineTool({
  name: "remote_shell_state",
  description: "Report the persistent shell: whether it is alive, its remote cwd and how often it was respawned after a timeout.",
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const transport = await ctx.runtime.transport();
    const shell = await transport.shell();
    const state = await shell.state();
    const host = await currentHost(ctx);
    return await jsonResult(ctx, {
      host,
      alive: state.alive,
      cwd: state.cwd,
      respawnCount: state.respawnCount
    });
  }
});

// src/tools/edit.ts
function parseHunk(value, label) {
  const obj = requireObject(value, label);
  const target = requireString2(obj, "target", `${label}: pass the exact text to replace.`);
  const replacement = requireStringAllowEmpty(obj, "replacement");
  const startLine = optionalNumber(obj, "startLine", { min: 1, integer: true });
  const endLine = optionalNumber(obj, "endLine", { min: 1, integer: true });
  if (startLine !== void 0 && endLine !== void 0 && startLine > endLine) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `${label}: startLine ${startLine} is greater than endLine ${endLine}`
    );
  }
  const replaceAll = optionalBoolean(obj, "replaceAll");
  const hunk = { target, replacement };
  if (startLine !== void 0) hunk.startLine = startLine;
  if (endLine !== void 0) hunk.endLine = endLine;
  if (replaceAll !== void 0) hunk.replaceAll = replaceAll;
  return hunk;
}
function parseEditSpec(value, index) {
  const label = `edits[${index}]`;
  const obj = requireObject(value, label);
  const path10 = requireString2(obj, "path", "Pass a remote file path inside the project root.");
  const hasCreate = obj.create !== void 0 && obj.create !== null;
  const hasHunks = obj.hunks !== void 0 && obj.hunks !== null;
  if (hasCreate && hasHunks) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `${label}: "create" and "hunks" are mutually exclusive`,
      "Pass either create (new file content) or hunks (target/replacement edits)."
    );
  }
  if (!hasCreate && !hasHunks) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `${label}: provide either "create" or "hunks"`,
      'Use create:"..." for a new file, or hunks:[{target, replacement}] for edits.'
    );
  }
  if (hasCreate) {
    return { path: path10, create: requireStringAllowEmpty(obj, "create") };
  }
  if (!Array.isArray(obj.hunks) || obj.hunks.length === 0) {
    throw new RemoteError("INVALID_ARGUMENT", `${label}: "hunks" must be a non-empty array`);
  }
  const hunks = obj.hunks.map((hunk, hunkIndex) => parseHunk(hunk, `${label}.hunks[${hunkIndex}]`));
  return { path: path10, hunks };
}
function plannedBytes(edits) {
  let total = 0;
  for (const edit of edits) {
    if (edit.create !== void 0) total += Buffer.byteLength(edit.create, "utf8");
    for (const hunk of edit.hunks ?? []) total += Buffer.byteLength(hunk.replacement, "utf8");
  }
  return total;
}
function capAuditPath(edits) {
  const joined = edits.map((edit) => edit.path).join(", ");
  return joined.length > 500 ? `${joined.slice(0, 497)}...` : joined;
}
function limitDiff(runtime, diff, limit) {
  if (diff.length <= limit) return diff;
  const reserve = 160;
  const slice = runtime.sliceOutput(diff, Math.max(1, limit - reserve));
  let text = `${slice.text}
[diff truncated] ${slice.omittedChars} of ${slice.originalChars} chars omitted (per-file diff limit ${limit} chars); read the file with remote_read or split the edit.`;
  if (text.length > limit) text = text.slice(0, limit);
  return text;
}
function formatEditBody(result, host, runtime, cap, flags) {
  const totalFiles = result.files.length;
  const perFileLimit = Math.max(800, totalFiles > 0 ? Math.floor(cap / totalFiles) : cap);
  const lines = [`remote_edit — host=${host}`, `files: ${totalFiles}`];
  lines.push(
    `dryRun: ${flags.dryRun}${flags.dryRun ? " — no files were written (未落盘)" : ""}`
  );
  lines.push(`committed: ${result.committed}`);
  lines.push(`rolledBack: ${result.rolledBack}`);
  const errors = result.files.filter((file) => file.error !== void 0 && file.error !== "").length;
  if (errors > 0) lines.push(`errors: ${errors}`);
  result.files.forEach((file, index) => {
    lines.push(`--- file ${index + 1}/${totalFiles}: ${file.path} ---`);
    lines.push(
      `applied=${file.applied} created=${file.created} bytesBefore=${file.bytesBefore} bytesAfter=${file.bytesAfter}`
    );
    if (file.error !== void 0 && file.error !== "") lines.push(`error: ${file.error}`);
    if (file.diff !== "") {
      lines.push(limitDiff(runtime, file.diff, perFileLimit));
    } else {
      lines.push("(no diff)");
    }
  });
  if (result.verify !== void 0) {
    const verify = result.verify;
    lines.push("--- verify ---");
    lines.push(`command: ${verify.command}`);
    lines.push(`exit code: ${formatExitCode(verify.exitCode)}`);
    lines.push(`timed out: ${verify.timedOut ? "yes" : "no"}`);
    lines.push("--- verify output ---");
    lines.push(verify.output === "" ? "(empty)" : verify.output);
  }
  return lines.join("\n");
}
var editTool = defineTool({
  name: "remote_edit",
  description: "Stage hunk-based edits or file creates for 1-50 files, diff each file, then commit atomically (rollback by default on failure). dryRun returns diffs without writing. Refused in read-only mode.",
  inputSchema: structuredObjectSchema(
    {
      edits: {
        type: "array",
        description: "Edit specs: {path, hunks?: [{target, replacement, startLine?, endLine?, replaceAll?}], create?}; create and hunks are mutually exclusive.",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            hunks: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  target: { type: "string" },
                  replacement: { type: "string" },
                  startLine: { type: "integer" },
                  endLine: { type: "integer" },
                  replaceAll: { type: "boolean" }
                },
                required: ["target", "replacement"],
                additionalProperties: false
              }
            },
            create: { type: "string" }
          },
          required: ["path"],
          additionalProperties: false
        }
      },
      dryRun: { type: "boolean", description: "Return diffs only; write nothing." },
      bestEffort: {
        type: "boolean",
        description: "Keep successful files and report per-file errors instead of rolling back."
      },
      verify: { type: "string", description: "Optional command run in the project root after commit." },
      verifyTimeoutSec: { type: "integer", description: "Verify timeout in seconds (1-3600)." }
    },
    ["edits"]
  ),
  handler: async (args, ctx) => {
    const rawEdits = requireArray(args, "edits", 1, 50);
    const edits = rawEdits.map((item, index) => parseEditSpec(item, index));
    const dryRun = optionalBoolean(args, "dryRun");
    const bestEffort = optionalBoolean(args, "bestEffort");
    const verify = optionalString(args, "verify");
    const verifyTimeoutSec = optionalNumber(args, "verifyTimeoutSec", { min: 1, max: 3600, integer: true });
    const opts = {};
    if (dryRun !== void 0) opts.dryRun = dryRun;
    if (bestEffort !== void 0) opts.bestEffort = bestEffort;
    if (verify !== void 0) opts.verify = verify;
    if (verifyTimeoutSec !== void 0) opts.verifyTimeoutSec = verifyTimeoutSec;
    const auditPath = capAuditPath(edits);
    const planned = plannedBytes(edits);
    const cap = await outputBudget(ctx.runtime);
    return await runAudited(
      ctx,
      { tool: "remote_edit", path: auditPath, bytes: planned },
      async () => {
        await assertNotReadOnly(ctx.runtime, "remote_edit");
        const fs4 = await requireRemoteFs(ctx.runtime);
        return await fs4.edit(edits, opts);
      },
      (result, base) => {
        const totalAfter = result.files.reduce((sum, file) => sum + file.bytesAfter, 0);
        return {
          body: formatEditBody(result, base.host, ctx.runtime, cap, { dryRun: dryRun === true }),
          how: "Re-call remote_edit with fewer files/hunks to inspect the remaining diffs; use remote_read for full contents.",
          extra: {
            path: result.files.length === 1 && result.files[0] !== void 0 ? result.files[0].path : auditPath,
            bytes: totalAfter,
            dryRun: dryRun === true
          }
        };
      }
    );
  }
});

// src/tools/exec.ts
function execBody(result, host, cwd) {
  const lines = [
    `remote_exec — host=${host} cwd=${cwd ?? "(project root)"}`,
    `exit code: ${formatExitCode(result.exitCode)}`,
    `duration: ${result.durationMs} ms`
  ];
  if (result.timedOut) {
    lines.push("timed out: yes — local ssh was killed; the remote command may still be running");
  } else if (result.remoteMayStillRun) {
    lines.push("warning: the remote command may still be running");
  }
  lines.push(section("stdout", result.stdout));
  lines.push(section("stderr", result.stderr));
  return lines.join("\n");
}
var execTool = defineTool({
  name: "remote_exec",
  description: "Run one command in a fresh SSH channel (no state kept) and return exit code, duration, stdout and stderr. Use remote_shell_exec when cwd or environment must persist.",
  inputSchema: objectSchema(
    {
      command: { type: "string", description: "Shell command to run on the remote host." },
      cwd: { type: "string", description: "Remote working directory; must resolve inside the project root." },
      timeoutSec: { type: "integer", description: "Local timeout in seconds (1-3600). Does not kill the remote process." }
    },
    ["command"]
  ),
  handler: async (args, ctx) => {
    const command = requireString2(args, "command", 'Pass a non-empty shell command, for example "git status".');
    const cwd = optionalString(args, "cwd");
    const timeoutSec = optionalNumber(args, "timeoutSec", { min: 1, max: 3600, integer: true });
    return await runAudited(
      ctx,
      { tool: "remote_exec", command, ...cwd !== void 0 ? { cwd } : {} },
      async () => {
        await assertExecAllowed(ctx.runtime);
        const transport = await ctx.runtime.transport();
        return await transport.exec(command, {
          ...cwd !== void 0 ? { cwd } : {},
          ...timeoutSec !== void 0 ? { timeoutSec } : {}
        });
      },
      (result, base) => ({
        body: execBody(result, base.host, base.cwd),
        how: HOW_NARROW,
        extra: { exitCode: result.exitCode }
      })
    );
  }
});
function shellBody(result, host, root) {
  const lines = [
    `remote_shell_exec — host=${host} root=${root ?? "(unknown)"} (persistent shell)`,
    `exit code: ${formatExitCode(result.exitCode)}`,
    `duration: ${result.durationMs} ms`
  ];
  if (result.timedOut) {
    lines.push("timed out: yes — the shell was abandoned; the remote command may still be running");
  }
  if (result.shellRespawned) {
    lines.push("shell respawned: yes — cwd and environment were lost");
  }
  if (result.note !== void 0 && result.note !== "") {
    lines.push(`note: ${result.note}`);
  }
  lines.push(section("output (stdout+stderr merged)", result.output));
  return lines.join("\n");
}
var shellExecTool = defineTool({
  name: "remote_shell_exec",
  description: "Run one command in the persistent shell so cwd and environment carry over between calls. Output is stdout and stderr merged in order.",
  inputSchema: objectSchema(
    {
      command: { type: "string", description: "Shell command to run in the persistent shell." },
      timeoutSec: { type: "integer", description: "Local timeout in seconds (1-3600). On timeout the shell is abandoned and rebuilt." }
    },
    ["command"]
  ),
  handler: async (args, ctx) => {
    const command = requireString2(args, "command", 'Pass a non-empty shell command, for example "cd build && make".');
    const timeoutSec = optionalNumber(args, "timeoutSec", { min: 1, max: 3600, integer: true });
    return await runAudited(
      ctx,
      { tool: "remote_shell_exec", command },
      async () => {
        await assertExecAllowed(ctx.runtime);
        const transport = await ctx.runtime.transport();
        const shell = await transport.shell();
        return await shell.run(command, timeoutSec !== void 0 ? { timeoutSec } : void 0);
      },
      (result, base) => ({
        body: shellBody(result, base.host, base.cwd),
        how: HOW_NARROW,
        extra: { exitCode: result.exitCode }
      })
    );
  }
});

// src/tools/fs.ts
var FS_OPS2 = ["stat", "list", "mkdir", "mv", "rm", "exists"];
var MUTATING_OPS2 = /* @__PURE__ */ new Set(["mkdir", "mv", "rm"]);
var FS_HOW = "Re-call remote_fs with fewer ops; use stat/exists or list subdirectories to narrow.";
function parseOp(value, index) {
  const label = `ops[${index}]`;
  const obj = requireObject(value, label);
  const op = requireEnum(obj, "op", FS_OPS2);
  const path10 = requireString2(obj, "path", "Pass a remote path inside the project root.");
  const to = optionalString(obj, "to");
  const recursive = optionalBoolean(obj, "recursive");
  if (op === "mv" && to === void 0) {
    throw new RemoteError("INVALID_ARGUMENT", `${label}: "to" is required for mv`, 'Pass the destination path in "to".');
  }
  if (op !== "mv" && to !== void 0) {
    throw new RemoteError("INVALID_ARGUMENT", `${label}: "to" is only valid for mv`);
  }
  const parsed = { op, path: path10 };
  if (to !== void 0) parsed.to = to;
  if (recursive !== void 0) parsed.recursive = recursive;
  return parsed;
}
function formatFsBody(results, host) {
  const lines = [`remote_fs — host=${host} ops=${results.length}`];
  results.forEach((result, index) => {
    lines.push(`--- op ${index + 1}: ${result.op} ${result.path} ---`);
    lines.push(`ok: ${result.ok}`);
    if (result.detail !== void 0 && result.detail !== "") lines.push(`detail: ${result.detail}`);
    if (result.stat !== void 0) {
      const stat = result.stat;
      const parts = [`path=${stat.path}`, `name=${stat.name}`, `type=${stat.type}`];
      if (stat.bytes !== void 0) parts.push(`bytes=${stat.bytes}`);
      if (stat.mode !== void 0) parts.push(`mode=${stat.mode}`);
      if (stat.mtime !== void 0) parts.push(`mtime=${stat.mtime}`);
      lines.push(`stat: ${parts.join(" ")}`);
    }
    if (result.entries !== void 0) {
      if (result.entries.length === 0) {
        lines.push("entries: (empty)");
      } else {
        lines.push(`entries (${result.entries.length}):`);
        for (const entry of result.entries) {
          const parts = [entry.name, entry.type];
          if (entry.bytes !== void 0) parts.push(`${entry.bytes}b`);
          if (entry.mode !== void 0) parts.push(`mode=${entry.mode}`);
          if (entry.mtime !== void 0) parts.push(`mtime=${entry.mtime}`);
          lines.push(`  ${parts.join("  ")}`);
        }
      }
    }
  });
  return lines.join("\n");
}
function capAuditPath2(ops) {
  const joined = ops.map((op) => op.path).join(", ");
  return joined.length > 500 ? `${joined.slice(0, 497)}...` : joined;
}
var fsTool = defineTool({
  name: "remote_fs",
  description: 'Run 1-20 remote filesystem ops inside the project root (stat, list, mkdir, mv, rm, exists). rm is non-recursive unless recursive:true; mv requires "to". mkdir/mv/rm are refused in read-only mode.',
  inputSchema: structuredObjectSchema(
    {
      ops: {
        type: "array",
        description: "FS ops: {op: stat|list|mkdir|mv|rm|exists, path, to? (mv only), recursive?}. rm is non-recursive unless recursive:true.",
        items: {
          type: "object",
          properties: {
            op: { type: "string", enum: [...FS_OPS2] },
            path: { type: "string" },
            to: { type: "string" },
            recursive: { type: "boolean" }
          },
          required: ["op", "path"],
          additionalProperties: false
        }
      }
    },
    ["ops"]
  ),
  handler: async (args, ctx) => {
    const rawOps = requireArray(args, "ops", 1, 20);
    const ops = rawOps.map((item, index) => parseOp(item, index));
    const mutating = ops.some((op) => MUTATING_OPS2.has(op.op));
    const auditPath = capAuditPath2(ops);
    const runOps = async () => {
      if (mutating) await assertNotReadOnly(ctx.runtime, "remote_fs mkdir/mv/rm");
      const fs4 = await requireRemoteFs(ctx.runtime);
      return await fs4.fs(ops);
    };
    if (!mutating) {
      const results = await runOps();
      const host = await currentHost(ctx);
      const cap = await outputBudget(ctx.runtime);
      const { text } = finalizeOutput(ctx.runtime, formatFsBody(results, host), cap, FS_HOW);
      return textResult(text);
    }
    return await runAudited(
      ctx,
      { tool: "remote_fs", path: auditPath, bytes: 0 },
      runOps,
      (results, base) => ({
        body: formatFsBody(results, base.host),
        how: FS_HOW,
        extra: {
          path: results.length === 1 && results[0] !== void 0 ? results[0].path : auditPath
        }
      })
    );
  }
});

// src/tools/jobs.ts
var JOB_RUNNERS4 = ["auto", "tmux", "nohup"];
var jobStartTool = defineTool({
  name: "remote_job_start",
  description: "Start a long-running command as a detached background job (tmux, or nohup when tmux is missing) and return its jobId immediately. Poll with remote_job_status and read the log with remote_job_output.",
  inputSchema: objectSchema(
    {
      command: { type: "string", description: "Command to run detached on the remote host." },
      cwd: { type: "string", description: "Remote working directory; must resolve inside the project root." },
      name: { type: "string", description: "Optional human-readable label for the job." },
      runner: {
        type: "string",
        enum: [...JOB_RUNNERS4],
        description: "auto (tmux when present), tmux or nohup."
      }
    },
    ["command"]
  ),
  handler: async (args, ctx) => {
    const command = requireString2(args, "command", 'Pass a non-empty command, for example "npm test".');
    const cwd = optionalString(args, "cwd");
    const name = optionalString(args, "name");
    const runner = optionalEnum(args, "runner", JOB_RUNNERS4);
    return await runAudited(
      ctx,
      { tool: "remote_job_start", command, ...cwd !== void 0 ? { cwd } : {} },
      async () => {
        await assertExecAllowed(ctx.runtime);
        const jobs = await ctx.runtime.jobs();
        return await jobs.start({
          command,
          ...cwd !== void 0 ? { cwd } : {},
          ...name !== void 0 ? { name } : {},
          ...runner !== void 0 ? { runner } : {}
        });
      },
      (info) => ({
        body: jsonText(info),
        how: HOW_NARROW,
        extra: { jobId: info.jobId }
      })
    );
  }
});
var jobStatusTool = defineTool({
  name: "remote_job_status",
  description: "Report one background job: status (running/done/failed), exit code, runner, cwd, start time and log size.",
  inputSchema: objectSchema(
    { jobId: { type: "string", description: "Job id from remote_job_start or remote_job_list." } },
    ["jobId"]
  ),
  handler: async (args, ctx) => {
    const jobId = requireIdentifier(args, "jobId");
    const jobs = await ctx.runtime.jobs();
    const info = await jobs.status(jobId);
    return await jsonResult(ctx, info);
  }
});
var jobOutputTool = defineTool({
  name: "remote_job_output",
  description: "Read a slice of a job log: from a byte offset, or the last N bytes. The reply always states totalBytes, how many bytes were returned and how to continue.",
  inputSchema: objectSchema(
    {
      jobId: { type: "string", description: "Job id from remote_job_start or remote_job_list." },
      offset: { type: "integer", description: "Byte offset to read from. Mutually exclusive with tailBytes." },
      tailBytes: { type: "integer", description: "Read the last N bytes instead of using offset." },
      maxChars: { type: "integer", description: "Payload cap for this reply (100-9000, default from config)." }
    },
    ["jobId"]
  ),
  handler: async (args, ctx) => {
    const jobId = requireIdentifier(args, "jobId");
    const offset = optionalNumber(args, "offset", { min: 0, integer: true });
    const tailBytes = optionalNumber(args, "tailBytes", { min: 1, integer: true });
    const requestedMax = optionalNumber(args, "maxChars", { min: 100, integer: true });
    if (offset !== void 0 && tailBytes !== void 0) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        '"offset" and "tailBytes" are mutually exclusive',
        "Pass only one of them: offset to page forward, tailBytes to read the end."
      );
    }
    const configMax = await outputBudget(ctx.runtime);
    const cap = requestedMax === void 0 ? configMax : Math.min(requestedMax, HARD_MAX_OUTPUT_CHARS2);
    const coreMax = Math.max(100, cap - JOB_HEADER_RESERVE_CHARS);
    const jobs = await ctx.runtime.jobs();
    const out = await jobs.output(jobId, {
      ...offset !== void 0 ? { offset } : {},
      ...tailBytes !== void 0 ? { tailBytes } : {},
      maxChars: coreMax
    });
    const host = await currentHost(ctx);
    const windowBytes = out.windowBytes ?? out.returnedBytes;
    const start = offset ?? (tailBytes !== void 0 ? Math.max(0, out.totalBytes - windowBytes) : 0);
    const end = Math.min(out.totalBytes, start + windowBytes);
    const hasMore = out.truncated || end < out.totalBytes;
    const tailHint = Math.max(1, Math.min(2e3, out.totalBytes));
    const lines = [
      `remote_job_output — job ${jobId} on ${host}`,
      `status: ${out.status}`,
      `exit code: ${out.exitCode === null ? "n/a" : String(out.exitCode)}`,
      `log: totalBytes=${out.totalBytes} returnedBytes=${out.returnedBytes} window=bytes[${start},${end})`,
      "--- log ---",
      out.text,
      "--- end of log ---"
    ];
    if (hasMore) {
      lines.push("--- next ---");
      lines.push(`more bytes available: remote_job_output jobId="${jobId}" offset=${end}`);
      lines.push(`read the tail instead: remote_job_output jobId="${jobId}" tailBytes=${tailHint}`);
    }
    const how = `Re-call remote_job_output with jobId="${jobId}" offset=${end} (or tailBytes=${tailHint}); totalBytes=${out.totalBytes}, returnedBytes=${out.returnedBytes}.`;
    const { text } = finalizeOutput(ctx.runtime, lines.join("\n"), cap, how);
    return textResult(text);
  }
});
var jobCancelTool = defineTool({
  name: "remote_job_cancel",
  description: "Cancel a background job (kills the tmux session or the nohup process group) and report what was done.",
  inputSchema: objectSchema(
    { jobId: { type: "string", description: "Job id from remote_job_start or remote_job_list." } },
    ["jobId"]
  ),
  handler: async (args, ctx) => {
    const jobId = requireIdentifier(args, "jobId");
    return await runAudited(
      ctx,
      { tool: "remote_job_cancel", jobId },
      async () => {
        const jobs = await ctx.runtime.jobs();
        return await jobs.cancel(jobId);
      },
      (result, base) => ({
        body: [
          `remote_job_cancel — job ${result.jobId} on ${base.host}`,
          `cancelled: ${result.cancelled}`,
          `detail: ${result.detail}`
        ].join("\n"),
        how: HOW_NARROW,
        extra: { jobId: result.jobId }
      })
    );
  }
});
var jobListTool = defineTool({
  name: "remote_job_list",
  description: "List the background jobs known on the remote host, including jobs started by earlier plugin sessions.",
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const jobs = await ctx.runtime.jobs();
    const list = await jobs.list();
    return await jsonResult(ctx, { count: list.length, jobs: list });
  }
});

// src/tools/read.ts
var ENCODINGS = ["utf8", "base64"];
function parseRanges(args, pathCount) {
  const raw = args.ranges;
  if (raw === void 0 || raw === null) return void 0;
  if (!Array.isArray(raw)) {
    throw new RemoteError("INVALID_ARGUMENT", '"ranges" must be an array of {startLine?, endLine?}');
  }
  if (raw.length !== pathCount) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"ranges" must have the same length as "paths" (paths=${pathCount}, ranges=${raw.length})`,
      'Pass one range object per path (use {} for a whole-file read), or omit "ranges".'
    );
  }
  return raw.map((item, index) => {
    const obj = requireObject(item, `ranges[${index}]`);
    const startLine = optionalNumber(obj, "startLine", { min: 1, integer: true });
    const endLine = optionalNumber(obj, "endLine", { min: 1, integer: true });
    if (startLine !== void 0 && endLine !== void 0 && startLine > endLine) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `ranges[${index}]: startLine ${startLine} is greater than endLine ${endLine}`
      );
    }
    const range = {};
    if (startLine !== void 0) range.startLine = startLine;
    if (endLine !== void 0) range.endLine = endLine;
    return range;
  });
}
function formatReadResult(result) {
  const lines = [
    `--- ${result.path} ---`,
    `bytes=${result.bytes} truncated=${result.truncated} binary=${result.binary} encoding=${result.encoding}`
  ];
  if (result.lines !== void 0) lines.push(`lines=${result.lines}`);
  if (result.error !== void 0 && result.error !== "") {
    lines.push(`error: ${result.error}`);
    if (result.binary && result.encoding === "utf8") {
      lines.push('hint: binary file refused; pass encoding:"base64" to read the raw bytes.');
    }
    if (/size|limit|large|exceed|byte/i.test(result.error)) {
      lines.push('hint: read the file in chunks with "ranges" or a lower maxBytesPerFile (5 MB per file max).');
    }
  }
  if (result.truncated) {
    lines.push(
      `note: content truncated at ${result.bytes} bytes; narrow with "ranges" or raise maxBytesPerFile (5 MB max).`
    );
  }
  if (result.content !== "") {
    lines.push(result.encoding === "base64" ? "--- content (base64) ---" : "--- content ---");
    lines.push(result.content);
  } else if (result.error === void 0 || result.error === "") {
    lines.push("(empty)");
  }
  return lines.join("\n");
}
var readTool = defineTool({
  name: "remote_read",
  description: "Batch-read remote files (1-20), whole or 1-based inclusive line ranges. Binary files are refused unless encoding is base64; directories report an error (use remote_fs list).",
  inputSchema: structuredObjectSchema(
    {
      paths: {
        type: "array",
        items: { type: "string", description: "Remote file path." },
        description: "Remote file paths (1-20), relative to root or absolute inside it."
      },
      ranges: {
        type: "array",
        items: {
          type: "object",
          properties: {
            startLine: { type: "integer", description: "First line (1-based, inclusive)." },
            endLine: { type: "integer", description: "Last line (1-based, inclusive)." }
          },
          additionalProperties: false
        },
        description: "Optional line ranges, same length and order as paths; 1-based closed intervals."
      },
      maxBytesPerFile: {
        type: "integer",
        description: "Per-file byte cap (1-5242880, default 5 MB)."
      },
      encoding: {
        type: "string",
        enum: [...ENCODINGS],
        description: "utf8 (default, refuses binary) or base64 (raw bytes as base64)."
      }
    },
    ["paths"]
  ),
  handler: async (args, ctx) => {
    const rawPaths = requireArray(args, "paths", 1, 20);
    const paths = rawPaths.map((item, index) => requireStringItem(item, `paths[${index}]`));
    const ranges = parseRanges(args, paths.length);
    const requestedMax = optionalNumber(args, "maxBytesPerFile", { min: 1, integer: true });
    if (requestedMax !== void 0 && requestedMax > MAX_FILE_BYTES) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `"maxBytesPerFile" ${requestedMax} exceeds the 5 MB per-file limit (${MAX_FILE_BYTES} bytes)`,
        'Read the file in chunks with "ranges" or lower maxBytesPerFile.'
      );
    }
    const encoding = optionalEnum(args, "encoding", ENCODINGS) ?? "utf8";
    const opts = {
      encoding,
      maxBytesPerFile: requestedMax === void 0 ? MAX_FILE_BYTES : requestedMax
    };
    if (ranges !== void 0) opts.ranges = ranges;
    const fs4 = await requireRemoteFs(ctx.runtime);
    const results = await fs4.read(paths, opts);
    const host = await currentHost(ctx);
    const cap = await outputBudget(ctx.runtime);
    const body = [`remote_read — host=${host} files=${results.length}`, ...results.map(formatReadResult)].join(
      "\n"
    );
    const how = 'Re-call remote_read with fewer paths, narrower "ranges", or encoding:"base64" for binary files.';
    const { text } = finalizeOutput(ctx.runtime, body, cap, how);
    return textResult(text);
  }
});

// src/tools/search.ts
var QUERY_TYPES2 = ["text", "regex", "glob", "files_with_matches", "count"];
function parseQuery(value, index) {
  const label = `queries[${index}]`;
  const obj = requireObject(value, label);
  const type = requireEnum(obj, "type", QUERY_TYPES2);
  const pattern = requireString2(obj, "pattern", "Pass a non-empty search pattern.");
  const path10 = optionalString(obj, "path");
  const glob = optionalString(obj, "glob");
  const caseSensitive = optionalBoolean(obj, "caseSensitive");
  const contextLines = optionalNumber(obj, "contextLines", { min: 0, integer: true });
  const maxResults = optionalNumber(obj, "maxResults", { min: 1, max: 1e3, integer: true });
  const query = { type, pattern };
  if (path10 !== void 0) query.path = path10;
  if (glob !== void 0) query.glob = glob;
  if (caseSensitive !== void 0) query.caseSensitive = caseSensitive;
  if (contextLines !== void 0) query.contextLines = contextLines;
  if (maxResults !== void 0) query.maxResults = maxResults;
  return query;
}
function formatHit(hit) {
  if (hit.count !== void 0) return `${hit.path}: ${hit.count}`;
  if (hit.line !== void 0) return `${hit.path}:${hit.line}: ${hit.text ?? ""}`;
  if (hit.text !== void 0 && hit.text !== "") return `${hit.path}: ${hit.text}`;
  return hit.path;
}
function formatSearchBody(results, host) {
  const lines = [`remote_search — host=${host} queries=${results.length}`];
  results.forEach((result, index) => {
    const query = result.query;
    const parts = [`type=${query.type}`, `pattern=${JSON.stringify(query.pattern)}`];
    if (query.path !== void 0) parts.push(`path=${query.path}`);
    if (query.glob !== void 0) parts.push(`glob=${query.glob}`);
    lines.push(`=== query ${index + 1}: ${parts.join(" ")} ===`);
    lines.push(`engine=${result.engine} hits=${result.hits.length} truncated=${result.truncated}`);
    if (result.error !== void 0 && result.error !== "") lines.push(`error: ${result.error}`);
    if (result.hits.length === 0 && (result.error === void 0 || result.error === "")) {
      lines.push("(no matches)");
    }
    for (const hit of result.hits) lines.push(formatHit(hit));
    if (result.truncated) {
      lines.push(
        `note: hits truncated by maxResults${query.maxResults !== void 0 ? ` (${query.maxResults})` : ""}; narrow the pattern/path/glob or raise maxResults (max 1000).`
      );
    }
  });
  return lines.join("\n");
}
var searchTool = defineTool({
  name: "remote_search",
  description: "Search remote files in one batch (1-20 queries: text, regex, glob, files_with_matches or count). Uses rg when available (engine field says rg or grep); respects project defaults. Read-only.",
  inputSchema: structuredObjectSchema(
    {
      queries: {
        type: "array",
        description: "Search queries: {type: text|regex|glob|files_with_matches|count, pattern, path?, glob?, caseSensitive?, contextLines?, maxResults?}.",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: [...QUERY_TYPES2] },
            pattern: { type: "string" },
            path: { type: "string" },
            glob: { type: "string" },
            caseSensitive: { type: "boolean" },
            contextLines: { type: "integer" },
            maxResults: { type: "integer" }
          },
          required: ["type", "pattern"],
          additionalProperties: false
        }
      },
      maxChars: { type: "integer", description: "Payload cap for this reply (100-9000)." }
    },
    ["queries"]
  ),
  handler: async (args, ctx) => {
    const rawQueries = requireArray(args, "queries", 1, 20);
    const queries = rawQueries.map((item, index) => parseQuery(item, index));
    const requestedMax = optionalNumber(args, "maxChars", { min: 100, integer: true });
    const configMax = await outputBudget(ctx.runtime);
    const cap = requestedMax === void 0 ? configMax : Math.min(requestedMax, HARD_MAX_OUTPUT_CHARS2, configMax);
    const fs4 = await requireRemoteFs(ctx.runtime);
    const results = await fs4.search(queries, { maxChars: cap });
    const host = await currentHost(ctx);
    const body = formatSearchBody(results, host);
    const how = "Re-call remote_search with fewer queries, a narrower path/glob/pattern, or lower maxResults; pass maxChars to lower the reply cap.";
    const { text } = finalizeOutput(ctx.runtime, body, cap, how);
    return textResult(text);
  }
});

// src/tools/sessions.ts
var SESSION_PREFIX2 = "agy-remote-";
var SESSION_NAME_RE2 = /^agy-remote-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
function requireSessionName(args) {
  const name = requireIdentifier(args, "name");
  if (!SESSION_NAME_RE2.test(name)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `"${name}" is not a session this plugin manages`,
      `Only sessions named ${SESSION_PREFIX2}<id> (exactly as returned by remote_session_list) can be killed.`
    );
  }
  return name;
}
var sessionListTool = defineTool({
  name: "remote_session_list",
  description: 'List the tmux sessions that belong to this plugin namespace (prefix "agy-remote-") on the remote host.',
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const sessions = await ctx.runtime.sessions();
    const list = await sessions.list();
    return await jsonResult(ctx, { count: list.length, sessions: list });
  }
});
var sessionKillTool = defineTool({
  name: "remote_session_kill",
  description: 'Kill one tmux session owned by this plugin (the name must start with "agy-remote-", exactly as returned by remote_session_list) and report what was done.',
  inputSchema: objectSchema(
    { name: { type: "string", description: 'Exact "agy-remote-*" tmux session name from remote_session_list.' } },
    ["name"]
  ),
  handler: async (args, ctx) => {
    const name = requireSessionName(args);
    return await runAudited(
      ctx,
      { tool: "remote_session_kill", session: name },
      async () => {
        const sessions = await ctx.runtime.sessions();
        return await sessions.kill(name);
      },
      (result, base) => ({
        body: [
          `remote_session_kill — session ${result.name} on ${base.host}`,
          `killed: ${result.killed}`,
          `detail: ${result.detail}`
        ].join("\n"),
        how: HOW_NARROW
      })
    );
  }
});

// src/tools/write.ts
var MODE_RE = /^[0-7]{3,4}$/;
function writeBody(result, host) {
  const lines = [
    `remote_write — host=${host}`,
    `path: ${result.path}`,
    `bytes: ${result.bytes}`,
    `created: ${result.created}`
  ];
  if (result.mode !== void 0) lines.push(`mode: ${result.mode}`);
  if (result.backupPath !== void 0) lines.push(`backupPath: ${result.backupPath}`);
  return lines.join("\n");
}
var writeTool = defineTool({
  name: "remote_write",
  description: "Atomically write one remote file (temp file in the same directory + mv). Overwrite keeps the original mode unless mode is given. Refused in read-only mode.",
  inputSchema: structuredObjectSchema(
    {
      path: { type: "string", description: "Remote file path inside the project root." },
      content: { type: "string", description: "Exact file content (UTF-8 text, up to 5 MB)." },
      overwrite: { type: "boolean", description: "Allow replacing an existing file (default true)." },
      backup: { type: "boolean", description: "Keep a timestamped backup before overwriting (default false)." },
      mode: { type: "string", description: 'Explicit octal file mode, e.g. "644".' }
    },
    ["path", "content"]
  ),
  handler: async (args, ctx) => {
    const path10 = requireString2(args, "path", "Pass a remote file path inside the project root.");
    const content = requireStringAllowEmpty(args, "content");
    const overwrite = optionalBoolean(args, "overwrite");
    const backup = optionalBoolean(args, "backup");
    const mode = optionalString(args, "mode");
    if (mode !== void 0 && !MODE_RE.test(mode)) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `"mode" must be a 3-4 digit octal string, got "${mode}"`,
        'Pass an octal mode such as "644" or "0755".'
      );
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_FILE_BYTES) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `content is ${bytes} bytes; the 5 MB per-file limit is ${MAX_FILE_BYTES} bytes`,
        "Write the file in chunks: create it with remote_edit or remote_write, then append/replace parts with remote_edit hunks."
      );
    }
    const opts = {};
    if (overwrite !== void 0) opts.overwrite = overwrite;
    if (backup !== void 0) opts.backup = backup;
    if (mode !== void 0) opts.mode = mode;
    return await runAudited(
      ctx,
      { tool: "remote_write", path: path10, bytes },
      async () => {
        await assertNotReadOnly(ctx.runtime, "remote_write");
        const fs4 = await requireRemoteFs(ctx.runtime);
        return await fs4.write(path10, content, opts);
      },
      (result, base) => ({
        body: writeBody(result, base.host),
        how: "Re-call remote_write with corrected arguments; verify the result with remote_read.",
        extra: { path: result.path, bytes: result.bytes }
      })
    );
  }
});

// src/tools/index.ts
function createTools() {
  return [
    statusTool,
    connectTool,
    execTool,
    shellExecTool,
    shellStateTool,
    jobStartTool,
    jobStatusTool,
    jobOutputTool,
    jobCancelTool,
    jobListTool,
    sessionListTool,
    sessionKillTool,
    readTool,
    writeTool,
    editTool,
    searchTool,
    fsTool
  ];
}

// src/mcp/jsonrpc.ts
var PARSE_ERROR = -32700;
var INVALID_REQUEST = -32600;
var METHOD_NOT_FOUND = -32601;
var INVALID_PARAMS = -32602;
var INTERNAL_ERROR = -32603;
var RpcError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
};
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function successResponse(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function errorResponse(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// src/mcp/server.ts
var SERVER_NAME = "agy-remote";
var DEFAULT_PROTOCOL_VERSION = "2025-06-18";
function describeTool(tool) {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}
function startMcpServer(opts) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const ownsInput = opts.input !== void 0;
  const log = opts.log ?? ((message) => {
    process.stderr.write(`[${SERVER_NAME}] ${message}
`);
  });
  const tools = opts.tools ?? createTools();
  const byName = /* @__PURE__ */ new Map();
  for (const tool of tools) byName.set(tool.name, tool);
  let closed = false;
  const write = (message) => {
    try {
      output.write(`${JSON.stringify(message)}
`);
    } catch (err) {
      log(`failed to write response: ${String(err)}`);
    }
  };
  const callTool = async (params) => {
    if (!isObject(params) || typeof params.name !== "string" || params.name === "") {
      throw new RpcError(INVALID_PARAMS, 'invalid params: "name" must be a non-empty string');
    }
    const tool = byName.get(params.name);
    if (!tool) {
      throw new RpcError(INVALID_PARAMS, `unknown tool: ${params.name}`);
    }
    const args = isObject(params.arguments) ? params.arguments : {};
    return await tool.handler(args, { runtime: opts.runtime, log });
  };
  const dispatch = async (method, params) => {
    switch (method) {
      case "initialize": {
        const p2 = isObject(params) ? params : {};
        const protocolVersion = typeof p2.protocolVersion === "string" && p2.protocolVersion !== "" ? p2.protocolVersion : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: opts.version }
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: tools.map(describeTool) };
      case "tools/call":
        return await callTool(params);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  };
  const handleRequest = async (request) => {
    const id = request.id ?? null;
    try {
      const result = await dispatch(request.method, request.params);
      write(successResponse(id, result));
    } catch (err) {
      if (err instanceof RpcError) {
        write(errorResponse(id, err.code, err.message));
        return;
      }
      log(`internal error while handling ${request.method}: ${String(err)}`);
      write(errorResponse(id, INTERNAL_ERROR, "internal error"));
    }
  };
  const onLine = (line) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      write(errorResponse(null, PARSE_ERROR, "parse error: expected one JSON-RPC message per line"));
      return;
    }
    if (Array.isArray(parsed)) {
      write(errorResponse(null, INVALID_REQUEST, "invalid request: JSON-RPC batches are not supported"));
      return;
    }
    if (!isObject(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      const id = isObject(parsed) && (typeof parsed.id === "string" || typeof parsed.id === "number") ? parsed.id : null;
      write(errorResponse(id, INVALID_REQUEST, 'invalid request: expected {jsonrpc:"2.0", method, id}'));
      return;
    }
    if (!("id" in parsed) || parsed.id === void 0) {
      log(`ignoring notification: ${parsed.method}`);
      return;
    }
    void handleRequest(parsed);
  };
  const done = (async () => {
    let buffer = "";
    try {
      for await (const chunk of input) {
        if (closed) break;
        buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line !== "") onLine(line);
          newline = buffer.indexOf("\n");
        }
      }
    } catch (err) {
      if (!closed) log(`input stream failed: ${String(err)}`);
    }
  })();
  return {
    close() {
      closed = true;
      if (ownsInput) input.destroy();
    },
    done
  };
}

// src/mcp/workspace.ts
import { existsSync } from "node:fs";
import path9 from "node:path";
var MARKERS = [".agents", ".git"];
function hasMarker(dir) {
  for (const marker of MARKERS) {
    if (existsSync(path9.join(dir, marker))) return true;
  }
  return false;
}
function findWorkspaceRoot(start) {
  let current = path9.resolve(start);
  for (; ; ) {
    if (hasMarker(current)) return current;
    const parent = path9.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
function resolveWorkspace(env = process.env, cwd = process.cwd()) {
  const fromEnv = env.AGY_REMOTE_WORKSPACE?.trim();
  if (fromEnv !== void 0 && fromEnv !== "") return path9.resolve(fromEnv);
  const cwdResolved = path9.resolve(cwd);
  const pluginRoot = env.PLUGIN_ROOT?.trim();
  const start = pluginRoot !== void 0 && pluginRoot !== "" ? path9.resolve(pluginRoot) : cwdResolved;
  return findWorkspaceRoot(start) ?? cwdResolved;
}

// src/index.ts
var FALLBACK_VERSION = "0.1.0";
function readPluginVersion() {
  try {
    const raw = readFileSync(new URL("../plugin.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const version = parsed.version;
      if (typeof version === "string" && version !== "") return version;
    }
  } catch {
  }
  return FALLBACK_VERSION;
}
function main() {
  const workspacePath = resolveWorkspace(process.env, process.cwd());
  process.stderr.write(`[${SERVER_NAME}] workspace: ${workspacePath}
`);
  let runtime;
  try {
    runtime = createRuntime({ workspacePath, env: process.env });
  } catch (err) {
    process.stderr.write(`[${SERVER_NAME}] failed to create runtime: ${String(err)}
`);
    process.exitCode = 1;
    return;
  }
  const handle = startMcpServer({ runtime, version: readPluginVersion() });
  const shutdown = (signal) => {
    process.stderr.write(`[${SERVER_NAME}] ${signal} received, stopping
`);
    handle.close();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
main();
