/**
 * Shared tool plumbing: argument validation, output budgeting, truncation
 * footers, error mapping and audit wrapping.
 */

import { RemoteError } from '../contract.js';
import type { AuditEntry, OutputSlice, ResolvedContext, RemoteFs, Runtime } from '../contract.js';
import { redactCommand } from '../util/index.js';
import { objectSchema } from './schema.js';
import type {
  JsonSchema,
  JsonSchemaProperty,
  ToolCallResult,
  ToolContext,
  ToolDefinition,
  ToolHandler,
} from './types.js';

/** Hard ceiling for any tool payload (host truncates at 10,240 chars). */
export const HARD_MAX_OUTPUT_CHARS = 9000;
export const DEFAULT_MAX_OUTPUT_CHARS = 8000;
/** Room kept free so the truncation footer never pushes the payload over the cap. */
export const FOOTER_RESERVE_CHARS = 400;
/** Room kept free for the header block of paged job output. */
export const JOB_HEADER_RESERVE_CHARS = 600;
export const MAX_AUDIT_COMMAND_CHARS = 500;
/** Hard 5 MB per-file limit shared by remote_read and remote_write. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

export const HOW_NARROW =
  'Re-run with a narrower command (pipe to head/tail), or page job logs with remote_job_output offset/tailBytes.';

/* ------------------------------------------------------------- output */

export function clampOutputChars(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_OUTPUT_CHARS;
  const rounded = Math.floor(value);
  if (rounded <= 0) return DEFAULT_MAX_OUTPUT_CHARS;
  return Math.min(rounded, HARD_MAX_OUTPUT_CHARS);
}

/** Effective payload cap: `min(config.maxOutputChars, 9000)`. */
export async function outputBudget(runtime: Runtime): Promise<number> {
  try {
    const resolved = await runtime.resolve();
    return clampOutputChars(resolved.config.maxOutputChars);
  } catch {
    return DEFAULT_MAX_OUTPUT_CHARS;
  }
}

export function textResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }] };
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? 'null';
}

export type FinalizedOutput = { text: string; truncated: boolean };

/**
 * Run `body` through `runtime.sliceOutput` and, when it was cut, append a
 * footer that states the omitted character count and how to get the rest.
 * The returned text never exceeds `cap`.
 */
export function finalizeOutput(
  runtime: Runtime,
  body: string,
  cap: number,
  how: string,
): FinalizedOutput {
  const reserve = Math.min(FOOTER_RESERVE_CHARS, Math.max(0, Math.floor(cap / 4)));
  const slice: OutputSlice = runtime.sliceOutput(body, Math.max(1, cap - reserve));
  let text = slice.text;
  if (slice.truncated) {
    text += `\n[truncated] ${slice.omittedChars} of ${slice.originalChars} chars omitted (payload cap ${cap}). ${how}`;
  }
  if (text.length > cap) text = text.slice(0, cap);
  return { text, truncated: slice.truncated };
}

export async function jsonResult(ctx: ToolContext, value: unknown): Promise<ToolCallResult> {
  const cap = await outputBudget(ctx.runtime);
  const { text } = finalizeOutput(ctx.runtime, jsonText(value), cap, HOW_NARROW);
  return textResult(text);
}

/* ----------------------------------------------------------- fs helpers */

export type LooseSchemaProperty = Omit<JsonSchemaProperty, 'type'> & {
  type: JsonSchemaProperty['type'] | 'array' | 'object';
  items?: unknown;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
};

/** objectSchema variant that also accepts array / nested properties. */
export function structuredObjectSchema(
  properties: Record<string, LooseSchemaProperty>,
  required: string[] = [],
): JsonSchema {
  return objectSchema(properties as unknown as Record<string, JsonSchemaProperty>, required);
}

/** Resolve the remote file layer, or fail loudly when Runtime.fs is missing. */
export async function requireRemoteFs(runtime: Runtime): Promise<RemoteFs> {
  if (typeof runtime.fs !== 'function') {
    throw new RemoteError(
      'INTERNAL',
      'remote file layer is unavailable (Runtime.fs is not implemented)',
      'Use a runtime that provides Runtime.fs() (agy-remote M2 core).',
    );
  }
  return await runtime.fs();
}

