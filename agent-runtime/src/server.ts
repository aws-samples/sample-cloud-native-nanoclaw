/**
 * ClawBot Cloud — Agent Runtime HTTP Server
 *
 * Runs inside AgentCore microVMs.  Exposes these endpoints:
 *   GET  /ping         — health check (must respond < 100ms)
 *   POST /invocations  — agent execution (long-running, streams result)
 *   POST /warmup       — AgentCore build hook (deployment time only)
 *
 * Cloud equivalent of NanoClaw's container entrypoint that reads stdin JSON.
 */

import Fastify from 'fastify';
import pino from 'pino';
import { handleInvocation } from './agent.js';
import { sendFinalReply, sendErrorReply } from './mcp-tools.js';
import { registerTask } from './task-registration.js';
import { startIdleMonitor, resetIdleTimer, pauseIdleTimer } from './idle-monitor.js';
import { context, propagation, type Context } from '@opentelemetry/api';
import { withInvocationSpan } from './tracing.js';
import { runWarmup, WARMUP_TYPE_HEADER } from './warmup.js';
import type { InvocationPayload } from '@clawbot/shared';
import { formatOutbound } from '@clawbot/shared/text-utils';

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
});
const port = Number(process.env.PORT) || 8080;

const app = Fastify({ loggerInstance: logger });

// Busy state tracking — reflects whether the agent is currently processing.
// `lastStatusChange` (epoch seconds) records WHEN the busy↔idle transition
// happened; it is what /ping reports as `time_of_last_update` while idle so
// AgentCore's idle timer can elapse and reclaim the container (see /ping below).
// Unset until the first busy↔idle transition: on AgentCore Runtime V2 the
// process is restored from a snapshot, so a module-load timestamp would be the
// snapshot time (possibly days old) and make a fresh instance look long-idle.
let busy = false;
let lastStatusChange: number | undefined;
export function setBusy() { busy = true; lastStatusChange = Math.floor(Date.now() / 1000); }
export function setIdle() { busy = false; lastStatusChange = Math.floor(Date.now() / 1000); }

// Idle monitor is deferred until the first /invocations — that is the moment
// this container stops being a "warm pool" member and becomes a dedicated,
// session-bound task. Tracked with a flag so we only start the monitor once.
let idleMonitorStarted = false;
function ensureIdleMonitorStarted() {
  if (idleMonitorStarted) return;
  if (process.env.AGENT_MODE !== 'ecs') return;
  const idleMinutes = Number(process.env.IDLE_TIMEOUT_MINUTES) || 60;
  startIdleMonitor(logger, idleMinutes, async () => {
    logger.info('Idle timeout — performing graceful shutdown');
  });
  idleMonitorStarted = true;
  logger.info({ idleMinutes }, 'Idle monitor activated (task transitioned warm -> dedicated)');
}

// AgentCore health check — must never block, respond in < 100ms.
// `time_of_last_update` (epoch seconds) is the contract AgentCore uses to decide
// when to reclaim a container: it kills the runtime once `now - time_of_last_update`
// exceeds the idle timeout. The two states need different values:
//   • BUSY  → report `now`: a long-running (>15 min) invocation keeps refreshing
//     the timestamp so AgentCore sees ongoing progress and does NOT idle-kill it
//     mid-run (the reason this field exists at all).
//   • IDLE  → report the FIXED time we became idle (`lastStatusChange`), NOT `now`.
//     Reporting `now` while idle makes the timestamp perpetually fresh, so the idle
//     timer never elapses — the container is never reclaimed and keeps emitting a
//     /ping span every second forever. Returning the real idle-start time lets the
//     timer run out and the warm container get recycled.
//
// `logLevel: 'silent'` suppresses Fastify's automatic "incoming request" /
// "request completed" logs for this route only. AgentCore probes /ping ~1×/sec,
// so without this the runtime's CloudWatch log group is drowned in ping logs.
// Other routes (e.g. /invocations) keep their normal request logging.
//   • Before the first invocation `lastStatusChange` is unset → report `now`; the
//     invocation that created this session is about to arrive.
app.get('/ping', { logLevel: 'silent' }, async () => {
  const now = Math.floor(Date.now() / 1000);
  return {
    status: busy ? 'HealthyBusy' : 'Healthy',
    time_of_last_update: busy ? now : (lastStatusChange ?? now),
  };
});

