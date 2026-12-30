[← 返回架构总览](../CLOUD_ARCHITECTURE.md)

## 9. Agent 执行层

> 对应 NanoClaw 的 `container/agent-runner/` + `container/Dockerfile`。
> 从 stdin/stdout + 文件 IPC 模式改造为 HTTP 服务 + AWS SDK 直调。

### 9.1 AgentCore Runtime 部署配置

部署通过 `scripts/deploy.sh` 自动完成 (Step 8)，等效于:

```bash
aws bedrock-agentcore-control create-agent-runtime \
  --agent-runtime-name "nanoclawbot_${STAGE}" \
  --agent-runtime-artifact '{"containerConfiguration":{"containerUri":"${ECR_URI}/nanoclawbot-agent:latest"}}' \
  --role-arn "${AGENT_BASE_ROLE_ARN}" \
  --network-configuration '{"networkMode":"PUBLIC"}' \
  --environment-variables '{
    "CLAUDE_CODE_USE_BEDROCK": "1",
    "SCOPED_ROLE_ARN": "...",
    "SESSION_BUCKET": "nanoclawbot-${STAGE}-data-...",
    "SQS_REPLIES_URL": "...",
    "TABLE_TASKS": "nanoclawbot-${STAGE}-tasks",
    "SCHEDULER_ROLE_ARN": "...",
    "SQS_MESSAGES_ARN": "..."
  }'
```

脚本会先检查同名 runtime 是否已存在 (幂等)，创建后轮询 `get-agent-runtime` 直到状态为 `READY`。

**调用方式 (Dispatcher → AgentCore) — 异步 Fire-and-Forget:**

Control Plane 使用 `@aws-sdk/client-bedrock-agentcore` SDK 调用，采用异步模式:

```typescript
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';

const agentcoreClient = new BedrockAgentCoreClient({ region });

// Dispatcher 发送调用请求，Agent Runtime 立即返回 { status: 'accepted' }
const response = await agentcoreClient.send(new InvokeAgentRuntimeCommand({
  agentRuntimeArn: config.agentcore.runtimeArn,
  payload: Buffer.from(JSON.stringify(invocationPayload)),
  contentType: 'application/json',
  accept: 'application/json',
  runtimeSessionId: `${botId}---${groupJid}`,
}));

const resultText = await response.response?.transformToString();
const body = JSON.parse(resultText) as InvocationResult; // { status: 'accepted' }
```

使用 AWS SDK 而非 `fetch()` 的优势: 自动处理 IAM SigV4 签名、重试、区域路由。

**异步执行模型:** `/invocations` 收到请求后立即返回 `{ status: 'accepted' }`，Agent 在后台执行。执行完成后通过 SQS Reply Queue 发送最终回复（含 session/usage metadata）。这避免了同步阻塞导致 `/ping` 无法响应、AgentCore 15 分钟超时终止 session 的问题。

### 9.2 容器架构

```
clawbot-agent 容器 (ARM64, node:22-slim)
│
├── Fastify HTTP 服务 (:8080)
│   ├── POST /invocations   → Agent 执行入口
│   ├── GET  /ping          → 健康检查 (Healthy / HealthyBusy)
│   └── POST /warmup        → AgentCore V2 构建期预热 hook (仅部署时调用)
│
├── Claude Agent SDK (@anthropic-ai/claude-agent-sdk)
│   ├── query() — 流式消息处理
│   ├── MessageStream — 保持 AsyncIterable 开启 (支持 Agent Teams)
│   ├── Hooks: PreCompact → 归档对话到 S3
│   └── CLAUDE_CODE_USE_BEDROCK=1/0 → Bedrock (IAM Role) 或 Anthropic API (API Key)
│
├── MCP Server (nanoclawbot, stdio 传输)
│   ├── send_message     → SQS 回复队列 (中间消息即时送达)
│   ├── schedule_task    → DynamoDB + EventBridge Scheduler (含验证)
│   ├── list_tasks       → DynamoDB 查询 (当前 bot 的所有任务)
│   ├── pause_task       → DynamoDB 更新 + 禁用 EventBridge schedule
│   ├── resume_task      → DynamoDB 更新 + 启用 EventBridge schedule
│   ├── cancel_task      → DynamoDB 删除 + 删除 EventBridge schedule
│   ├── update_task      → DynamoDB 更新 + 更新 EventBridge schedule
│   └── 验证: validateCron/validateInterval/validateOnce
│
├── S3 Client (Scoped via STS ABAC)
│   ├── 首次请求: syncFromS3 — 全量下载 session + bot CLAUDE.md + group + learnings
│   │              （session 目录只下载每个 projects/<hash>/ 下最新的 .jsonl，
│   │               历次 model 切换遗留的旧 JSONL 被跳过以省下载成本；
│   │               每个目录 32 个文件并发下载）
│   ├── 后续请求: incrementalSyncFromS3 — 跳过 session 目录，基于 ETag 增量同步记忆文件
│   ├── 恢复前:   ensureResumeTranscript — 要恢复的 session 不在本地时从 S3 单独下载
│   │              （最新的 JSONL 可能来自一次失败的新会话）；S3 上也没有则新开 session
│   └── 结束时:   incrementalSyncToS3   — 基于 mtime+size 快照上传变更文件
│
├── 系统依赖
│   ├── Chromium (agent-browser 浏览器自动化)
│   ├── git, curl (Agent Bash 工具需要)
│   └── agent-browser CLI (全局安装)
│
├── Session 绑定不变量
│   └── 一个 microVM（AgentCore）/ Fargate task（ECS）永远只服务一个 (botId, groupJid)。
│      AgentCore 按 runtimeSessionId=${botId}---${groupJid} 路由；ECS 模式由 Task Manager
│      保证专属 task。因此无需"session 切换"清理逻辑；model/provider 变更只需给 SDK
│      传 continue:false，旧 session JSONL 保留在本地/S3 也不会干扰。
│
└── 文件系统布局
    /etc/claude-code/
    └── CLAUDE.md           # Managed policy (组织级安全策略, 只读, Docker 镜像打包)

    /home/node/.claude/
    ├── CLAUDE.md           # Bot 运营手册 (身份/灵魂/用户/规则, Claude Code user 级加载)
    └── projects/...        # Claude Code session 文件 (从 S3 恢复)

    /workspace/
    ├── group/              # 工作目录 (cwd)
    │   ├── CLAUDE.md       # Group 记忆 (Claude Code project 级加载, 读写)
    │   └── conversations/  # 对话归档 (PreCompact hook 写入)
    ├── learnings/          # 学习日志 (errors, corrections, improvements)
    ├── reference/          # 参考文件 (CODING_REFERENCE.md, 按需读取)
    └── extra/              # 额外挂载目录 (可选, 插件用)
```

