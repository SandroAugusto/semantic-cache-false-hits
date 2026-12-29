import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeJudge, type ClaudeJudgeOptions, CostLimitReached, costUsd, parseReply } from '../src/claude-judge.ts';
import { runInOrder } from '../src/pool.ts';

const reply = (text: string, stop_reason = 'end_turn') => ({
  model: 'claude-haiku-5-5',
  stop_reason,
  content: [{ type: 'thinking' }, { type: 'text', text }],
  usage: { input_tokens: 1000, output_tokens: 200, output_tokens_details: { thinking_tokens: 150 } },
});
const ok = (text = '{"same":true}') => new Response(JSON.stringify(reply(text)));

async function setup(responses: (() => Response)[], options: Partial<ClaudeJudgeOptions> = {}) {
  const cachePath = options.cachePath ?? join(await mkdtemp(join(tmpdir(), 'judge-')), 'cache.json');
  const requests: { url: string; init: RequestInit }[] = [];
  const waits: number[] = [];
  const judge = new ClaudeJudge({
    model: 'claude-haiku-5-5',
    promptName: 'health',
    systemPrompt: 'Compare.',
    effort: 'low',
    thinking: 'adaptive',
    apiKey: 'test-key',
    sleep: async (ms) => void waits.push(ms),
    ...options,
    cachePath,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init: init! });
      return responses[Math.min(requests.length, responses.length) - 1]();
    },
  });
  return { judge, requests, waits, cachePath };
}

test('only a complete, well-formed reply can be a hit', () => {
  assert.deepEqual(parseReply(reply('{"same":true}')), { same: true, valid: true, raw: '{"same":true}' });
  assert.equal(parseReply(reply('{"same":false}')).valid, true);
  for (const bad of [reply('{"same":true}', 'refusal'), reply('{"same":true}', 'max_tokens'), reply('{"same":"true"}'), reply('null'), reply('yes'), {}]) {
    const { same, valid } = parseReply(bad);
    assert.deepEqual({ same, valid }, { same: false, valid: false });
  }
});

test('cost uses list prices, with thinking already inside the output tokens', () => {
  // Haiku: 1,000 x 0.10 / 1M + 200 x 0.50 / 1M = 0.0001 + 0.0001.
  const usage = { inputTokens: 1000, outputTokens: 200, thinkingTokens: 150 };
  assert.ok(Math.abs(costUsd('claude-haiku-5-5', usage) - 0.0002) < 1e-12);
  // Opus: 1,000 x 4 / 1M + 200 x 20 / 1M = 0.004 + 0.004.
  assert.ok(Math.abs(costUsd('claude-opus-5-6', usage) - 0.008) < 1e-12);
  assert.throws(() => costUsd('claude-unknown', usage), /No price/);
});

test('bad settings fail before any call', async () => {
  await assert.rejects(setup([ok], { apiKey: '' }), /ANTHROPIC_API_KEY/);
  await assert.rejects(setup([ok], { model: 'claude-unknown' }), /Unknown Claude model/);
  await assert.rejects(setup([ok], { model: 'claude-opus-5-6', thinking: 'disabled' }), /disabled thinking/);
});

test('sends the schema and no temperature, and keeps the key out of the cache file', async () => {
  const { judge, requests, cachePath } = await setup([ok]);
  const verdict = await judge.judge('Can I run?', 'May I run?');
  await judge.flush();
  assert.equal(verdict.same, true);
  const body = JSON.parse(String(requests[0].init.body));
  assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.output_config.effort, 'low');
  assert.equal('temperature' in body, false);
  const file = await readFile(cachePath, 'utf8');
  assert.equal(file.includes('test-key'), false);
  assert.equal(file.includes('Can I run?'), false);
});

test('a cached verdict costs nothing; order, effort and thinking are part of the key', async () => {
  const first = await setup([ok]);
  await first.judge.judge('a', 'b');
  await first.judge.judge('a', 'b');
  assert.equal(first.requests.length, 1);
  await first.judge.judge('b', 'a');
  assert.equal(first.requests.length, 2);
  assert.ok(Math.abs(first.judge.spentUsd - 0.0004) < 1e-12);
  await first.judge.flush();

  const { cachePath } = first;
  const same = await setup([ok], { cachePath });
  await same.judge.judge('a', 'b');
  assert.equal(same.requests.length, 0);
  assert.equal(same.judge.spentUsd, 0);
  for (const change of [{ effort: 'high' }, { thinking: 'disabled' }, { systemPrompt: 'Other.' }] as const) {
    const other = await setup([ok], { cachePath, ...change });
    await other.judge.judge('a', 'b');
    assert.equal(other.requests.length, 1);
    await other.judge.flush();
  }
});

