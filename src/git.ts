import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CordisContext, DshSession } from './types.js';

export interface GitMetadata {
  repo?: string;
  ref?: string;
}

const runExecFile = promisify(execFile);
const GIT_TIMEOUT_MS = 1000;
const MAX_GIT_OUTPUT_BYTES = 4096;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;
const SCP_GITHUB_RE = /^[^@:/\s]+@github\.com:([^/\s?#\\][^\s?#\\]*)$/i;
const URL_PATH_RE = /^(?:https|ssh):\/\/[^/]+(\/.*)$/i;

export function normalizeGitHubRepo(remote: string): string | undefined {
  const trimmed = remote.trim();
  if (!trimmed || trimmed.length > 2048 || /[\0\\\s?#]/.test(trimmed)) return undefined;
  let rawPath: string | undefined;
  const urlPath = trimmed.match(URL_PATH_RE);
  if (urlPath) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return undefined;
    }
    const validPort =
      url.protocol === 'https:' ? url.port === '' : url.port === '' || url.port === '22';
    if (url.hostname.toLowerCase() !== 'github.com' || !validPort) return undefined;
    rawPath = urlPath[1].slice(1);
  } else {
    rawPath = trimmed.match(SCP_GITHUB_RE)?.[1];
  }
  if (!rawPath) return undefined;
  const parts = (rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath).split('/');
  if (parts.length !== 2) return undefined;
  const [owner, rawRepo] = parts;
  const repo = rawRepo.endsWith('.git') ? rawRepo.slice(0, -4) : rawRepo;
  const ok = (s: string) =>
    s.length > 0 && s.length <= 100 && s !== '.' && s !== '..' && SEGMENT_RE.test(s);
  return ok(owner) && ok(repo) ? `${owner}/${repo}` : undefined;
}

function getService(
  ctx: CordisContext | undefined,
  name: 'workingDirectory' | 'fs',
): Record<string, unknown> | undefined {
  try {
    const value = ctx?.get?.(name);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function resolveLocalWorkingDirectory(
  ctx: CordisContext | undefined,
  session: DshSession,
): string | undefined {
  const fs = getService(ctx, 'fs');
  const wd = getService(ctx, 'workingDirectory');
  if (!fs || typeof fs.processPathFromHostPath !== 'function') return undefined;
  if (!wd || typeof wd.get !== 'function') return undefined;
  const hasHost = typeof wd.host === 'function';
  const hasEnv = typeof wd.environment === 'function';
  if (!hasHost && !hasEnv) return undefined;
  try {
    if (hasHost && (wd.host as (s: DshSession) => unknown).call(wd, session) !== undefined) {
      return undefined;
    }
    if (hasEnv && (wd.environment as (s: DshSession) => unknown).call(wd, session) !== undefined) {
      return undefined;
    }
    const cwd = (wd.get as (s: DshSession) => unknown).call(wd, session);
    if (
      typeof cwd !== 'string' ||
      cwd.length === 0 ||
      cwd.includes('\0') ||
      Buffer.byteLength(cwd) > MAX_GIT_OUTPUT_BYTES ||
      !isAbsolute(cwd)
    ) {
      return undefined;
    }
    const mapped = (fs.processPathFromHostPath as (p: string) => unknown).call(fs, cwd);
    return typeof mapped === 'string' && mapped === resolve(cwd) ? mapped : undefined;
  } catch {
    return undefined;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:GIT_|TRACEROOT_)/i.test(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

async function findGit(signal: AbortSignal): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (signal.aborted) return undefined;
    if (!isAbsolute(dir)) continue;
    const file = join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    try {
      await access(file, constants.X_OK);
      return file;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function runGit(
  git: string,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  try {
    const task = runExecFile(git, args, {
      cwd,
      env: gitEnv(),
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    const abort = () => task.child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    try {
      return (await task).stdout;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  } catch {
    return undefined;
  }
}

export async function readGitMetadata(
  cwd: string,
  signal: AbortSignal,
): Promise<GitMetadata | undefined> {
  if (signal.aborted) return undefined;
  const git = await findGit(signal);
  if (!git) return undefined;
  const [rawRemote, rawRef] = await Promise.all([
    runGit(git, cwd, ['remote', 'get-url', 'origin'], signal),
    runGit(git, cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal),
  ]);
  if (signal.aborted) return undefined;
  const repo = rawRemote !== undefined ? normalizeGitHubRepo(rawRemote) : undefined;
  const trimmedRef = rawRef?.trim();
  const ref = trimmedRef && SHA_RE.test(trimmedRef) ? trimmedRef.toLowerCase() : undefined;
  if (!repo && !ref) return undefined;
  return { ...(repo ? { repo } : {}), ...(ref ? { ref } : {}) };
}