**MCP 启动恢复：** 每次调用先创建 SDK 会话，暂缓提交用户或定时任务的 prompt，
通过 `mcpServerStatus()` 等待连接完成。连接失败的服务器在同一会话内通过
`reconnectMcpServer()` 最多重试两次，重试前分别等待 1 秒、2 秒。`MCP_TIMEOUT`
默认设为 `120000` 毫秒，可通过 Agent Runtime 环境变量覆盖；该变量控制 MCP
连接超时，工具执行超时仍由 SDK 的 `MCP_TOOL_TIMEOUT` 控制。

`nanoclawbot` 必须连接成功才能开始任务，重试耗尽后返回明确错误，避免任务在
缺少 `send_message`、`schedule_task`、`send_file` 等工具时继续执行。
可选 MCP 服务器仍不可用时记录警告并继续，`needs-auth` 和 `disabled` 状态不自动重试。
恢复只发生在提交 prompt 之前，不重新执行 agent turn，以免重复发消息或创建定时任务；
调用结束或恢复失败时关闭 SDK 会话。

### 9.3 Dockerfile

多阶段构建，从仓库根目录执行 (`docker build -f agent-runtime/Dockerfile .`)，
与 control-plane Dockerfile 结构一致，使用 npm workspaces 解析 `@clawbot/shared` 依赖:

```dockerfile
# ── Stage 1: Builder ──────────────────────────────────────────────────────
FROM --platform=linux/arm64 node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY shared/tsconfig.json shared/
COPY shared/src/ shared/src/
COPY agent-runtime/package.json agent-runtime/
COPY agent-runtime/tsconfig.json agent-runtime/
COPY tsconfig.base.json ./

RUN npm ci --workspace=@clawbot/shared --workspace=@clawbot/agent-runtime

COPY shared/ shared/
RUN npm run build --workspace=@clawbot/shared

COPY agent-runtime/src/ agent-runtime/src/
RUN npm run build --workspace=@clawbot/agent-runtime

# ── Stage 2: Runner ───────────────────────────────────────────────────────
FROM --platform=linux/arm64 node:22-slim

# 系统依赖: Chromium + 字体 + 构建工具
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium fonts-liberation fonts-noto-cjk fonts-noto-color-emoji \
    libgbm1 libnss3 libatk-bridge2.0-0 libgtk-3-0 libx11-xcb1 \
    libxcomposite1 libxdamage1 libxrandr2 libasound2 \
    libpangocairo-1.0-0 libcups2 libdrm2 libxshmfence1 \
    git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

# 全局安装 agent-browser 和 claude-code CLI
RUN npm install -g @anthropic-ai/claude-code agent-browser

WORKDIR /app
COPY --from=builder /app/agent-runtime/dist/ ./dist/
COPY --from=builder /app/node_modules/ ./node_modules/
COPY --from=builder /app/shared/dist/ ./node_modules/@clawbot/shared/dist/
COPY --from=builder /app/shared/package.json ./node_modules/@clawbot/shared/
COPY --from=builder /app/agent-runtime/package.json ./

# 工作目录 + managed policy
RUN mkdir -p /workspace/group /workspace/learnings /workspace/reference /workspace/extra /home/node/.claude /etc/claude-code
COPY agent-runtime/templates/MANAGED_CLAUDE.md /etc/claude-code/CLAUDE.md
RUN chown -R node:node /workspace && chmod 777 /home/node

ENV CLAUDE_CODE_USE_BEDROCK=1
ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080
USER node
CMD ["node", "dist/server.js"]
```

### 9.4 HTTP 服务实现

#### 入口 `server.ts`

```typescript
import Fastify from 'fastify';
import { handleInvocation } from './handler.js';
import { isAgentBusy } from './state.js';

const app = Fastify({ logger: true });

// AgentCore 健康检查 — 必须快速返回，不能被 Agent 执行阻塞
app.get('/ping', async () => ({
  status: isAgentBusy() ? 'HealthyBusy' : 'Healthy',
  time_of_last_update: Math.floor(Date.now() / 1000),
}));

// Agent 调用入口 — 异步 fire-and-forget
app.post('/invocations', async (req, reply) => {
  const payload = req.body as InvocationPayload;
  setBusy();
  // 后台执行，立即返回 ack
  runInBackground(payload).catch(err => logger.error(err));
  return reply.send({ status: 'accepted' });
});

// 后台执行: Agent 完成后通过 SQS Reply Queue 发送结果
async function runInBackground(payload: InvocationPayload) {
  try {
    const result = await handleInvocation(payload);
    if (result.status === 'success' && result.result) {
      await sendFinalReply(payload, result); // → SQS Reply Queue
    }
  } catch (error) {
    await sendErrorReply(payload, error);    // → SQS Reply Queue
  } finally {
    setIdle();
  }
}

app.listen({ port: 8080, host: '0.0.0.0' });
```

