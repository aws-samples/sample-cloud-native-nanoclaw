/**
 * ClawBot Cloud — Agent Invocation Handler
 *
 * Cloud equivalent of NanoClaw's container/agent-runner/src/index.ts.
 * Key differences from NanoClaw:
 *   1. Input comes from HTTP body (InvocationPayload), not stdin
 *   2. Output returned as HTTP response (InvocationResult), not stdout markers
 *   3. S3 sync replaces Docker volume mounts
 *   4. MCP tools call AWS SDK instead of writing IPC files
 *   5. CLAUDE_CODE_USE_BEDROCK=1 for Bedrock Claude
 *   6. No IPC message loop — single invocation per HTTP request
 *
 * Preserves NanoClaw patterns:
 *   - Claude Agent SDK query() with same tool allowlist
 *   - MCP server for clawbot tools (send_message, schedule_task, etc.)
 *   - Native CLAUDE.md memory (bot-level ~/.claude/ + group-level /workspace/group/)
 *   - Pre-compact hook for conversation archiving
 *   - Session resumption via sessionId
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import { writeFile, mkdir } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import type pino from 'pino';
import type { InvocationPayload, InvocationResult, Attachment, ResolvedMcpConfig } from '@clawbot/shared';
import {
  syncFromS3,
  incrementalSyncFromS3, incrementalSyncToS3,
  downloadSkills, ensureResumeTranscript, type SyncPaths,
} from './session.js';
import { syncState } from './sync-state.js';
import { buildAppendContent } from './system-prompt.js';
import { getScopedClients } from './scoped-credentials.js';
import { startCredentialProxy, type CredentialProxy } from './credential-proxy.js';
import { createToolWhitelistHook } from './tool-whitelist.js';
import { sendIntermediateMessage } from './mcp-tools.js';
import { createTurnTracer } from './tracing.js';
import { queryWithMcpRecovery } from './mcp-recovery.js';

const SESSION_BUCKET = process.env.SESSION_BUCKET || '';
const DEFAULT_MODEL = 'global.anthropic.claude-sonnet-4-6';
const secretsManager = new SecretsManagerClient({});
const MCP_PACKAGES_DIR = '/home/node/.mcp-packages';
const execFileAsync = promisify(execFile);

// Reply-type MCP tools deliver their own message to the channel. Narration that
// accompanies only these would duplicate what the tool already sends, so we don't
// stream it (see the 'assistant' case in runAgentQuery).
const REPLY_TOOL_NAMES = new Set([
  'mcp__nanoclawbot__send_message',
  'mcp__nanoclawbot__send_file',
]);

// ---------------------------------------------------------------------------
// Dynamic MCP server helpers
// ---------------------------------------------------------------------------

/** Never rejects: configs whose packages can't be installed are dropped instead. */
async function installMcpPackages(
  configs: ResolvedMcpConfig[],
  logger: pino.Logger,
): Promise<void> {
  const packagesToInstall: string[] = [];

  for (const cfg of configs) {
    if (cfg.type === 'stdio' && cfg.npmPackages?.length) {
      for (const pkg of cfg.npmPackages) {
        // Strip version suffix (e.g., "@1.2.3", "^2.0") for directory check
        const basePkg = pkg.replace(/@[\d^~>=<].*$/, '');
        const pkgName = basePkg.startsWith('@') ? basePkg : basePkg.split('/').pop()!;
        const checkPath = path.join(MCP_PACKAGES_DIR, 'node_modules', pkgName);
        if (!fs.existsSync(checkPath)) {
          packagesToInstall.push(pkg);
        }
      }
    }
  }

  if (packagesToInstall.length === 0) return;

  logger.info({ packages: packagesToInstall }, 'Installing MCP npm packages');

  try {
    fs.mkdirSync(MCP_PACKAGES_DIR, { recursive: true });
    await execFileAsync(
      'npm',
      ['install', '--prefix', MCP_PACKAGES_DIR, ...packagesToInstall],
      { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    );
    logger.info('MCP npm packages installed successfully');
  } catch (err) {
    logger.error({ err }, 'Failed to install MCP npm packages');
    // Remove configs whose packages failed to install
    const failedPkgs = new Set(packagesToInstall);
    const before = configs.length;
    configs.splice(0, configs.length, ...configs.filter((cfg) => {
      if (cfg.type !== 'stdio' || !cfg.npmPackages?.length) return true;
      return !cfg.npmPackages.some((p) => failedPkgs.has(p));
    }));
    logger.warn({ removedCount: before - configs.length, remaining: configs.length }, 'Filtered out MCP configs with failed packages');
  }
}

function buildDynamicMcpServers(
  configs?: ResolvedMcpConfig[],
): Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }> {
  if (!configs?.length) return {};

  return Object.fromEntries(
    configs.map((cfg) => [
      cfg.name,
      cfg.type === 'stdio'
        ? {
            command: cfg.command || 'node',
            args: cfg.args || [],
            env: {
              ...cfg.envVars,
              PATH: `${MCP_PACKAGES_DIR}/node_modules/.bin:${process.env.PATH}`,
            },
          }
        : {
            type: cfg.type as 'sse' | 'http',
            url: cfg.url!,
            ...(cfg.headers && { headers: cfg.headers }),
          },
    ]),
  );
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Feishu credential resolution
// ---------------------------------------------------------------------------

interface FeishuMcpEnv {
  FEISHU_APP_ID: string;
  FEISHU_APP_SECRET: string;
  FEISHU_DOMAIN: string;
  FEISHU_TOOLS_DOC: string;
  FEISHU_TOOLS_WIKI: string;
  FEISHU_TOOLS_DRIVE: string;
  FEISHU_TOOLS_PERM: string;
}

/**
 * Resolve Feishu credentials from Secrets Manager and return env vars
 * for the MCP server subprocess.  Returns null if feishu config is absent.
 */
async function resolveFeishuEnv(
  payload: InvocationPayload,
  logger: pino.Logger,
): Promise<FeishuMcpEnv | null> {
  if (!payload.feishu) return null;

  try {
    const secret = await secretsManager.send(
      new GetSecretValueCommand({ SecretId: payload.feishu.credentialSecretArn }),
    );
    const creds = JSON.parse(secret.SecretString || '{}') as Record<string, string>;

    if (!creds.appId || !creds.appSecret) {
      logger.warn({ botId: payload.botId }, 'Feishu secret missing appId/appSecret');
      return null;
    }

    return {
      FEISHU_APP_ID: creds.appId,
      FEISHU_APP_SECRET: creds.appSecret,
      FEISHU_DOMAIN: payload.feishu.domain ?? 'feishu',
      FEISHU_TOOLS_DOC: payload.feishu.tools.doc ? '1' : '0',
      FEISHU_TOOLS_WIKI: payload.feishu.tools.wiki ? '1' : '0',
      FEISHU_TOOLS_DRIVE: payload.feishu.tools.drive ? '1' : '0',
      FEISHU_TOOLS_PERM: payload.feishu.tools.perm ? '1' : '0',
    };
  } catch (err) {
    logger.warn({ err, botId: payload.botId }, 'Failed to resolve feishu credentials');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main invocation handler
// ---------------------------------------------------------------------------

export async function handleInvocation(
  payload: InvocationPayload,
  logger: pino.Logger,
): Promise<InvocationResult> {
  return _handleInvocation(payload, logger);
}

async function _handleInvocation(
  payload: InvocationPayload,
  logger: pino.Logger,
): Promise<InvocationResult> {
  const { botId, botName, groupJid, userId, prompt, sessionPath, memoryPaths } = payload;

  // forceNewSession only affects the SDK's `continue` flag (see runAgentQuery);
  // it does NOT trigger local/S3 cleanup — the microVM (AgentCore) or dedicated
  // task (ECS) is 1:1 bound to this (botId, groupJid), so no cross-session
  // state leakage is possible. SDK `continue: false` alone is sufficient to
  // start a fresh conversation on model/provider change.
  let forceNewSession = !!payload.forceNewSession;

  // 1. Get scoped credentials (STS ABAC — userId + botId tags)
  logger.info({ botId, userId }, 'Acquiring scoped credentials');
  const scopedClients = await getScopedClients(userId, botId);
  const s3 = scopedClients.s3;

  const syncPaths: SyncPaths = {
    sessionPath,
    botClaude: memoryPaths.botClaude,
    groupPrefix: memoryPaths.groupPrefix,
    learningsPrefix: memoryPaths.learnings,
  };

  // 1b. Install MCP server npm packages. Independent of the workspace, so it runs
  //     alongside the sync below and is awaited before the agent starts.
  const mcpPackagesReady = payload.mcpConfigs?.length
    ? installMcpPackages(payload.mcpConfigs, logger)
    : undefined;

  // 2. Two-path sync from S3 → local workspace
  if (syncState.initialized) {
    // Subsequent request on the same microVM/task → incremental
    logger.info({ botId, groupJid }, 'Incremental sync (session continuation)');
    if (payload.skills?.length) {
      await downloadSkills(s3, SESSION_BUCKET, payload.skills, logger);
    }
    await incrementalSyncFromS3(s3, SESSION_BUCKET, syncPaths, logger, syncState);
  } else {
    // First request on this microVM/task → full sync
    logger.info({ botId, groupJid }, 'Full sync (first request)');
    if (payload.skills?.length) {
      await downloadSkills(s3, SESSION_BUCKET, payload.skills, logger);
    }
    await syncFromS3(s3, SESSION_BUCKET, syncPaths, logger, syncState);
  }

  // The session to resume may not be the one the sync kept locally. If its
  // transcript is gone altogether, start fresh: resuming would fail on this and
  // every later message until the user resets the session.
  if (payload.resumeSessionId && !forceNewSession) {
    const available = await ensureResumeTranscript(
      s3, SESSION_BUCKET, sessionPath, payload.resumeSessionId, logger, syncState,
    );
    if (!available) {
      logger.warn(
        { botId, groupJid, resumeSessionId: payload.resumeSessionId },
        'Transcript of the session to resume not found, starting a new session',
      );
      forceNewSession = true;
    }
  }

  // Take local snapshot before agent runs (for upload optimization)
  await syncState.takeLocalSnapshot([
    '/home/node/.claude',
    '/workspace/group',
    '/workspace/learnings',
  ]);
  syncState.initialized = true;
  logger.info({ botId, groupJid }, 'Workspace ready');

  // 2d. Download inbound attachments to /workspace/group/attachments/
  if (payload.attachments?.length) {
    await downloadAttachments(s3, SESSION_BUCKET, payload.attachments, logger);
  }

  // 2e. MCP server npm packages (started in 1b)
  await mcpPackagesReady;

  // 3. Copy bot operating manual to ~/.claude/CLAUDE.md if not present (first run)
  const TEMPLATES = '/app/templates';
  const BOT_CLAUDE_LOCAL = '/home/node/.claude/CLAUDE.md';
  if (!fs.existsSync(BOT_CLAUDE_LOCAL)) {
    const src = path.join(TEMPLATES, 'BOT_CLAUDE.md');
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, BOT_CLAUDE_LOCAL);
      logger.info('Default BOT_CLAUDE.md copied to ~/.claude/CLAUDE.md (first run)');
    }
  }
  // Ensure reference files available
  copyIfMissing(TEMPLATES, 'CODING_REFERENCE.md', '/workspace/reference');

  // 3b. Ensure settings.json exists (defensive — image ships one, but a prior
  //     S3 sync may have overwritten or deleted it)
  const SETTINGS_PATH = '/home/node/.claude/settings.json';
  if (!fs.existsSync(SETTINGS_PATH)) {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify({
      permissions: {
        allow: [
          'Edit(/home/node/.claude/*)',
          'Write(/home/node/.claude/*)',
        ],
      },
    }, null, 2));
    logger.info('Wrote settings.json with pre-authorized permissions');
  }

  // 4. Build append content (managed policy + identity + channel + runtime)
  const appendContent = buildAppendContent({
    botId,
    botName,
    channelType: payload.channelType,
    groupJid,
    model: payload.model,
    isScheduledTask: payload.isScheduledTask,
  });
  logger.info(
    { appendContentLength: appendContent.length },
    'Append content built',
  );

  const agentPrompt = prompt;

  // 6. Build environment for Claude Agent SDK
  //    Set provider-specific env vars based on modelProvider
  const sdkEnv: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_CODE_USE_BEDROCK: payload.modelProvider === 'anthropic-api' ? '0' : '1',
  };

  // 6b. Start credential proxy if proxyRules are provided
  let credProxy: CredentialProxy | null = null;
  const PROXY_PORT = 9090;

  if (payload.proxyRules && payload.proxyRules.length > 0) {
    try {
      credProxy = await startCredentialProxy(payload.proxyRules, PROXY_PORT, logger);

      // Check if there's an Anthropic rule — route SDK through proxy
      const anthropicRule = payload.proxyRules.find(
        (r) => r.target.includes('anthropic.com') || r.prefix.includes('anthropic'),
      );
      if (anthropicRule && payload.modelProvider === 'anthropic-api') {
        sdkEnv.ANTHROPIC_API_KEY = 'proxy-managed';
        sdkEnv.ANTHROPIC_BASE_URL = `http://127.0.0.1:${PROXY_PORT}${anthropicRule.prefix}`;
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to start credential proxy, falling back to direct credentials');
      credProxy = null;
    }
  }

  // Fall back to direct credentials if proxy is not active
  if (!credProxy && payload.modelProvider === 'anthropic-api') {
    if (payload.anthropicApiKey) {
      sdkEnv.ANTHROPIC_API_KEY = payload.anthropicApiKey;
    }
    if (payload.anthropicBaseUrl) {
      sdkEnv.ANTHROPIC_BASE_URL = payload.anthropicBaseUrl;
    }
  }

  // 7. Resolve MCP server path (mcp-server.js in same dist directory)
  const mcpServerPath = path.join(__dirname, 'mcp-server.js');

  // 7b. Resolve feishu credentials from Secrets Manager (if applicable)
  const feishuEnv = await resolveFeishuEnv(payload, logger);

  // 8. Run Claude Agent SDK query
  logger.info('Starting agent query');
  let result;
  try {
    result = await runAgentQuery({
      prompt: agentPrompt,
      mcpServerPath,
      sdkEnv,
      appendContent,
      botId,
      botName,
      groupJid,
      userId,
      payload,
      feishuEnv,
      forceNewSession,
      logger,
    });
  } finally {
    // 8b. Always stop credential proxy, even on error (prevent EADDRINUSE on reuse)
    if (credProxy) {
      await credProxy.stop();
    }
  }

  // 9. Sync session and memory back to S3 (incremental — skip unchanged files)
  logger.info('Syncing session back to S3');
  await incrementalSyncToS3(s3, SESSION_BUCKET, syncPaths, logger, syncState);

  logger.info(
    { status: result.status, sessionId: result.newSessionId },
    'Invocation complete',
  );

  return result;
}

