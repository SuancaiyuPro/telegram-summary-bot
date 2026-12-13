import { utf8 } from './security.ts';
import { changed, claimRuntimeTask, one, run } from './storage.ts';
import { botPolicy } from './policy.ts';

const model = '@cf/zai-org/glm-4.7-flash';
const day = 86400000;
const maxOutput = 850;
const readinessKey = 'workers-ai-pool-v1';

// Reserve a conservative byte-based token estimate at the model's published Neuron rates.
export function estimateWorkersAi(messages) {
  const input = utf8(JSON.stringify(messages)).byteLength + 1024;
  return Math.ceil((input * 5500 + maxOutput * 36400) / 1000000);
}

export function workersAiEnabled(env) {
  return env.WORKERS_AI_POOL === '1' && typeof env.AI?.run === 'function' && Boolean(botPolicy(env).aiPool);
}

export async function reserveWorkersAi(env, reservation: number, chat?: string, now = Date.now()) {
  const { aiDaily: dailyLimit, groupPool } = botPolicy(env);
  if (!workersAiEnabled(env) || reservation > dailyLimit) return false;
  const window = Math.floor(now / day) * day;
  const accepted = await run(env, `INSERT INTO workers_ai_usage(day,estimated_neurons)
    SELECT ?,? WHERE ? IS NULL OR EXISTS(SELECT 1 FROM chats WHERE id=? AND present=1 AND blocked=0 AND pool_disabled=0
    AND COALESCE((SELECT value FROM group_policy WHERE group_id=chats.id AND key='groupPool'),?)=1)
    ON CONFLICT(day) DO UPDATE SET estimated_neurons=workers_ai_usage.estimated_neurons+excluded.estimated_neurons
    WHERE workers_ai_usage.estimated_neurons+excluded.estimated_neurons <= ?`, window, reservation, chat ?? null, chat ?? null, groupPool, dailyLimit);
  return changed(accepted);
}

export async function summarizeWithWorkersAi(env, messages, chat?: string, now = Date.now(), onError?: (error: unknown) => void) {
  if (!await reserveWorkersAi(env, estimateWorkersAi(messages), chat, now)) return null;
  try {
    const result = await env.AI.run(model, { messages, max_completion_tokens: maxOutput, stream: false,
      temperature: 0.2, chat_template_kwargs: { enable_thinking: false } });
    const output = result.choices?.[0]?.message?.content ?? result.response;
    return typeof output === 'string' && output.trim() ? output.trim() : null;
  } catch (error) {
    // Keep the reservation when upstream consumption is unknown.
    onError?.(error);
    return null;
  }
}

export async function workersAiReady(env) {
  return Boolean(await one(env, "SELECT 1 FROM runtime_state WHERE name=? AND value='verified'", readinessKey));
}

export async function verifyWorkersAi(env, now: number) {
  if (!botPolicy(env).enabled || !workersAiEnabled(env) || await workersAiReady(env)) return;
  if (!await claimRuntimeTask(env, `${readinessKey}-lease`, now, 5 * 60000)) return;
  // Use only synthetic text for the deployment probe.
  const result = await summarizeWithWorkersAi(env, [{ role: 'user', content: 'Reply with just OK.' }], undefined, now);
  if (result) await run(env, 'INSERT OR IGNORE INTO runtime_state VALUES(?,?)', readinessKey, 'verified');
}