**关键：异步 fire-and-forget 模式。** `/invocations` 立即返回 `{ status: 'accepted' }`，Agent 在后台执行。执行期间 `/ping` 返回 `HealthyBusy`，完成后返回 `Healthy`。结果通过 SQS Reply Queue 回传给 Control Plane 的 Reply Consumer，由其负责发送 Channel 回复、更新 session、追踪 usage。这确保无论 Agent 执行多长时间，`/ping` 都能正常响应，避免 AgentCore 15 分钟超时问题。

#### 调用处理 `handler.ts`

```typescript
import { query } from '@anthropic-ai/claude-agent-sdk';
import { syncFromS3, syncToS3 } from './s3-sync.js';
import { createScopedClients, ScopedClients } from './scoped-credentials.js';
import { MessageStream } from './message-stream.js';
import { createMcpConfig } from './mcp-tools.js';
import { createPreCompactHook } from './hooks.js';
import { formatMessages, stripInternalTags } from './router.js';
import { setBusy, setIdle } from './state.js';

export interface InvocationPayload {
  input: {
    botId: string;
    botName: string;
    groupJid: string;
    userId: string;
    prompt: string;           // 已格式化的 XML 消息
    sessionPath: string;      // S3: {userId}/{botId}/sessions/{groupJid}/
    memoryPaths: {
      botClaude: string;      // S3: {userId}/{botId}/CLAUDE.md
      groupPrefix: string;    // S3: {userId}/{botId}/workspace/{gid}/ (full directory sync)
      learnings?: string;     // S3: {userId}/{botId}/learnings/
    };
    model?: string;           // Model ID (Bedrock 格式或 Anthropic API 格式)
    modelProvider?: ModelProvider; // 'bedrock' (默认) | 'anthropic-api'
    anthropicApiKey?: string;  // Anthropic API key (从 Secrets Manager 解析)
    anthropicBaseUrl?: string; // 自定义 API endpoint (代理/兼容 API)
    attachments?: Attachment[];  // 多媒体附件 (Webhook 预上传到 S3)
    isScheduledTask?: boolean;
    isGroupChat?: boolean;
    maxTurns?: number;
  };
}

export interface Attachment {
  type: 'image' | 'voice' | 'document' | 'video';
  s3Key: string;             // S3 对象 key
  fileName: string;          // 原始文件名
  mimeType: string;          // MIME 类型
  size: number;              // 字节数
}

export interface InvocationResult {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
}

// 进程级同步状态：首次请求后 initialized=true，用于区分全量 vs 增量同步。
// 不需要 sessionKey 追踪——AgentCore (runtimeSessionId) 和 ECS Task Manager 都保证
// 一个 microVM/task 永远只服务一个 (botId, groupJid)，跨 session 污染不可能发生。
import { syncState } from './sync-state.js';

export async function handleInvocation(payload: InvocationPayload): Promise<InvocationResult> {
  const { botId, botName, groupJid, userId, prompt, sessionPath, memoryPaths,
          attachments, isScheduledTask, maxTurns, resumeSessionId } = payload;
  let { forceNewSession } = payload;

  setBusy();

  try {
    // ── 1. 获取 Scoped 凭证 (ABAC: IAM 层面限定 {userId}/{botId}/) ──
    const scopedClients = await getScopedClients(userId, botId);

    // ── 2. 两路径 S3 同步 ──
    // forceNewSession 仅影响 SDK 的 continue 标志，不触发任何文件清理——
    // 旧 session JSONL 留在本地/S3 都不会干扰 SDK 的 most-recent 选择。
    const syncPaths = {
      sessionPath,                                // → /home/node/.claude/
      botClaude:  memoryPaths.botClaude,          // → /home/node/.claude/CLAUDE.md
      groupPrefix: memoryPaths.groupPrefix,       // → /workspace/group/
      learningsPrefix: memoryPaths.learnings,     // → /workspace/learnings/
    };
    if (syncState.initialized) {
      // 后续请求：增量（ETag diff + 删除已从 S3 消失的本地文件，跳过 session 目录）
      await incrementalSyncFromS3(scopedClients.s3, SESSION_BUCKET, syncPaths, logger, syncState);
    } else {
      // 首次请求：全量。session 目录只下载每个 projects/<hash>/ 最新 JSONL。
      await syncFromS3(scopedClients.s3, SESSION_BUCKET, syncPaths, logger, syncState);
    }
    // 确保要恢复的 session JSONL 在本地；彻底缺失时改为新开 session，避免每条消息都恢复失败。
    if (resumeSessionId && !forceNewSession) {
      forceNewSession = !(await ensureResumeTranscript(
        scopedClients.s3, SESSION_BUCKET, sessionPath, resumeSessionId, logger, syncState));
    }

    // ── 3. 记录本地快照（上传阶段用于 mtime+size 对比，跳过未变更文件） ──
    await syncState.takeLocalSnapshot([
      '/home/node/.claude', '/workspace/group', '/workspace/learnings',
    ]);
    syncState.initialized = true;

    // ── 4. 模板检查: 首次运行 → 复制 BOT_CLAUDE.md ──
    if (!existsSync('/home/node/.claude/CLAUDE.md')) {
      copyFileSync('/app/templates/BOT_CLAUDE.md', '/home/node/.claude/CLAUDE.md');
    }

    // ── 5. 构建 Append Content (详见 §16) ──
    const appendContent = buildAppendContent({
      botId, botName, channelType, groupJid, model, isScheduledTask,
    });

    // ── 6. 下载并引用附件 (图片/文件/语音) ──
    if (attachments?.length) {
      await downloadAttachments(scopedClients.s3, attachments, '/workspace/group/attachments/');
    }

    // ── 7. 执行 Claude Agent SDK ──
    let newSessionId: string | undefined;
    let lastResult: string | null = null;

    for await (const message of query({
      prompt: agentPrompt,
      options: {
        cwd: '/workspace/group',
        additionalDirectories: extraDirs,        // /workspace/extra/* (可选)
        continue: !forceNewSession,              // model/provider 变更时 false → SDK 新开 session
        systemPrompt: {
          type: 'preset', preset: 'claude_code', append: appendContent,
        },
        settingSources: ['user', 'project'],  // 原生加载 CLAUDE.md
        allowedTools: [
          'Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep',
          'WebSearch', 'WebFetch',
          'Task', 'TaskOutput', 'TaskStop',
          'TeamCreate', 'TeamDelete', 'SendMessage',
          'TodoWrite', 'ToolSearch', 'Skill', 'NotebookEdit',
          'mcp__nanoclawbot__*',
        ],
        maxTurns: payload.maxTurns,
        env: {
          ...process.env,
          CLAUDE_CODE_USE_BEDROCK: payload.modelProvider === 'anthropic-api' ? '0' : '1',
          ...(payload.modelProvider === 'anthropic-api' && {
            ANTHROPIC_API_KEY: payload.anthropicApiKey,
            ANTHROPIC_BASE_URL: payload.anthropicBaseUrl,
          }),
        },
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        // settingSources already set above
        mcpServers: {
          nanoclawbot: {
            command: 'node',
            args: [mcpServerPath],
            env: { CLAWBOT_BOT_ID, CLAWBOT_GROUP_JID, CLAWBOT_USER_ID, ... },
          },
        },
        hooks: {
          PreCompact: [{ hooks: [createPreCompactHook(botName)] }],
        },
      }
    })) {
      // 捕获 session ID
      if (message.type === 'system' && message.subtype === 'init') {
        newSessionId = message.session_id;
      }

      // 捕获最终结果
      if (message.type === 'result') {
        const text = 'result' in message ? (message as any).result : null;
        if (text) lastResult = text;
      }
    }

    // ── 8. 增量回写到 S3（基于快照 mtime+size 比对，只上传变更文件） ──
    await incrementalSyncToS3(scopedClients.s3, SESSION_BUCKET, syncPaths, logger, syncState);

    setIdle();

    return {
      status: 'success',
      result: lastResult ? stripInternalTags(lastResult) : null,
      newSessionId,
    };

  } catch (err) {
    setIdle();
    const errorMessage = err instanceof Error ? err.message : String(err);
    return { status: 'error', result: null, error: errorMessage };
  }
}
```