// ---------------------------------------------------------------------------
// Agent query execution
// ---------------------------------------------------------------------------

interface QueryParams {
  prompt: string;
  mcpServerPath: string;
  sdkEnv: Record<string, string | undefined>;
  appendContent: string;
  botId: string;
  botName: string;
  groupJid: string;
  userId: string;
  payload: InvocationPayload;
  feishuEnv: FeishuMcpEnv | null;
  forceNewSession: boolean;
  logger: pino.Logger;
}

async function runAgentQuery(params: QueryParams): Promise<InvocationResult> {
  const { prompt, mcpServerPath, sdkEnv, appendContent, payload, logger } = params;

  let newSessionId: string | undefined;
  let lastResult: string | null = null;
  let lastAssistantText: string | null = null; // Track last non-empty text from assistant
  let lastStreamedText: string | null = null; // Narration already streamed live to the channel
  let pendingNarration: string | null = null; // Buffered narration awaiting the next action tool
  let messageCount = 0;
  let resultCount = 0;
  let tokensUsed = 0;

  // Discover additional directories mounted at /workspace/extra/*
  // (same pattern as NanoClaw for plugin directories)
  const extraDirs: string[] = [];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        extraDirs.push(fullPath);
      }
    }
  }
  if (extraDirs.length > 0) {
    logger.info({ extraDirs }, 'Additional directories discovered');
  }

  // Diagnostic: log model/provider/env and MCP configs
  logger.info({
    model: payload.model || DEFAULT_MODEL,
    provider: payload.modelProvider,
    providerType: payload.providerType,
    bedrockMode: sdkEnv.CLAUDE_CODE_USE_BEDROCK,
    baseUrl: sdkEnv.ANTHROPIC_BASE_URL,
    hasApiKey: !!sdkEnv.ANTHROPIC_API_KEY,
    mcpConfigCount: payload.mcpConfigs?.length ?? 0,
    mcpConfigs: payload.mcpConfigs?.map(c => ({ name: c.name, type: c.type })),
    whitelistEnabled: payload.toolWhitelist?.mcpToolsEnabled,
    allowedMcpTools: payload.toolWhitelist?.allowedMcpTools,
  }, 'Query config');

  try {
    // Resume strategy:
    //   forceNewSession=true        → start fresh (no continue/resume)
    //   resumeSessionId provided    → resume that specific session (robust:
    //                                 searches all project dirs, not just cwd)
    //   otherwise                   → continue: true (fallback for bootstrap /
    //                                 first invocation before sessionId known)
    const resumeOrContinue: { continue?: boolean; resume?: string } = params.forceNewSession
      ? {}
      : payload.resumeSessionId
        ? { resume: payload.resumeSessionId }
        : { continue: true };

    // GenAI tracing: reconstruct per-turn `chat` spans from the SDK message
    // stream (the LLM calls happen in a subprocess and aren't auto-instrumented).
    // No-op unless AgentCore observability is enabled (see tracing.ts / otel.ts).
    const turns = createTurnTracer(payload, appendContent);
    turns.begin();
    // Input that drove the current turn: the user prompt first, then tool results.
    let pendingInput: string = prompt;

    for await (const message of queryWithMcpRecovery({
      prompt,
      options: {
        model: payload.model || DEFAULT_MODEL,
        cwd: '/workspace/group',
        additionalDirectories: extraDirs,
        ...resumeOrContinue,
        systemPrompt: {
          type: 'preset' as const,
          preset: 'claude_code' as const,
          append: appendContent,
          // appendContent varies per invocation (scheduled-task note, bot name,
          // model) while sessions are resumed — render it fresh every request
          // instead of letting the SDK pin the first one for the session.
          snapshot: false,
        },
        // Same tool allowlist as NanoClaw's agent-runner
        allowedTools: [
          'Bash',
          'Read',
          'Write',
          'Edit',
          'Glob',
          'Grep',
          'WebSearch',
          'WebFetch',
          'Task',
          'TaskOutput',
          'TaskStop',
          'TeamCreate',
          'TeamDelete',
          'SendMessage',
          'TodoWrite',
          'ToolSearch',
          'Skill',
          'NotebookEdit',
          'mcp__nanoclawbot__*',
          // Dynamic MCP server tool wildcards
          ...(payload.mcpConfigs?.map((cfg) => `mcp__${cfg.name}__*`) ?? []),
        ],
        disallowedTools: [
          'CronCreate',
          'CronDelete',
          'CronList',
        ],
        env: sdkEnv,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['user', 'project'],
        maxTurns: payload.maxTurns,
        mcpServers: {
          nanoclawbot: {
            command: 'node',
            args: [mcpServerPath],
            env: {
              CLAWBOT_BOT_ID: params.botId,
              CLAWBOT_BOT_NAME: params.botName,
              CLAWBOT_GROUP_JID: params.groupJid,
              CLAWBOT_USER_ID: params.userId,
              CLAWBOT_CHANNEL_TYPE: payload.channelType,
              // Scoped credentials are inherited from process.env
              // (the runtime's IAM role can assume the scoped role)
              SCOPED_ROLE_ARN: process.env.SCOPED_ROLE_ARN || '',
              AWS_REGION: process.env.AWS_REGION || 'us-east-1',
              SQS_REPLIES_URL: process.env.SQS_REPLIES_URL || '',
              TABLE_TASKS: process.env.TABLE_TASKS || '',
              SCHEDULER_ROLE_ARN: process.env.SCHEDULER_ROLE_ARN || '',
              SQS_MESSAGES_ARN: process.env.SQS_MESSAGES_ARN || '',
              // Feishu/Lark tool credentials (conditionally set)
              ...(params.feishuEnv ?? {}),
            },
          },
          // Dynamic MCP servers from invocation payload
          ...buildDynamicMcpServers(payload.mcpConfigs),
        },
        hooks: {
          ...((payload.toolWhitelist?.mcpToolsEnabled || payload.toolWhitelist?.skillsEnabled) && {
            PreToolUse: [{
              hooks: [createToolWhitelistHook(payload, logger)],
            }],
          }),
        },
      },
    }, logger)) {
      messageCount++;

      switch (message.type) {
        case 'system': {
          const subtype = (message as { subtype?: string }).subtype;
          if (subtype === 'init') {
            newSessionId = message.session_id;
            logger.info({ sessionId: newSessionId }, 'Session initialized');
          } else {
            logger.info({ subtype }, 'System message');
          }
          break;
        }

        case 'assistant': {
          const msg = (message as { message?: { content?: unknown[]; model?: string; stop_reason?: string | null; usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } } }).message;
          const usage = msg?.usage;
          if (usage) {
            tokensUsed += (usage.input_tokens || 0) + (usage.output_tokens || 0) + (usage.cache_creation_input_tokens || 0);
          }
          // Extract tool_use blocks from assistant content
          const content = msg?.content as Array<{ type: string; name?: string; id?: string; text?: string; input?: unknown }> | undefined;
          const toolUses = content?.filter((b) => b.type === 'tool_use').map((b) => b.name) || [];
          const textBlocks = content?.filter((b) => b.type === 'text').map((b) => (b.text || '').slice(0, 200)) || [];
          // Track last non-empty assistant text for fallback when SDK result is empty
          const fullText = content?.filter((b) => b.type === 'text').map((b) => b.text || '').join('\n').trim();
          if (fullText) {
            lastAssistantText = fullText;
          }
          // Stream the model's narration (text that precedes a tool call) to the
          // channel in real-time, reusing the send_message reply path.
          //
          // The Agent SDK delivers the model's narration text and its tool_use as
          // SEPARATE assistant messages — they never co-occur in one message — so
          // we buffer the latest narration text and flush it when the next *action*
          // tool call arrives (a real step like search/bash/MCP). We skip reply
          // tools (send_message/send_file), which already deliver their own content.
          // The final answer is a trailing text message with no tool after it, so it
          // is never flushed here — sendFinalReply delivers it. Best-effort: a failed
          // send must never break the agent loop.
          const hasActionTool = toolUses.some((name) => !!name && !REPLY_TOOL_NAMES.has(name));
          if (fullText && hasActionTool) {
            // Defensive: text + action in the same message (not observed today, but
            // cheap to handle if the SDK ever combines them).
            pendingNarration = null;
            lastStreamedText = fullText;
            await sendIntermediateMessage(payload, fullText).catch((e) =>
              logger.warn({ err: e }, 'Failed to stream intermediate narration'),
            );
          } else if (fullText) {
            // Text-only message — candidate narration for the next action tool.
            pendingNarration = fullText;
          } else if (hasActionTool && pendingNarration) {
            // Tool-only message preceded by buffered narration — flush it now.
            const narration = pendingNarration;
            pendingNarration = null;
            lastStreamedText = narration;
            await sendIntermediateMessage(payload, narration).catch((e) =>
              logger.warn({ err: e }, 'Failed to stream intermediate narration'),
            );
          }
          logger.info(
            {
              model: msg?.model,
              inputTokens: usage?.input_tokens,
              outputTokens: usage?.output_tokens,
              cacheCreation: usage?.cache_creation_input_tokens,
              cacheRead: usage?.cache_read_input_tokens,
              toolUses: toolUses.length > 0 ? toolUses : undefined,
              textPreview: textBlocks.length > 0 ? textBlocks[0].slice(0, 150) : undefined,
            },
            'Assistant response',
          );
          // GenAI trace: emit a `chat <model>` span for this inference turn.
          turns.recordAssistantTurn({
            responseModel: msg?.model,
            inputTokens: usage?.input_tokens,
            outputTokens: usage?.output_tokens,
            cacheCreationTokens: usage?.cache_creation_input_tokens,
            cacheReadTokens: usage?.cache_read_input_tokens,
            finishReason: msg?.stop_reason,
            toolUses: content?.filter((b) => b.type === 'tool_use').map((b) => ({ name: b.name, id: b.id, input: b.input })),
            outputText: fullText || undefined,
            inputText: pendingInput || undefined,
          });
          pendingInput = ''; // consumed; the next turn's input is the tool results
          break;
        }

        case 'user': {
          const userMsg = message as {
            parent_tool_use_id?: string | null;
            isSynthetic?: boolean;
            message?: { content?: unknown };
          };
          if (userMsg.parent_tool_use_id) {
            logger.info({ toolUseId: userMsg.parent_tool_use_id }, 'Tool result');
          }
          // Capture tool-result text as the next turn's input (for the chat span's
          // gen_ai.input attribute). Tool results arrive as tool_result blocks whose
          // `content` is a string or an array of {type:'text', text} parts.
          const uc = userMsg.message?.content;
          const resultText =
            typeof uc === 'string'
              ? uc
              : Array.isArray(uc)
                ? uc
                    .map((b) => {
                      const blk = b as { content?: unknown; text?: string };
                      const inner = blk.content ?? blk.text;
                      if (typeof inner === 'string') return inner;
                      if (Array.isArray(inner)) {
                        return inner.map((p) => (p as { text?: string }).text ?? '').join('');
                      }
                      return '';
                    })
                    .join('\n')
                    .trim()
                : '';
          if (resultText) pendingInput = resultText;
          // A tool-result message means the model's next inference is about to
          // begin — start timing the next `chat` span from here.
          turns.markInferenceStart();
          break;
        }

        case 'tool_use_summary': {
          const summary = (message as { summary?: string }).summary || '';
          logger.info({ summary: summary.slice(0, 300) }, 'Tool use summary');
          break;
        }

        case 'result': {
          resultCount++;
          const rm = message as { subtype?: string; result?: string; duration_ms?: number; num_turns?: number; total_cost_usd?: number; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string | null };
          lastResult = rm.result || null;
          logger.info(
            {
              subtype: rm.subtype,
              resultLength: rm.result?.length,
              durationMs: rm.duration_ms,
              numTurns: rm.num_turns,
              costUsd: rm.total_cost_usd,
              inputTokens: rm.usage?.input_tokens,
              outputTokens: rm.usage?.output_tokens,
              stopReason: rm.stop_reason,
              resultPreview: rm.result?.slice(0, 200),
            },
            'Agent result',
          );
          // GenAI trace: roll final usage/turns/cost up onto the invoke_agent span.
          turns.finalizeFromResult({
            inputTokens: rm.usage?.input_tokens,
            outputTokens: rm.usage?.output_tokens,
            numTurns: rm.num_turns,
            costUsd: rm.total_cost_usd,
            finishReason: rm.stop_reason,
          });
          break;
        }

        default:
          logger.debug({ type: message.type, messageCount }, 'SDK message');
      }
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error ? err.stack : undefined;
    const errorDetails = err && typeof err === 'object' ? Object.getOwnPropertyNames(err).reduce((acc, k) => { acc[k] = (err as Record<string, unknown>)[k]; return acc; }, {} as Record<string, unknown>) : {};
    logger.error({ error: errorMessage, errorStack, errorDetails, messageCount }, 'Agent query failed');
    return {
      status: 'error',
      result: lastResult,
      newSessionId,
      tokensUsed: tokensUsed || undefined,
      error: errorMessage,
    };
  }

  logger.info(
    { messageCount, resultCount, sessionId: newSessionId },
    'Agent query completed',
  );

  // Use lastAssistantText as fallback when SDK result is empty
  // (happens when the final turn is a tool call, not text).
  // For SDK slash commands (/context, /compact) the SDK may finish without any
  // assistant-level text at all — surface a canned confirmation so the user
  // sees the command actually did something.
  let finalResult = lastResult || lastAssistantText;
  // If the final fallback is text we already streamed live as narration (rare:
  // the turn ended on a tool-call message, e.g. maxTurns reached or empty SDK
  // result), don't send it twice — let server.ts emit a completion signal
  // (null result) to unblock the FIFO queue instead.
  if (finalResult && finalResult === lastStreamedText) {
    finalResult = null;
  }
  if (!finalResult && params.payload.sdkCommand) {
    finalResult = params.payload.sdkCommand === 'compact'
      ? '✓ 对话历史已压缩'
      : '✓ 上下文信息已更新';
  }

  return {
    status: 'success',
    result: finalResult,
    newSessionId,
    tokensUsed: tokensUsed || undefined,
  };
}