/** Surface-side read-only guard; core enforces the same rule. */
export async function assertNotReadOnly(runtime: Runtime, action: string): Promise<ResolvedContext> {
  const resolved = await runtime.resolve();
  if (resolved.readOnly === true) {
    throw new RemoteError(
      'READ_ONLY',
      `remote is read-only; ${action} is refused`,
      'Re-run remote_connect with readOnly:false to allow writes.',
    );
  }
  return resolved;
}

/** D18: readOnly + denyExec refuses command-class tools. */
export async function assertExecAllowed(runtime: Runtime): Promise<ResolvedContext | null> {
  let resolved: ResolvedContext;
  try {
    resolved = await runtime.resolve();
  } catch {
    // Never mask the real tool error with a resolve failure during this guard;
    // the transport and core enforce their own config/host checks.
    return null;
  }
  if (resolved.readOnly === true && resolved.project.denyExec === true) {
    throw new RemoteError(
      'READ_ONLY',
      'command execution is refused: project is read-only and denyExec is enabled',
      'Re-run remote_connect with readOnly:false (or denyExec:false) to allow commands.',
    );
  }
  return resolved;
}

/* -------------------------------------------------------------- errors */

export function describeError(err: unknown): string {
  if (err instanceof RemoteError) return `[${err.code}] ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** `[CODE] message` plus an optional `Hint:` line. Never a silent success. */
export function formatErrorText(err: unknown): string {
  if (err instanceof RemoteError) {
    const hint = err.hint !== undefined && err.hint !== '' ? `\nHint: ${err.hint}` : '';
    return `[${err.code}] ${err.message}${hint}`;
  }
  if (err instanceof Error) return `[INTERNAL] ${err.message}`;
  return `[INTERNAL] ${String(err)}`;
}

export async function errorResult(ctx: ToolContext, err: unknown): Promise<ToolCallResult> {
  const cap = await outputBudget(ctx.runtime);
  const { text } = finalizeOutput(
    ctx.runtime,
    formatErrorText(err),
    cap,
    'Fix the reported problem and call the tool again.',
  );
  return { content: [{ type: 'text', text }], isError: true };
}

/** Wrap a handler so every failure becomes an `isError` result. */
export function defineTool(def: ToolDefinition): ToolDefinition {
  const handler: ToolHandler = async (args, ctx) => {
    try {
      return await def.handler(args, ctx);
    } catch (err) {
      ctx.log(`${def.name} failed: ${describeError(err)}`);
      return await errorResult(ctx, err);
    }
  };
  return { ...def, handler };
}

/* ---------------------------------------------------------- validation */

export function requireString(args: Record<string, unknown>, key: string, hint?: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be a non-empty string`, hint);
  }
  return value;
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must not be empty`);
  }
  return value;
}

export function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be a boolean`);
  }
  return value;
}

export function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  opts: { min?: number; max?: number; integer?: boolean } = {},
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be a number`);
  }
  if (opts.integer === true && !Number.isInteger(value)) {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be an integer`);
  }
  if (opts.min !== undefined && value < opts.min) {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be >= ${opts.min}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    throw new RemoteError('INVALID_ARGUMENT', `"${key}" must be <= ${opts.max}`);
  }
  return value;
}

export function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${key}" must be one of: ${allowed.join(', ')}`,
      `Pass one of: ${allowed.map((item) => `"${item}"`).join(', ')}.`,
    );
  }
  return value as T;
}

export function requireEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T {
  const value = optionalEnum(args, key, allowed);
  if (value === undefined) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${key}" must be one of: ${allowed.join(', ')}`,
      `Pass one of: ${allowed.map((item) => `"${item}"`).join(', ')}.`,
    );
  }
  return value;
}

export function requireArray(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): unknown[] {
  const value = args[key];
  if (!Array.isArray(value)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${key}" must be an array`,
      `Pass an array with ${min}-${max} items.`,
    );
  }
  if (value.length < min || value.length > max) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${key}" must contain ${min}-${max} items (got ${value.length})`,
    );
  }
  return value;
}