### 9.5 MCP 工具 (替代文件 IPC)

> 对应 NanoClaw 的 `container/agent-runner/src/ipc-mcp-stdio.ts`。
> 核心变化：**从文件 IPC 改为直接调用 AWS SDK。**

```typescript
// mcp-tools.ts — Agent 容器内的 MCP Server

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { DynamoDBClient, PutItemCommand, ... } from '@aws-sdk/client-dynamodb';
import { SchedulerClient, CreateScheduleCommand, ... } from '@aws-sdk/client-scheduler';

const sqs = new SQSClient({});
const dynamodb = new DynamoDBClient({});
const scheduler = new SchedulerClient({});

export function createMcpConfig(ctx: { botId: string; groupJid: string; userId: string }) {
  return {
    clawbot: {
      command: 'node',
      args: [MCP_SERVER_PATH],
      env: {
        CLAWBOT_BOT_ID: ctx.botId,
        CLAWBOT_GROUP_JID: ctx.groupJid,
        CLAWBOT_USER_ID: ctx.userId,
        CLAWBOT_REPLY_QUEUE_URL: process.env.CLAWBOT_REPLY_QUEUE_URL!,
      },
    },
  };
}
```

**工具对比 (NanoClaw vs Cloud):**

| NanoClaw 工具 | 实现方式 | Cloud 工具 | 实现方式 |
|--------------|---------|-----------|---------|
| `send_message` | 写文件到 IPC/messages/ | `send_message` | SQS SendMessage (回复队列) |
| `schedule_task` | 写文件到 IPC/tasks/ | `schedule_task` | DynamoDB PutItem + EventBridge CreateSchedule |
| `list_tasks` | 读 IPC/current_tasks.json | `list_tasks` | DynamoDB Query |
| `pause_task` | 写文件到 IPC/tasks/ | `pause_task` | DynamoDB UpdateItem + EventBridge UpdateSchedule |
| `resume_task` | 写文件到 IPC/tasks/ | `resume_task` | DynamoDB UpdateItem + EventBridge UpdateSchedule |
| `cancel_task` | 写文件到 IPC/tasks/ | `cancel_task` | DynamoDB DeleteItem + EventBridge DeleteSchedule |
| `update_task` | 写文件到 IPC/tasks/ | `update_task` | DynamoDB UpdateItem + EventBridge UpdateSchedule |
| `register_group` | 写文件到 IPC/tasks/ (主群组) | _(移除)_ | 由 Web UI 管理 |