test('concurrent verdicts all reach the disk', async () => {
  const { judge, cachePath } = await setup([ok]);
  await Promise.all(Array.from({ length: 40 }, (_, i) => judge.judge(`q${i}`, 'x')));
  await judge.flush();
  assert.equal(Object.keys(JSON.parse(await readFile(cachePath, 'utf8'))).length, 40);
});

test('a corrupt cache is an error, not an empty cache', async () => {
  const cachePath = join(await mkdtemp(join(tmpdir(), 'judge-')), 'cache.json');
  await writeFile(cachePath, '{"broken');
  const { judge, requests } = await setup([ok], { cachePath });
  await assert.rejects(judge.judge('a', 'b'), /Cannot read the judge cache/);
  assert.equal(requests.length, 0);
});

test('retries overload and rate limits, honoring retry-after', async () => {
  const { judge, requests, waits } = await setup([
    () => new Response('slow down', { status: 429, headers: { 'retry-after': '3' } }),
    () => new Response('overloaded', { status: 529 }),
    ok,
  ]);
  assert.equal((await judge.judge('a', 'b')).same, true);
  assert.equal(requests.length, 3);
  assert.deepEqual(waits, [3000, 1000]);
});

test('does not retry a bad key, a spend limit or a bad request', async () => {
  for (const [status, body] of [[401, 'bad key'], [400, 'spend limit'], [429, '{"details":{"error_code":"enforced_spend_limit_reached"}}']] as const) {
    const { judge, requests } = await setup([() => new Response(body, { status })]);
    await assert.rejects(judge.judge('a', 'b'), new RegExp(String(status)));
    assert.equal(requests.length, 1);
  }
});

test('gives up after six attempts', async () => {
  const { judge, requests } = await setup([() => new Response('down', { status: 500 })]);
  await assert.rejects(judge.judge('a', 'b'), /after 6 attempts/);
  assert.equal(requests.length, 6);
});

test('runInOrder finishes a prefix when told to stop, within the concurrency limit', async () => {
  const finished: number[] = [];
  let running = 0;
  let peak = 0;
  const count = await runInOrder(20, 3, () => finished.length >= 5, async (i) => {
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setTimeout(resolve, i % 3));
    running--;
    finished.push(i);
  });
  assert.ok(peak <= 3);
  assert.ok(count >= 5 && count <= 7);
  assert.deepEqual([...finished].sort((a, b) => a - b), Array.from({ length: count }, (_, i) => i));
});

test('runInOrder starts nothing after a failure and throws it once running work settles', async () => {
  const started: number[] = [];
  let settled = false;
  await assert.rejects(
    runInOrder(10, 2, () => false, async (i) => {
      started.push(i);
      if (i === 0) throw new Error('boom');
      await new Promise((resolve) => setTimeout(resolve, 5));
      settled = true;
    }),
    /boom/,
  );
  assert.deepEqual(started, [0, 1]);
  assert.equal(settled, true);
});

test('no request starts once the cost limit is spent, but cached verdicts are still served', async () => {
  // Each Haiku reply costs US$ 0.0002. The limit is checked before a request: 0 and 0.0002 are
  // under 0.0003, so two requests start; the third finds 0.0004 spent and does not.
  const { judge, requests } = await setup([ok], { maxCostUsd: 0.0003 });
  await judge.judge('a', 'b');
  await judge.judge('b', 'a');
  await assert.rejects(judge.judge('c', 'd'), CostLimitReached);
  assert.equal(requests.length, 2);
  assert.ok(Math.abs(judge.spentUsd - 0.0004) < 1e-12);
  assert.equal((await judge.judge('a', 'b')).same, true);
  assert.equal(requests.length, 2);
});

test('runInOrder counts only the unbroken run of finished work', async () => {
  // Index 2 gives up, so 0 and 1 count; 3 finished too, but past the gap.
  const ran: number[] = [];
  const count = await runInOrder(4, 1, () => false, async (i) => {
    ran.push(i);
    return i !== 2;
  });
  assert.deepEqual(ran, [0, 1, 2, 3]);
  assert.equal(count, 2);
});