export function requireStringItem(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RemoteError('INVALID_ARGUMENT', `${label} must be a non-empty string`);
  }
  return value;
}

export function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RemoteError('INVALID_ARGUMENT', `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Like requireString but allows the empty string (file content / create). */
export function requireStringAllowEmpty(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${key}" must be a string`,
      `Pass "${key}" as a string (it may be empty).`,
    );
  }
  return value;
}

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Job ids and session names: no whitespace, quotes or shell metacharacters. */
export function requireIdentifier(args: Record<string, unknown>, key: string): string {
  const value = requireString(args, key);
  if (!IDENTIFIER_RE.test(value)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${key}" contains characters that are not allowed`,
      'Use the exact id returned by remote_job_list / remote_session_list (letters, digits and . _ - : only).',
    );
  }
  return value;
}

/* --------------------------------------------------------------- audit */

export type AuditPlan = {
  tool: string;
  command?: string;
  cwd?: string;
  jobId?: string;
  /** tmux session name for session-scoped tools. */
  session?: string;
  /** Remote path touched by a file-layer tool. */
  path?: string;
  /** Bytes read or written by a file-layer tool. */
  bytes?: number;
};

/** Best-effort current host label; never throws. */
export async function currentHost(ctx: ToolContext): Promise<string> {
  try {
    return (await ctx.runtime.resolve()).host.host;
  } catch {
    return 'unknown';
  }
}

async function auditBase(ctx: ToolContext, plan: AuditPlan): Promise<AuditEntry> {
  let host = 'unknown';
  let cwd = plan.cwd;
  try {
    const resolved = await ctx.runtime.resolve();
    host = resolved.host.host;
    if (cwd === undefined) cwd = resolved.project.root;
  } catch {
    // Keep the defaults; the tool call itself will surface the failure.
  }
  const entry: AuditEntry = { ts: new Date().toISOString(), tool: plan.tool, host };
  if (cwd !== undefined) entry.cwd = cwd;
  if (plan.command !== undefined) {
    entry.command = redactCommand(plan.command, MAX_AUDIT_COMMAND_CHARS);
  }
  if (plan.jobId !== undefined) entry.jobId = plan.jobId;
  if (plan.session !== undefined) entry.session = plan.session;
  if (plan.path !== undefined) entry.path = plan.path;
  if (plan.bytes !== undefined) entry.bytes = plan.bytes;
  return entry;
}

async function appendAudit(ctx: ToolContext, entry: AuditEntry): Promise<void> {
  try {
    await ctx.runtime.audit.append(entry);
  } catch (err) {
    ctx.log(`audit append failed: ${describeError(err)}`);
  }
}

export type AuditRender<T> = (
  value: T,
  base: AuditEntry,
) => { body: string; how: string; extra?: Partial<AuditEntry> };

/**
 * Run an audited tool: append one audit entry on success and one on failure,
 * and return the truncated text payload.
 */
export async function runAudited<T>(
  ctx: ToolContext,
  plan: AuditPlan,
  run: () => Promise<T>,
  render: AuditRender<T>,
): Promise<ToolCallResult> {
  const startedAt = Date.now();
  const base = await auditBase(ctx, plan);
  try {
    const value = await run();
    const { body, how, extra } = render(value, base);
    const cap = await outputBudget(ctx.runtime);
    const { text, truncated } = finalizeOutput(ctx.runtime, body, cap, how);
    const entry: AuditEntry = { ...base, ...extra, durationMs: Date.now() - startedAt, truncated };
    await appendAudit(ctx, entry);
    return textResult(text);
  } catch (err) {
    await appendAudit(ctx, { ...base, durationMs: Date.now() - startedAt, error: describeError(err) });
    throw err;
  }
}

export function section(title: string, body: string): string {
  return `--- ${title} ---\n${body === '' ? '(empty)' : body}`;
}

export function formatExitCode(exitCode: number | null): string {
  return exitCode === null ? 'unknown (killed locally before an exit code was seen)' : String(exitCode);
}