**send_message 实现：**

```typescript
server.tool(
  'send_message',
  'Send a message to the user/group immediately.',
  {
    text: z.string().describe('Message text'),
    sender: z.string().optional().describe('Sender identity name'),
  },
  async (args) => {
    // 发到 SQS 回复队列，Fargate Control Plane 消费后调 Channel API
    await sqs.send(new SendMessageCommand({
      QueueUrl: process.env.CLAWBOT_REPLY_QUEUE_URL,
      MessageBody: JSON.stringify({
        type: 'reply',
        botId: process.env.CLAWBOT_BOT_ID,
        groupJid: process.env.CLAWBOT_GROUP_JID,
        text: args.text,
        sender: args.sender,
        timestamp: new Date().toISOString(),
      }),
    }));

    return { content: [{ type: 'text', text: 'Message sent.' }] };
  },
);
```

**schedule_task 实现：**

```typescript
server.tool(
  'schedule_task',
  '(同 NanoClaw 的 schedule_task 描述)',
  { /* 同 NanoClaw 的参数 schema */ },
  async (args) => {
    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const botId = process.env.CLAWBOT_BOT_ID!;

    // 1. 写入 DynamoDB
    await dynamodb.send(new PutItemCommand({
      TableName: `${process.env.CLAWBOT_DYNAMODB_TABLE_PREFIX}tasks`,
      Item: {
        bot_id: { S: botId },
        task_id: { S: taskId },
        group_jid: { S: process.env.CLAWBOT_GROUP_JID! },
        prompt: { S: args.prompt },
        schedule_type: { S: args.schedule_type },
        schedule_value: { S: args.schedule_value },
        context_mode: { S: args.context_mode || 'group' },
        status: { S: 'active' },
        created_at: { S: new Date().toISOString() },
      },
    }));

    // 2. 创建 EventBridge Schedule
    const scheduleExpression = args.schedule_type === 'cron'
      ? `cron(${args.schedule_value})`
      : args.schedule_type === 'interval'
        ? `rate(${Math.round(parseInt(args.schedule_value) / 60000)} minutes)`
        : `at(${args.schedule_value})`;

    await scheduler.send(new CreateScheduleCommand({
      Name: `clawbot-${botId}-${taskId}`,
      ScheduleExpression: scheduleExpression,
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: {
        Arn: process.env.CLAWBOT_TASK_QUEUE_ARN!,
        Input: JSON.stringify({
          type: 'scheduled_task', botId, taskId,
          groupJid: process.env.CLAWBOT_GROUP_JID,
        }),
        RoleArn: process.env.CLAWBOT_SCHEDULER_ROLE_ARN!,
      },
      State: 'ENABLED',
    }));

    return {
      content: [{ type: 'text', text: `Task ${taskId} scheduled.` }],
    };
  },
);
```

### 9.6 S3 同步模块

> 对应 NanoClaw 的本地文件挂载。microVM 文件系统临时性，需要与 S3 双向同步。

```typescript
// s3-sync.ts

import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand,
  ListObjectsV2Command } from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

// 注意: 不创建全局 S3Client。所有 S3 操作使用 ABAC scoped client (由调用方传入)。
const BUCKET = process.env.CLAWBOT_S3_BUCKET!;

interface SyncPaths {
  sessionPath: string;      // S3: {userId}/{botId}/sessions/{groupJid}/
  botClaude: string;        // S3: {userId}/{botId}/CLAUDE.md
  groupPrefix: string;      // S3: {userId}/{botId}/workspace/{groupJid}/ (full directory sync)
  learningsPrefix?: string; // S3: {userId}/{botId}/learnings/
}

/**
 * Session 启动时: 从 S3 恢复文件到本地
 * @param s3 - ABAC scoped S3 client (限定 {userId}/{botId}/ 路径)
 * @param sharedS3 - 用户级 S3 client (限定 {userId}/ 路径, 用于共享记忆)
 */
export async function syncFromS3(s3: S3Client, bucket: string, paths: SyncPaths): Promise<void> {
  // 1. 恢复 Claude session 文件
  await downloadDirectory(s3, bucket, paths.sessionPath, '/home/node/.claude/');
  // 2. 恢复 Bot CLAUDE.md (运营手册, Claude Code user 级加载)
  await downloadFile(s3, bucket, paths.botClaude, '/home/node/.claude/CLAUDE.md');
  // 3. 恢复 Group 工作区 (CLAUDE.md, conversations/, .claude/, agent files)
  await downloadDirectory(s3, bucket, paths.groupPrefix, '/workspace/group/');
  // 4. 恢复 learnings
  if (paths.learningsPrefix) {
    await downloadDirectory(s3, bucket, paths.learningsPrefix, '/workspace/learnings/');
  }
}

/**
 * Agent 执行结束后: 回写变更到 S3
 * @param s3 - ABAC scoped S3 client (限定 {userId}/{botId}/ 路径)
 */
export async function syncToS3(s3: S3Client, bucket: string, paths: SyncPaths): Promise<void> {
  // 1. 回写 Claude session 文件
  await uploadDirectory(s3, bucket, '/home/node/.claude/', paths.sessionPath);
  // 2. 回写 Bot CLAUDE.md (Agent 可能更新了身份/灵魂/用户信息)
  await uploadFile(s3, bucket, '/home/node/.claude/CLAUDE.md', paths.botClaude);
  // 3. 回写 Group 工作区 (CLAUDE.md, conversations/, .claude/, agent files)
  await uploadDirectory(s3, bucket, '/workspace/group/', paths.groupPrefix);
  // 4. 回写 learnings
  if (paths.learningsPrefix) {
    await uploadDirectory(s3, bucket, '/workspace/learnings/', paths.learningsPrefix);
  }
}

async function downloadPrefix(s3: S3Client, s3Prefix: string, localDir: string): Promise<void> {
  let continuationToken: string | undefined;
  let totalFiles = 0;

  do {
    const response = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: s3Prefix,
      ContinuationToken: continuationToken,
      MaxKeys: 1000,
    }));

    for (const obj of response.Contents ?? []) {
      const relativePath = obj.Key!.slice(s3Prefix.length);
      if (!relativePath) continue;  // 跳过前缀本身

      const localPath = path.join(localDir, relativePath);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });

      const data = await s3.send(new GetObjectCommand({
        Bucket: BUCKET, Key: obj.Key!,
      }));
      const body = await data.Body!.transformToByteArray();
      fs.writeFileSync(localPath, body);
      totalFiles++;
    }

    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);

  if (totalFiles > 0) {
    console.log(`Downloaded ${totalFiles} files from s3://${BUCKET}/${s3Prefix}`);
  }
}

