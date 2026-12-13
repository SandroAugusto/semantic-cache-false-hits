import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { OllamaEmbedder } from '../src/embed.ts';

// A fake Ollama: the vector of a text encodes the text itself, so a vector paired with the wrong
// text is visible. Records the size of every embed request.
const realFetch = globalThis.fetch;
let requests: number[] = [];
const vectorOf = (text: string) => [text.length, text.charCodeAt(text.length - 1), Number(text.match(/\d+/)?.[0] ?? -1)];

function fakeOllama(failOnRequest?: number) {
  requests = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/tags') return Response.json({ models: [{ name: 'fake-embed:latest', digest: 'sha256:abc' }] });
    if (path === '/api/embed') {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      requests.push(input.length);
      if (requests.length === failOnRequest) throw new Error('connection reset');
      return Response.json({ embeddings: input.map(vectorOf) });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const make = (cachePath: string, batchSize?: number) =>
  new OllamaEmbedder({ model: 'fake-embed', prefix: 'p: ', host: 'http://ollama.test', cachePath, batchSize });

async function embedder(batchSize?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'embed-test-'));
  const cachePath = join(dir, 'cache.json');
  return { e: make(cachePath, batchSize), cachePath, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('embed: 250 texts go out in batches of 100, 100 and 50', async () => {
  fakeOllama();
  const { e, cleanup } = await embedder();
  const texts = Array.from({ length: 250 }, (_, i) => `question ${i}`);
  await e.embed(texts);
  assert.deepEqual(requests, [100, 100, 50]);
  await cleanup();
});

test('embed: every vector comes back with its own text, across batches and duplicates', async () => {
  fakeOllama();
  const { e, cleanup } = await embedder(3);
  // Duplicates and an order that differs from the batch order.
  const texts = ['q 7', 'q 1', 'q 7', 'q 22', 'q 3', 'q 1', 'q 105', 'q 9'];
  const vectors = await e.embed(texts);
  // Worked out by hand: the prefix "p: " is part of the embedded text.
  assert.deepEqual(vectors, texts.map((t) => vectorOf(`p: ${t}`)));
  assert.deepEqual(requests, [3, 3]); // 6 distinct texts
  await cleanup();
});

test('embed: batches already done are saved to disk when a later batch fails', async () => {
  fakeOllama(2);
  const { e, cachePath, cleanup } = await embedder(2);
  const texts = ['q 1', 'q 2', 'q 3', 'q 4'];
  await assert.rejects(() => e.embed(texts), /Could not reach Ollama/);
  fakeOllama();
  // A new run: nothing in memory, only what the failed run saved.
  await make(cachePath, 2).embed(texts);
  assert.deepEqual(requests, [2]); // only the batch that failed is requested again
  await cleanup();
});

test('embed: rejects an invalid batch size', async () => {
  fakeOllama();
  const { e, cleanup } = await embedder(0);
  await assert.rejects(() => e.embed(['q 1']), /batchSize/);
  await cleanup();
});
