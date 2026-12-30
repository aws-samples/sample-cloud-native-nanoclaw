import { beforeEach, describe, expect, it, vi } from 'vitest';
import { query, type Query } from '@anthropic-ai/claude-agent-sdk';
import type pino from 'pino';

const { execFile, credentials } = vi.hoisted(() => ({ execFile: vi.fn(), credentials: vi.fn() }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: class { config = { credentials }; destroy() {} },
}));

import { runWarmup } from '../warmup.js';

const logger = { info: vi.fn(), warn: vi.fn() } as unknown as pino.Logger;

function mockAgent(status: string) {
  const submitted: unknown[] = [];
  const close = vi.fn();
  vi.mocked(query).mockImplementation((params) => {
    void (async () => {
      for await (const m of params.prompt as AsyncIterable<unknown>) submitted.push(m);
    })();
    return {
      mcpServerStatus: vi.fn().mockResolvedValue([{ name: 'nanoclawbot', status }]),
      close,
    } as unknown as Query;
  });
  return { close, submitted };
}

const failedSteps = () => vi.mocked(logger.warn).mock.calls.map(([ctx]) => (ctx as { step: string }).step);

beforeEach(() => {
  vi.clearAllMocks();
  credentials.mockResolvedValue({});
  execFile.mockImplementation((_cmd, _args, _opts, cb) => cb(null, { stdout: '', stderr: '' }));
});

describe('runWarmup', () => {
  it('memory: loads the credential provider and starts no process that would be in the snapshot', async () => {
    await runWarmup('memory', logger);
    expect(credentials).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it('disk: starts Claude Code, npm and uv without submitting a prompt', async () => {
    const agent = mockAgent('connected');
    await runWarmup('disk', logger);
    expect(agent.submitted).toEqual([]);
    expect(agent.close).toHaveBeenCalledOnce();
    expect(execFile.mock.calls.map(([cmd]) => cmd)).toEqual(expect.arrayContaining(['npm', 'uv']));
    expect(failedSteps()).toEqual([]);
  });

  it('disk: a failing step neither fails the hook nor stops the other steps', async () => {
    const agent = mockAgent('failed');
    execFile.mockImplementation((cmd, _args, _opts, cb) =>
      cmd === 'npm' ? cb(new Error('boom')) : cb(null, { stdout: '', stderr: '' }));
    await expect(runWarmup('disk', logger)).resolves.toBeUndefined();
    expect(failedSteps().sort()).toEqual(['claude-code', 'npm']);
    expect(agent.close).toHaveBeenCalledOnce();
  });

  it('does nothing for an unknown warmup type', async () => {
    await runWarmup(undefined, logger);
    expect(credentials).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
