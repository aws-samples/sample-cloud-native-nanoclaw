import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(), readdir: vi.fn(), stat: vi.fn(), realpath: vi.fn(), unlink: vi.fn(),
}));

import { writeFile } from 'fs/promises';
import { syncFromS3, type SyncPaths } from '../session.js';
import type pino from 'pino';

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as pino.Logger;
const PATHS: SyncPaths = { sessionPath: 'u/b/s/', botClaude: 'u/b/CLAUDE.md', groupPrefix: 'u/b/w/' };

/** 200 session files and 200 workspace files; tracks how many GETs overlap. */
function mockS3(failKey?: string) {
  const stats = { gets: [] as string[], inFlight: 0, peak: 0 };
  const send = vi.fn(async (cmd: { constructor: { name: string }; input: { Prefix?: string; Key?: string } }) => {
    if (cmd.constructor.name === 'ListObjectsV2Command') {
      return { Contents: Array.from({ length: 200 }, (_, i) => ({ Key: `${cmd.input.Prefix}f${i}`, ETag: `"${i}"` })) };
    }
    const key = cmd.input.Key!;
    stats.gets.push(key);
    stats.peak = Math.max(stats.peak, ++stats.inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    stats.inFlight--;
    if (key === failKey) throw new Error('AccessDenied');
    return { Body: { transformToByteArray: async () => new Uint8Array([1]) }, ETag: '"e"' };
  });
  return { client: { send } as never, stats };
}

describe('syncFromS3 download concurrency', () => {
  beforeEach(() => vi.clearAllMocks());

  it('downloads every file once, in parallel but bounded', async () => {
    const { client, stats } = mockS3();
    await syncFromS3(client, 'bucket', PATHS, logger);
    expect(stats.gets).toHaveLength(401);
    expect(new Set(stats.gets).size).toBe(401);
    expect(stats.peak).toBe(32);
  });

  it('writes the bot CLAUDE.md after the session directory, which may hold a stale copy', async () => {
    const { client } = mockS3();
    await syncFromS3(client, 'bucket', PATHS, logger);
    const written = vi.mocked(writeFile).mock.calls.map(([p]) => String(p));
    expect(written.indexOf('/home/node/.claude/CLAUDE.md')).toBe(200);
  });

  it('rejects on a failed download and stops starting new ones', async () => {
    const { client, stats } = mockS3('u/b/s/f0');
    await expect(syncFromS3(client, 'bucket', PATHS, logger)).rejects.toThrow('AccessDenied');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stats.gets.length).toBeLessThan(100);
  });
});
