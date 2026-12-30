import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(),
  readdir: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  unlink: vi.fn(),
}));

import { readdir, writeFile } from 'fs/promises';
import { ensureResumeTranscript } from '../session.js';
import { SyncState } from '../sync-state.js';
import type pino from 'pino';

const logger = {
  warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(),
} as unknown as pino.Logger;

const PREFIX = 'user-1/bot-1/sessions/feishu#oc_1/';
const RECORDED = '787b1aea-22a7-4e10-97fc-dde6e7fdf754';
const FAILED = '50b2a96d-693b-4241-8f24-293ab37ba715';
const LOCAL_DIR = '/home/node/.claude/projects';

/** S3 mock: `pages` are successive ListObjectsV2 results; every key is readable. */
function mockS3(pages: string[][]) {
  const gets: string[] = [];
  const lists: string[] = [];
  const send = vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, string> }) => {
    if (cmd.constructor.name === 'ListObjectsV2Command') {
      lists.push(cmd.input.Prefix);
      const page = Number(cmd.input.ContinuationToken ?? 0);
      const more = page + 1 < pages.length;
      return {
        Contents: (pages[page] ?? []).map((Key) => ({ Key })),
        IsTruncated: more,
        NextContinuationToken: more ? String(page + 1) : undefined,
      };
    }
    gets.push(cmd.input.Key);
    return { Body: { transformToByteArray: async () => new Uint8Array([1]) }, ETag: '"e"' };
  });
  return { client: { send } as never, send, gets, lists };
}

function localTranscripts(...rels: string[]) {
  vi.mocked(readdir).mockResolvedValue(rels as never);
}

describe('ensureResumeTranscript', () => {
  let state: SyncState;

  beforeEach(() => {
    vi.clearAllMocks();
    state = new SyncState();
  });

  it('makes no S3 calls when the transcript is already local', async () => {
    localTranscripts('-workspace-group', `-workspace-group/${RECORDED}.jsonl`);
    const s3 = mockS3([]);

    expect(await ensureResumeTranscript(s3.client, 'b', PREFIX, RECORDED, logger, state)).toBe(true);
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('downloads the recorded session when only a newer, failed session is local', async () => {
    localTranscripts('-workspace-group', `-workspace-group/${FAILED}.jsonl`);
    const key = `${PREFIX}projects/-workspace-group/${RECORDED}.jsonl`;
    const s3 = mockS3([[`${PREFIX}projects/-workspace-group/${FAILED}.jsonl`], [key]]);

    expect(await ensureResumeTranscript(s3.client, 'b', PREFIX, RECORDED, logger, state)).toBe(true);
    expect(s3.lists).toEqual([`${PREFIX}projects/`, `${PREFIX}projects/`]);
    expect(s3.gets).toEqual([key]);
    expect(writeFile).toHaveBeenCalledWith(
      `${LOCAL_DIR}/-workspace-group/${RECORDED}.jsonl`, expect.anything(),
    );
    expect(state.getEtag(key)).toBe('"e"');
  });

  it('handles a missing local projects directory', async () => {
    vi.mocked(readdir).mockRejectedValue(Object.assign(new Error('nope'), { code: 'ENOENT' }));
    const key = `${PREFIX}projects/-workspace-group/${RECORDED}.jsonl`;
    const s3 = mockS3([[key]]);

    expect(await ensureResumeTranscript(s3.client, 'b', PREFIX, RECORDED, logger, state)).toBe(true);
    expect(s3.gets).toEqual([key]);
  });

  it('returns false when the transcript exists nowhere, ignoring nested files', async () => {
    localTranscripts(`-workspace-group/${FAILED}/subagents/${RECORDED}.jsonl`);
    const s3 = mockS3([[
      `${PREFIX}projects/-workspace-group/${FAILED}.jsonl`,
      `${PREFIX}projects/-workspace-group/${FAILED}/subagents/${RECORDED}.jsonl`,
    ]]);

    expect(await ensureResumeTranscript(s3.client, 'b', PREFIX, RECORDED, logger, state)).toBe(false);
    expect(s3.gets).toEqual([]);
  });

  it('propagates S3 errors instead of reporting the session as missing', async () => {
    localTranscripts();
    const client = { send: vi.fn().mockRejectedValue(new Error('SlowDown')) } as never;

    await expect(ensureResumeTranscript(client, 'b', PREFIX, RECORDED, logger, state)).rejects.toThrow('SlowDown');
  });
});
