/**
 * ClawBot Cloud — AgentCore build warmup hook (POST /warmup)
 *
 * AgentCore Runtime V2 restores every session from a snapshot taken once, on
 * create/update. Process memory comes back whole, but files are fetched lazily
 * the first time a session reads them, so the first Claude Code start (a ~350 MB
 * binary) used to take 50-90s. AgentCore calls this hook twice while it builds
 * the runtime, and both calls share 120 seconds:
 *   memory — before the snapshot: whatever this process holds is in every session
 *   disk   — after it, on a throwaway VM: files read here become fast for sessions
 * https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-v2-optimize.html
 *
 * Every session, across tenants, shares what the memory call leaves behind. Keep
 * it free of random state: no TLS connections (Node bundles an OpenSSL that is
 * not snapshot-safe) and no parked Claude Code process for sessions to adopt.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { STSClient } from '@aws-sdk/client-sts';
import type pino from 'pino';
import { waitForConnections } from './mcp-recovery.js';

const run = promisify(execFile);
const MCP_SERVER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-server.js');

/** Leaves headroom in the 120s that the memory and disk calls share. */
const DISK_BUDGET_MS = 90_000;

export const WARMUP_TYPE_HEADER = 'x-amzn-bedrock-agentcore-runtime-warmup-type';

/**
 * Run the warmup work for one hook call. Never rejects: a failed hook fails the
 * whole deployment, and a runtime that starts slowly beats one that can't ship.
 */
export async function runWarmup(type: string | undefined, logger: pino.Logger): Promise<void> {
  if (type === 'memory') {
    await timed('aws-credentials', loadCredentialProvider, logger);
  } else if (type === 'disk') {
    const signal = AbortSignal.timeout(DISK_BUDGET_MS);
    await Promise.all([
      timed('claude-code', () => startClaudeCode(signal), logger),
      timed('npm', () => startNpm(signal), logger),
      timed('uv', () => startUv(signal), logger),
    ]);
  } else {
    logger.warn({ type }, 'Unknown warmup type, nothing to do');
  }
}

async function timed(step: string, work: () => Promise<void>, logger: pino.Logger): Promise<void> {
  const start = Date.now();
  try {
    await work();
    logger.info({ step, durationMs: Date.now() - start }, 'Warmup step done');
  } catch (err) {
    logger.warn({ err, step, durationMs: Date.now() - start }, 'Warmup step failed, sessions will start slower');
  }
}

/**
 * The SDK imports its credential providers on first use. Resolve once so those
 * modules are in memory. The client is thrown away, so no session inherits the
 * credentials themselves.
 */
async function loadCredentialProvider(): Promise<void> {
  const client = new STSClient({});
  try {
    await client.config.credentials();
  } finally {
    client.destroy();
  }
}

/**
 * Start Claude Code and our MCP server the way a first request does, up to the
 * point where the prompt would be submitted. No model call is made.
 */
async function startClaudeCode(signal: AbortSignal): Promise<void> {
  const abortController = new AbortController();
  const onTimeout = () => abortController.abort();
  signal.addEventListener('abort', onTimeout, { once: true });

  let endInput!: () => void;
  const inputEnded = new Promise<void>((resolve) => { endInput = resolve; });
  // eslint-disable-next-line require-yield
  async function* noInput(): AsyncGenerator<SDKUserMessage> {
    await inputEnded;
  }

  const agent = query({
    prompt: noInput(),
    options: {
      abortController,
      cwd: '/workspace/group',
      // The default 30s is too short while every file read is still slow.
      env: { ...process.env, MCP_TIMEOUT: String(DISK_BUDGET_MS) },
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      settingSources: ['user', 'project'],
      mcpServers: { nanoclawbot: { command: 'node', args: [MCP_SERVER_PATH] } },
    },
  });
  try {
    const [server] = await waitForConnections(agent, DISK_BUDGET_MS);
    if (server?.status !== 'connected') {
      throw new Error(`MCP server ${server?.status ?? 'missing'}: ${server?.error ?? 'no error reported'}`);
    }
  } finally {
    signal.removeEventListener('abort', onTimeout);
    endInput();
    agent.close();
  }
}

/** Bots' MCP packages are installed per session: run npm's install path, offline. */
async function startNpm(signal: AbortSignal): Promise<void> {
  await inTempDir(async (dir) => {
    const pkg = path.join(dir, 'pkg');
    await mkdir(pkg);
    await writeFile(path.join(pkg, 'package.json'), '{"name":"warmup","version":"1.0.0"}');
    await run(
      'npm',
      ['install', '--offline', '--no-audit', '--no-fund', '--prefix', path.join(dir, 'prefix'), pkg],
      { signal },
    );
  });
}

/** `uvx` MCP servers: create a venv and start Python in it, offline. */
async function startUv(signal: AbortSignal): Promise<void> {
  await inTempDir(async (dir) => {
    const venv = path.join(dir, 'venv');
    await run('uv', ['venv', '--offline', venv], { signal });
    await run(path.join(venv, 'bin', 'python'), ['-c', 'import asyncio, http.client, json, ssl'], { signal });
  });
}

async function inTempDir(work: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'warmup-'));
  try {
    await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