async function uploadFileIfChanged(s3: S3Client, localPath: string, s3Key: string): Promise<void> {
  if (!fs.existsSync(localPath)) return;

  const content = fs.readFileSync(localPath);

  // 对比 ETag 避免无变更的重复上传
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: s3Key }));
    const localMd5 = createHash('md5').update(content).digest('hex');
    // S3 ETag 对单次上传的对象就是 MD5 (加引号)
    if (head.ETag === `"${localMd5}"`) return;  // 无变更，跳过
  } catch {
    // 对象不存在或 HeadObject 失败，继续上传
  }

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: s3Key, Body: content,
  }));
}

async function uploadDirectory(s3: S3Client, localDir: string, s3Prefix: string): Promise<void> {
  if (!fs.existsSync(localDir)) return;

  const files = walkDir(localDir);
  for (const file of files) {
    const relativePath = path.relative(localDir, file);
    await uploadFileIfChanged(s3, file, s3Prefix + relativePath);
  }
}

/**
 * 清空本地工作目录 (session 切换时调用)
 */
export async function cleanLocalWorkspace(): Promise<void> {
  for (const dir of ['/workspace/group', '/workspace/learnings', '/workspace/reference', '/home/node/.claude']) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}
```

### 9.7 PreCompact Hook (对话归档)

> 直接移植 NanoClaw 的 `createPreCompactHook`，区别是归档文件同时写 S3。

```typescript
// hooks.ts

import { HookCallback, PreCompactHookInput } from '@anthropic-ai/claude-agent-sdk';
import { uploadFileIfChanged } from './s3-sync.js';
import fs from 'fs';

export function createPreCompactHook(botName: string, sessionPath: string): HookCallback {
  return async (input) => {
    const preCompact = input as PreCompactHookInput;
    const transcriptPath = preCompact.transcript_path;

    if (!transcriptPath || !fs.existsSync(transcriptPath)) return {};

    try {
      const content = fs.readFileSync(transcriptPath, 'utf-8');
      const messages = parseTranscript(content);   // 复用 NanoClaw 的 parseTranscript
      if (messages.length === 0) return {};

      const date = new Date().toISOString().split('T')[0];
      const name = sanitizeFilename(messages[0]?.content || 'conversation');
      const filename = `${date}-${name}.md`;

      // 写本地
      const localPath = `/workspace/group/conversations/${filename}`;
      fs.mkdirSync('/workspace/group/conversations', { recursive: true });
      const markdown = formatTranscriptMarkdown(messages, null, botName);
      fs.writeFileSync(localPath, markdown);

      // 同步到 S3
      await uploadFileIfChanged(localPath, `${sessionPath}conversations/${filename}`);
    } catch (err) {
      console.error(`PreCompact hook error: ${err}`);
    }

    return {};
  };
}
```

### 9.8 MessageStream (保留 NanoClaw 设计)

> 直接复用 NanoClaw 的 `MessageStream` 类。在 AgentCore 场景下，同一 session 内的后续
> `/invocations` 调用通过 push 新消息到 stream，支持 Agent Teams 子代理。

```typescript
// message-stream.ts — 与 NanoClaw 完全相同

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
}

