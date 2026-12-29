import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Judge, TokenUsage, Verdict } from './judge.ts';

const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2026-10-21';
/** Thinking counts towards this limit. A reply cut off by it is an invalid verdict. */
const MAX_TOKENS = 4096;
const MAX_ATTEMPTS = 6;
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * List prices in USD per million tokens, read on PRICES_READ_ON from
 * https://platform.claude.com/docs/en/about-claude/pricing (standard API, short prompts).
 * A model that is not listed is rejected, so no run goes without a cost limit.
 */
export const PRICES_READ_ON = '2026-12-22';
export const PRICES: Record<string, { input: number; output: number }> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-opus-5-6': { input: 4, output: 20 },
};
/** The only listed model that accepts `thinking: disabled`; the others answer 400. */
const CAN_DISABLE_THINKING = new Set(['claude-haiku-5-5']);

export const EFFORTS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORTS)[number];
export type Thinking = 'adaptive' | 'disabled';

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: { same: { type: 'boolean' } },
  required: ['same'],
  additionalProperties: false,
};

export function isClaudeModel(model: string): boolean {
  return model.startsWith('claude-');
}

export function costUsd(model: string, usage: TokenUsage): number {
  const price = PRICES[model];
  if (!price) throw new Error(`No price listed for "${model}". Known models: ${Object.keys(PRICES).join(', ')}`);
  // Thinking tokens are already part of the output tokens.
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
}

interface MessageResponse {
  model?: string;
  stop_reason?: string;
  content?: { type: string; text?: string }[];
  usage?: { input_tokens?: number; output_tokens?: number; output_tokens_details?: { thinking_tokens?: number } };
}