// AgentCore build warmup hook — called while the runtime is created/updated, never
// for a session. Responds only once the work is done (see warmup.ts).
app.post('/warmup', async (request) => {
  const type = request.headers[WARMUP_TYPE_HEADER];
  await runWarmup(Array.isArray(type) ? type[0] : type, logger);
  return { status: 'ok' };
});

// Agent execution endpoint — async fire-and-forget
app.post<{ Body: InvocationPayload }>('/invocations', async (request, reply) => {
  const payload = request.body;
  ensureIdleMonitorStarted();
  // Reject concurrent requests — single-concurrency per task in both modes.
  // SQS FIFO + deferred deletion prevents this in normal operation, but
  // 503 rejection is a safety net against edge cases (CP restart, receipt expiry).
  if (busy) {
    logger.info({ botId: payload.botId, groupJid: payload.groupJid }, 'Agent busy, rejecting request');
    return reply.status(503).send({ error: 'Agent is busy' });
  }

  logger.info({ botId: payload.botId, groupJid: payload.groupJid }, 'Invocation received');
  setBusy();

  // Extract the trace context AgentCore injects into the request (X-Amzn-Trace-Id /
  // traceparent) NOW, while the headers are in scope. The agent runs fire-and-forget
  // after we respond, so without capturing this here the invocation span would start
  // a detached root trace instead of a child of AgentCore.Runtime.Invoke.
  const parentCtx = propagation.extract(context.active(), request.headers);

  // Pause idle timer while busy — prevents long-running invocations (>15 min)
  // from being killed mid-execution. Timer restarts in runInBackground's finally block.
  if (process.env.AGENT_MODE === 'ecs') pauseIdleTimer();

  // Fire-and-forget: run in background, respond immediately
  runInBackground(payload, parentCtx).catch((err) => {
    logger.error(err, 'Background invocation crashed unexpectedly');
  });

  return reply.send({ status: 'accepted' });
});

async function runInBackground(payload: InvocationPayload, parentCtx: Context): Promise<void> {
  try {
    const result = await context.with(parentCtx, () =>
      withInvocationSpan(payload, () => handleInvocation(payload, logger)),
    );

    if (result.status === 'success' && result.result) {
      const text = result.result.trim();
      if (text !== 'NO_REPLY') {
        await sendFinalReply(payload, {
          ...result,
          result: formatOutbound(result.result),
        });
      } else {
        // NO_REPLY: still send completion signal so SQS FIFO unblocks same-group queue
        await sendFinalReply(payload, { ...result, result: null });
      }
    } else if (result.status === 'error') {
      await sendErrorReply(payload, new Error(result.error || 'Unknown agent error')).catch((e) => {
        logger.error(e, 'Failed to send error notification');
      });
    } else {
      // Success with null/empty result: send completion signal to unblock queue
      await sendFinalReply(payload, { ...result, result: null });
    }
  } catch (error) {
    logger.error(error, 'Background invocation failed');
    await sendErrorReply(payload, error).catch((e) => {
      logger.error(e, 'Failed to send error notification');
    });
  } finally {
    setIdle();
    // Reset idle timer AFTER invocation completes, not when request arrives.
    // The timer at request time (line 53) prevents timeout during execution;
    // this reset starts the real idle countdown from completion.
    if (process.env.AGENT_MODE === 'ecs') resetIdleTimer();
  }
}

await app.listen({ port, host: '0.0.0.0' });
logger.info(`Agent runtime listening on port ${port}`);

// ECS dedicated task mode — register as warm. Idle monitor is deferred
// to the first /invocations (see above) so warm tasks do NOT exit and
// force the control-plane warm-pool replenisher into a ~$$$/day cold-start loop.
if (process.env.AGENT_MODE === 'ecs') {
  try {
    const meta = await registerTask(logger);
    logger.info({ taskArn: meta.taskArn }, 'ECS task registered');
  } catch (err) {
    logger.error(err, 'Failed to register ECS task');
  }
}