// ---------------------------------------------------------------------------
// Session detection
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Attachment download helper
// ---------------------------------------------------------------------------

async function downloadAttachments(
  s3: S3Client,
  bucket: string,
  attachments: Attachment[],
  logger: pino.Logger,
): Promise<void> {
  const attachDir = '/workspace/group/attachments';
  await mkdir(attachDir, { recursive: true });

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    try {
      // Sanitize fileName: strip directory components, replace unsafe chars
      const rawName = att.fileName || att.s3Key.split('/').pop() || 'file';
      const safeName = path.basename(rawName).replace(/[^\w.\-]/g, '_') || 'file';
      // Prefix with index to avoid collisions (e.g. multiple image.png)
      const fileName = attachments.length > 1 ? `${i}-${safeName}` : safeName;
      const localPath = path.join(attachDir, fileName);

      // Belt-and-suspenders path traversal check
      if (!localPath.startsWith(attachDir + '/')) {
        logger.warn({ fileName, localPath }, 'Attachment path traversal attempt, skipping');
        continue;
      }

      const resp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: att.s3Key }));
      if (resp.Body) {
        const bytes = await resp.Body.transformToByteArray();
        await writeFile(localPath, Buffer.from(bytes));
        logger.info({ s3Key: att.s3Key, localPath, size: bytes.length }, 'Attachment downloaded');
      }
    } catch (err) {
      logger.warn({ err, s3Key: att.s3Key }, 'Failed to download attachment, skipping');
    }
  }
}

// ---------------------------------------------------------------------------
// Template copy helper
// ---------------------------------------------------------------------------

function copyIfMissing(templateDir: string, fileName: string, destDir: string): void {
  const src = path.join(templateDir, fileName);
  const dest = path.join(destDir, fileName);
  try {
    if (!fs.existsSync(dest) && fs.existsSync(src)) {
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(src, dest);
    }
  } catch {
    // Non-fatal — templates are a nice-to-have
  }
}