/** Reads a verdict from an API reply. Anything but a complete, well-formed answer is "no hit". */
export function parseReply(reply: MessageResponse): { same: boolean; valid: boolean; raw: string } {
  const raw = (reply.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  // A refusal or a truncated reply may still hold text that parses.
  if (reply.stop_reason !== 'end_turn') return { same: false, valid: false, raw: `[${reply.stop_reason}] ${raw}` };
  try {
    const parsed = JSON.parse(raw) as { same?: unknown } | null;
    if (typeof parsed?.same === 'boolean') return { same: parsed.same, valid: true, raw };
  } catch {
    // Falls through to the invalid verdict.
  }
  return { same: false, valid: false, raw };
}

export interface ClaudeJudgeOptions {
  model: string;
  promptName: string;
  systemPrompt: string;
  effort: Effort;
  thinking: Thinking;
  apiKey: string;
  cachePath: string;
  /** No new request starts once the calls made by this process have cost this much. */
  maxCostUsd?: number;
  /** Replaced in tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The same question as OllamaJudge, asked to a Claude model through the Messages API.
 *
 * Two differences matter when comparing runs. These models take no `temperature`, so verdicts are
 * not pinned the way a local model at temperature 0 is. And the API reports no model time, so
 * latency is the wall-clock time of the successful request, network included.
 */
export class ClaudeJudge implements Judge {
  readonly name: string;
  /** Cost of the calls made by this process; verdicts read from the cache add nothing. */
  spentUsd = 0;
  private readonly options: ClaudeJudgeOptions;
  private cache: Promise<Record<string, Verdict>> | undefined;
  private saving: Promise<void> | undefined;
  private unsaved = false;

  constructor(options: ClaudeJudgeOptions) {
    if (!PRICES[options.model]) {
      throw new Error(`Unknown Claude model "${options.model}". Known models: ${Object.keys(PRICES).join(', ')}`);
    }
    if (options.thinking === 'disabled' && !CAN_DISABLE_THINKING.has(options.model)) {
      throw new Error(`${options.model} does not accept disabled thinking; use a lower effort instead`);
    }
    if (!options.apiKey) throw new Error('Set the ANTHROPIC_API_KEY environment variable to use a Claude judge');
    this.options = options;
    this.name = `${options.model} (${options.promptName}, effort ${options.effort}, thinking ${options.thinking})`;
  }

  async judge(a: string, b: string): Promise<Verdict> {
    const cache = await (this.cache ??= this.loadCache());
    const body = this.requestBody(a, b);
    // The body holds every input that can change the answer: model, effort, thinking, prompt,
    // schema and both questions in order.
    const key = createHash('sha256').update(`${API_VERSION}\u0000${JSON.stringify(body)}`).digest('hex');
    if (cache[key]) return cache[key];

    // Checked per request, after the cache: a cached verdict is free and never blocked.
    if (this.options.maxCostUsd !== undefined && this.spentUsd >= this.options.maxCostUsd) throw new CostLimitReached();
    const { reply, latencyMs } = await this.request(body);
    const usage: TokenUsage = {
      inputTokens: reply.usage?.input_tokens ?? 0,
      outputTokens: reply.usage?.output_tokens ?? 0,
      thinkingTokens: reply.usage?.output_tokens_details?.thinking_tokens ?? 0,
    };
    this.spentUsd += costUsd(this.options.model, usage);
    const verdict: Verdict = {
      ...parseReply(reply),
      latencyMs,
      usage,
      servedModel: reply.model ?? 'unknown',
      judgedOn: new Date().toISOString().slice(0, 10),
    };
    cache[key] = verdict;
    this.unsaved = true;
    void this.save().catch(() => {}); // flush() reports a write that keeps failing.
    return verdict;
  }

  /** Waits until every verdict is on disk. */
  async flush(): Promise<void> {
    await this.saving?.catch(() => {});
    await this.save();
  }

  private requestBody(a: string, b: string) {
    return {
      model: this.options.model,
      max_tokens: MAX_TOKENS,
      system: this.options.systemPrompt,
      thinking: { type: this.options.thinking },
      output_config: { effort: this.options.effort, format: { type: 'json_schema', schema: RESPONSE_SCHEMA } },
      messages: [{ role: 'user', content: `Question A: ${a}\nQuestion B: ${b}` }],
    };
  }

  private async request(body: unknown): Promise<{ reply: MessageResponse; latencyMs: number }> {
    const doFetch = this.options.fetch ?? fetch;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 1; ; attempt++) {
      let failure: string;
      let waitMs = Math.min(500 * 2 ** (attempt - 1), 16_000);
      const started = performance.now();
      try {
        const response = await doFetch(API_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': API_VERSION,
            authorization: `Bearer ${this.options.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await response.text();
        if (response.ok) return { reply: JSON.parse(text) as MessageResponse, latencyMs: performance.now() - started };
        failure = `Claude API returned ${response.status}: ${text.slice(0, 500)}`;
        if (!isRetryable(response, text)) throw new FatalApiError(failure);
        const retryAfter = Number(response.headers.get('retry-after') ?? NaN);
        if (Number.isFinite(retryAfter)) waitMs = Math.min(Math.max(retryAfter * 1000, 0), 60_000);
      } catch (error) {
        if (error instanceof FatalApiError) throw error;
        failure = `Claude API request failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (attempt >= MAX_ATTEMPTS) throw new Error(`${failure} (after ${attempt} attempts)`);
      await sleep(waitMs);
    }
  }

  private async loadCache(): Promise<Record<string, Verdict>> {
    try {
      return JSON.parse(await readFile(this.options.cachePath, 'utf8')) as Record<string, Verdict>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      // Starting empty would overwrite the file and pay for every verdict again.
      throw new Error(`Cannot read the judge cache ${this.options.cachePath}`, { cause: error });
    }
  }

  /** One write at a time: calls run concurrently, and each write covers all verdicts so far. */
  private save(): Promise<void> {
    return (this.saving ??= (async () => {
      try {
        const cache = await this.cache;
        await mkdir(dirname(this.options.cachePath), { recursive: true });
        while (this.unsaved) {
          this.unsaved = false;
          const temporary = `${this.options.cachePath}.tmp`;
          try {
            await writeFile(temporary, JSON.stringify(cache));
            await rename(temporary, this.options.cachePath);
          } catch (error) {
            this.unsaved = true;
            throw error;
          }
        }
      } finally {
        this.saving = undefined;
      }
    })());
  }
}

/** Thrown instead of starting a request once `maxCostUsd` is spent. */
export class CostLimitReached extends Error {}

class FatalApiError extends Error {}

function isRetryable(response: Response, body: string): boolean {
  // The monthly spend cap also answers 429, and keeps failing until access resumes.
  if (body.includes('enforced_spend_limit_reached')) return false;
  const hint = response.headers.get('x-should-retry');
  if (hint === 'true') return true;
  if (hint === 'false') return false;
  return [408, 409, 429].includes(response.status) || response.status >= 500;
}