export class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(text: string): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>(r => { this.waiting = r; });
      this.waiting = null;
    }
  }
}
```

### 9.9 Session 映射策略

```
AgentCore runtimeSessionId = "{bot_id}---{group_jid}"
                              (用 --- 分隔, 避免 # 在 URL 中转义)

每个 Bot 的每个 Group 有独立 Session:
  bot-abc---tg:-1001234     → microVM-1 (独立文件系统、CPU、内存)
  bot-abc---tg:-1005678     → microVM-2
  bot-xyz---tg:-1001234     → microVM-3 (不同 Bot 完全隔离)
```

**Session 生命周期 (AgentCore 管理):**

```
首次消息到达 (该 group 无活跃 session)
    │
    ▼
Dispatcher: InvokeAgentRuntime(runtimeSessionId=新)
    │
    ▼
AgentCore: 创建 microVM → 从快照恢复 (V2) / 拉取镜像并启动 HTTP 服务 (V1)
    │
    ▼
Agent: /invocations 收到请求
    ├── syncFromS3() 恢复 session + 记忆 (~1-2s)
    ├── query() 执行 Claude Agent SDK
    ├── syncToS3() 回写变更
    └── 返回结果
    │
    ▼
AgentCore: session 状态 → Idle
    │
    ├── 15 分钟内有新消息 → /invocations 再次调用
    │   └── 复用 microVM (无需 S3 恢复, < 100ms)
    │
    └── 15 分钟无消息 → session 终止
        └── microVM 销毁, 内存清零
            下次消息 → 创建新 session → syncFromS3() 恢复
```

**冷启动预热 (platform V2)：**

V2 在部署时启动一次容器并做快照，之后每个 session 都从快照恢复：进程内存完整保留，镜像文件则在首次读取时才加载。Claude Code 的二进制约 350 MB，不预热时启动它要 50 秒以上。`deploy.sh` 因此配置了[构建期预热 hook](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-v2-optimize.html)，AgentCore 在每次 create/update 时调用两次 `POST /warmup`（实现见 `agent-runtime/src/warmup.ts`），两次共用 120 秒：

| 阶段 | 时机 | 做什么 |
|------|------|--------|
| `memory` | 快照之前 | 解析一次 AWS 凭证，让 SDK 按需加载的 provider 模块进入内存（client 用完即弃） |
| `disk` | 快照之后，在一次性 microVM 上 | 按真实请求的方式启动 Claude Code 和 MCP Server（不调用模型），并离线跑一遍 npm 和 uv |

- `memory` 阶段留下的内容由**所有租户的 session 共享**，不能留下凭证、TLS 连接或随机状态，也不能预启动 Claude Code 进程给 session 使用。
- 预热步骤失败只记 warn 日志，不会让部署失败。结果在 runtime 日志组的 `build-logs-` 流中，搜索 `Warmup step`。

**优化与防御：**
- S3 恢复状态绑定到 `scopedClients._restored`，凭证重建时自动重置
- 通过 `sessionKey` 检测 microVM 是否被 AgentCore 路由给了不同的 bot/group
- 如果 session 切换，清空本地文件系统 + 重新获取 scoped 凭证 + 重新从 S3 恢复
- 同一 session 内的后续 `/invocations` 调用跳过 S3 下载（< 100ms）

### 9.10 Agent IAM — 双 Role ABAC 隔离

采用 **STS AssumeRole + Session Tags** 实现 IAM 层面的 per-user/per-bot 数据隔离。Agent 基础 Role 没有 S3 权限，所有数据访问必须通过 Scoped Role 的临时凭证。

```
InvokeAgentRuntime(payload: { userId, botId, ... })
    │
    ▼
Agent Runner (基础 Role: ClawBotAgentRole)
    │  ← 只有 Bedrock + STS + SQS 权限，无 S3 权限
    │
    ├── sts.assumeRole({
    │     RoleArn: ClawBotAgentScopedRole,
    │     Tags: [{ userId: "u-123" }, { botId: "b-456" }]
    │   })
    │
    ▼
Scoped 临时凭证
    └── S3 路径限定: clawbot-data/u-123/b-456/*
    └── DynamoDB 限定: LeadingKeys = "b-456"
    └── Scheduler 限定: clawbot-b-456-*
```

#### 基础 Role (ClawBotAgentRole) — AgentCore Runtime 绑定

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BedrockModelAccess",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": "arn:aws:bedrock:*::foundation-model/anthropic.*"
    },
    {
      "Sid": "AssumeScopedRole",
      "Effect": "Allow",
      "Action": ["sts:AssumeRole", "sts:TagSession"],
      "Resource": "arn:aws:iam::ACCOUNT:role/ClawBotAgentScopedRole"
    },
    {
      "Sid": "SQSSendReply",
      "Effect": "Allow",
      "Action": "sqs:SendMessage",
      "Resource": "arn:aws:sqs:*:*:clawbot-reply-*"
    }
  ]
}
```

**注意：基础 Role 没有 S3、DynamoDB、EventBridge 权限。** 即使 Agent 通过 Bash 执行 `aws s3 ls`，也会因权限不足而失败。

#### Scoped Role (ClawBotAgentScopedRole) — Session Tags 动态限定

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "S3BotDataAccess",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::clawbot-data/${aws:PrincipalTag/userId}/${aws:PrincipalTag/botId}/*"
    },
    {
      "Sid": "S3SharedMemoryReadOnly",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::clawbot-data/${aws:PrincipalTag/userId}/shared/*"
    },
    {
      "Sid": "S3ListScopedPrefix",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::clawbot-data",
      "Condition": {
        "StringLike": {
          "s3:prefix": [
            "${aws:PrincipalTag/userId}/${aws:PrincipalTag/botId}/*",
            "${aws:PrincipalTag/userId}/shared/*"
          ]
        }
      }
    },
    {
      "Sid": "DynamoDBScopedAccess",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
                 "dynamodb:DeleteItem", "dynamodb:Query"],
      "Resource": "arn:aws:dynamodb:*:*:table/clawbot-tasks",
      "Condition": {
        "ForAllValues:StringEquals": {
          "dynamodb:LeadingKeys": ["${aws:PrincipalTag/botId}"]
        }
      }
    },
    {
      "Sid": "SchedulerScopedAccess",
      "Effect": "Allow",
      "Action": ["scheduler:CreateSchedule", "scheduler:UpdateSchedule",
                 "scheduler:DeleteSchedule", "scheduler:GetSchedule"],
      "Resource": "arn:aws:scheduler:*:*:schedule/default/clawbot-${aws:PrincipalTag/botId}-*"
    }
  ]
}
```

#### Scoped Role Trust Policy

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::ACCOUNT:role/ClawBotAgentRole"
      },
      "Action": ["sts:AssumeRole", "sts:TagSession"],
      "Condition": {
        "StringLike": {
          "aws:RequestTag/userId": "*",
          "aws:RequestTag/botId": "*"
        }
      }
    }
  ]
}
```

#### Agent Runner 中获取 Scoped Credentials

```typescript
// scoped-credentials.ts

import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SchedulerClient } from '@aws-sdk/client-scheduler';

const sts = new STSClient({});

export interface ScopedClients {
  s3: S3Client;
  dynamodb: DynamoDBClient;
  scheduler: SchedulerClient;
  _restored: boolean;  // S3 恢复完成标记，绑定到凭证生命周期
}

export async function createScopedClients(userId: string, botId: string): Promise<ScopedClients> {
  const assumed = await sts.send(new AssumeRoleCommand({
    RoleArn: process.env.CLAWBOT_SCOPED_ROLE_ARN!,
    RoleSessionName: `${userId}--${botId}`.slice(0, 64),
    Tags: [
      { Key: 'userId', Value: userId },
      { Key: 'botId', Value: botId },
    ],
    DurationSeconds: 3600,
  }));

  const credentials = {
    accessKeyId: assumed.Credentials!.AccessKeyId!,
    secretAccessKey: assumed.Credentials!.SecretAccessKey!,
    sessionToken: assumed.Credentials!.SessionToken!,
  };

  return {
    s3: new S3Client({ credentials }),
    dynamodb: new DynamoDBClient({ credentials }),
    scheduler: new SchedulerClient({ credentials }),
    _restored: false,
  };
}
```

#### 安全效果

| 攻击场景 | 仅应用层隔离 | ABAC 双 Role |
|---------|------------|-------------|
| Agent 代码 bug 拼错 S3 路径 | 访问到其他用户数据 | IAM 403 拒绝 |
| Prompt 注入构造恶意 S3 请求 | 可能成功 | IAM 403 拒绝 |
| Bash 执行 `aws s3 ls s3://clawbot-data/` | 列出所有用户目录 | 基础 Role 无 S3 权限，失败 |
| Bash 执行 `aws dynamodb scan` | 扫描所有 bot 任务 | 基础 Role 无 DynamoDB 权限，失败 |
| MCP 工具传错 botId | 操作其他 bot 的 schedule | Scheduler 资源名限定 botId |

### 9.11 NanoClaw Agent Runner → Cloud Agent Runner 映射

| NanoClaw (container/agent-runner) | Cloud (clawbot-agent) | 变更原因 |
|---|---|---|
| stdin 读取 ContainerInput JSON | `/invocations` POST body | AgentCore 服务契约 |
| stdout OUTPUT_START/END marker | HTTP JSON response | AgentCore 服务契约 |
| 文件 IPC (`/workspace/ipc/input/`) 接收后续消息 | 同一 session 多次 `/invocations` 调用 | AgentCore 自动保持 session |
| `_close` sentinel 文件退出 | AgentCore 15min 空闲自动回收 | 无需手动关闭 |
| `drainIpcInput()` 轮询 IPC 目录 | _(移除)_ | 无文件 IPC |
| `waitForIpcMessage()` 等待新消息 | _(移除)_ | Dispatcher 直接调用 |
| MCP 写文件 → Host IPC watcher 消费 | MCP 直调 AWS SDK | 无 Host 中转 |
| 挂载 `/workspace/group` (Docker volume) | S3 同步到 `/workspace/group` | 无持久挂载 |
| `process.env` 凭证代理 URL | IAM Role (自动注入临时凭证) | 零凭证管理 |
| MessageStream (保留) | MessageStream (保留) | Agent Teams 支持不变 |
| PreCompact hook → 写本地文件 | PreCompact hook → 写本地 + S3 | 增加 S3 持久化 |
| `query()` 调用和参数 (保留大部分) | `query()` 调用和参数 (保留大部分) | 核心逻辑不变 |

---

## 10. 任务调度

### 10.1 创建定时任务

NanoClaw 用文件 IPC 创建任务。Cloud 版通过两个路径：

```
路径 A: 用户通过 Web UI 创建
  Web UI → POST /api/bots/{bot_id}/tasks → DynamoDB + EventBridge Scheduler

路径 B: Agent 在对话中创建 (MCP 工具)
  Agent → send_message / schedule_task (MCP)
  → Agent Runner 直接调用 AWS SDK
  → DynamoDB + EventBridge Scheduler
```

### 10.2 EventBridge Scheduler 集成

每个定时任务对应一个 EventBridge Schedule：

```typescript
// 创建定时任务
await scheduler.createSchedule({
  Name: `clawbot-${botId}-${taskId}`,
  ScheduleExpression: 'cron(0 9 ? * MON-FRI *)',  // 工作日 9 点
  FlexibleTimeWindow: { Mode: 'OFF' },
  Target: {
    Arn: DISPATCHER_LAMBDA_ARN,
    Input: JSON.stringify({
      type: 'scheduled_task',
      botId, taskId, groupJid, prompt
    }),
    RoleArn: SCHEDULER_ROLE_ARN,
  },
  State: 'ENABLED',
});
```

**任务触发链：**

```
EventBridge Schedule (到期)
    │
    ▼
SQS FIFO (type: "scheduled_task", taskId, botId)
    │
    ▼
Fargate SQS Consumer
    ├── 从 DynamoDB 加载 Task 详情
    ├── 构建 prompt
    ├── InvokeAgentRuntime (context_mode 决定是否新 session)
    ├── 结果写入 DynamoDB (task.last_result)
    └── 结果发送到 Channel (如果配置了通知)
```

EventBridge Schedule 的 Target 设为 SQS（而非直接调用 Lambda），由 Fargate SQS Consumer 统一消费。所有 Agent 调用走同一条路径，简化运维。
