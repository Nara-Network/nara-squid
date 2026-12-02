import assert from 'node:assert/strict';
import http from 'http';
import type { Socket } from 'net';
import { DataSourceBuilder } from '@subsquid/evm-stream';
import { PortalClient } from '@subsquid/portal-client';
import { RpcClient } from '@subsquid/rpc-client';
import { FailoverPortalClient } from '../common/failoverPortalClient';
import { RpcPortalClient, matchesLogFilter } from '../common/rpcPortalClient';
import { FakeChain, TOPIC_A, VAULT, asFork, isRecord, serve } from './support/fakeChain';

/** What the fake Portal does with each request. */
interface PortalBehaviour {
  mode: 'up' | 'hang' | '522';
  /** Highest block the Portal knows, like a Portal whose ingestion stopped. */
  frozenAt?: number;
}

/** An HTTP server answering /head, /finalized-head and /stream like the SQD Portal. */
async function servePortal(chain: FakeChain, behaviour: PortalBehaviour) {
  const sockets = new Set<Socket>();
  const portalHead = () => Math.min(chain.blocks.length - 1, behaviour.frozenAt ?? Infinity);
  const ref = (n: number) => ({ number: n, hash: chain.blocks[n].hash });

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (behaviour.mode === 'hang') return;
      if (behaviour.mode === '522') {
        res.writeHead(522, { 'content-type': 'text/plain' });
        res.end('error code: 522');
        return;
      }
      const head = portalHead();
      const finalized = Math.min(chain.finalized, head);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && req.url?.endsWith('/finalized-head'))
        return json(200, ref(finalized));
      if (req.method === 'GET' && req.url?.endsWith('/head')) return json(200, ref(head));
      if (req.method !== 'POST' || !req.url?.endsWith('/stream')) return json(404, {});

      const query: unknown = JSON.parse(raw);
      assert.ok(isRecord(query) && typeof query.fromBlock === 'number', 'a stream query');
      const from = query.fromBlock;
      const to = Math.min(head, typeof query.toBlock === 'number' ? query.toBlock : Infinity);
      const parent = query.parentBlockHash;
      if (typeof parent === 'string' && from > 0 && chain.blocks[from - 1]?.hash !== parent) {
        const previousBlocks = chain.blocks
          .slice(Math.max(0, from - 5), from)
          .map((b) => ref(b.number));
        return json(409, { previousBlocks });
      }
      const headers = {
        'x-sqd-head-number': String(head),
        'x-sqd-finalized-head-number': String(finalized),
        'x-sqd-finalized-head-hash': chain.blocks[finalized].hash,
      };
      if (from > to) {
        res.writeHead(204, headers);
        res.end();
        return;
      }
      const filters = Array.isArray(query.logs) ? query.logs.filter(isRecord) : [];
      const lines: string[] = [];
      for (let n = from; n <= to; n++) {
        const logs = chain.logs
          .filter((l) => l.blockNumber === n)
          .filter((l) => filters.some((f) => matchesLogFilter(f, l)));
        if (logs.length === 0 && n !== to) continue;
        const block = chain.blocks[n];
        lines.push(
          JSON.stringify({
            header: {
              number: n,
              hash: block.hash,
              parentHash: block.parentHash,
              timestamp: block.timestamp,
            },
            logs: logs.map((l) => ({
              logIndex: l.logIndex,
              transactionIndex: l.transactionIndex,
              address: l.address,
              topics: l.topics,
              data: l.data,
              transactionHash: chain.txHash(n, l.transactionIndex),
            })),
            transactions: [],
            traces: [],
            stateDiffs: [],
          })
        );
      }
      res.writeHead(200, { ...headers, 'content-type': 'application/jsonl' });
      res.end(lines.join('\n') + '\n');
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address != null && typeof address === 'object', 'server listens on a TCP port');
  return {
    url: `http://127.0.0.1:${address.port}/datasets/test`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A chain that grows by one block, with one matching log, every `ms`. */
class GrowingChain extends FakeChain {
  private timer: NodeJS.Timeout | undefined;

  constructor(length: number) {
    super(0);
    for (let n = 0; n < length; n++) this.add('c');
  }

  add(tag: string) {
    const n = this.blocks.length;
    this.push(tag, n);
    this.logs.push({
      address: VAULT,
      topics: [TOPIC_A],
      data: '0x',
      blockNumber: n,
      logIndex: 0,
      transactionIndex: 0,
    });
    this.finalized = Math.max(0, n - 3);
  }

  start(ms: number) {
    this.timer = setInterval(() => this.add('c'), ms);
  }

  stop() {
    clearInterval(this.timer);
  }
}

const TIMING = {
  headStallMs: 150,
  syncStallMs: 300,
  retryMs: 250,
  maxRetryMs: 1_000,
  probeTimeoutMs: 100,
};

const fields = {
  block: { timestamp: true },
  log: { address: true, topics: true, data: true, transactionHash: true },
} as const;

async function setup(
  length: number,
  behaviour: PortalBehaviour,
  timing: Partial<typeof TIMING> = {}
) {
  const chain = new GrowingChain(length);
  const rpcServer = await serve(chain);
  const portalServer = await servePortal(chain, behaviour);
  const client = new FailoverPortalClient({
    name: 'TEST',
    portal: new PortalClient({
      url: portalServer.url,
      http: { retryAttempts: 0 },
      maxIdleTime: 10,
      maxWaitTime: 50,
      headPollInterval: 20,
    }),
    rpc: new RpcPortalClient({
      rpc: new RpcClient({ url: rpcServer.url, retryAttempts: 0 }),
      pollInterval: 10,
      forkLookback: 4,
      consistencyAttempts: 1,
    }),
    ...TIMING,
    ...timing,
  });
  const source = new DataSourceBuilder()
    .setPortal(client)
    .setFields(fields)
    .setBlockRange({ from: 0 })
    .addLog({ where: { address: [VAULT], topic0: [TOPIC_A] } })
    .build();
  const close = async () => {
    chain.stop();
    await Promise.all([rpcServer.close(), portalServer.close()]);
  };
  return { chain, client, source, close };
}

type Setup = Awaited<ReturnType<typeof setup>>;

interface Delivered {
  number: number;
  hash: string;
  source: string;
}

/**
 * Reads the stream from `from` until block `until`, calling `onBlock` after each batch.
 * Records which source the client was on when each block arrived.
 */
async function read(
  s: Setup,
  until: number,
  onBatch: (last: number) => void = () => undefined,
  from = 0,
  parentHash?: string
): Promise<Delivered[]> {
  const out: Delivered[] = [];
  for await (const batch of s.source.getStream({ from, parentHash })) {
    for (const b of batch.blocks)
      out.push({ number: b.header.number, hash: b.header.hash, source: s.client.source });
    const last = out[out.length - 1];
    if (last) onBatch(last.number);
    if (last && last.number >= until) break;
  }
  return out;
}

/** Every block from `from` to `until`, once, in order, with the chain's hash. */
function assertExactChain(chain: FakeChain, delivered: Delivered[], from: number, until: number) {
  const numbers = delivered.map((d) => d.number).filter((n) => n <= until);
  assert.deepEqual(
    numbers,
    Array.from({ length: until - from + 1 }, (_, i) => from + i),
    'each block once, in order'
  );
  for (const d of delivered)
    assert.equal(d.hash, chain.blocks[d.number].hash, `hash of ${d.number}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('FailoverPortalClient', function () {
  this.timeout(15_000);
  let current: Setup | undefined;
  const start = async (
    length: number,
    behaviour: PortalBehaviour,
    timing: Partial<typeof TIMING> = {}
  ) => (current = await setup(length, behaviour, timing));
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  it('reads every block from the Portal while it is healthy', async () => {
    const t = await start(20, { mode: 'up' });
    t.chain.start(20);
    const delivered = await read(t, 40);
    assertExactChain(t.chain, delivered, 0, 40);
    assert.deepEqual([...new Set(delivered.map((d) => d.source))], ['portal']);
  });

  for (const mode of ['hang', '522'] as const) {
    it(`moves to the node when the Portal ${mode === 'hang' ? 'stops answering' : 'answers 522'}, with no gap or repeat`, async () => {
      const behaviour: PortalBehaviour = { mode: 'up' };
      const t = await start(20, behaviour);
      t.chain.start(20);
      const delivered = await read(t, 60, (last) => {
        if (last >= 30) behaviour.mode = mode;
      });
      assertExactChain(t.chain, delivered, 0, 60);
      assert.equal(delivered[0].source, 'portal');
      assert.equal(delivered[delivered.length - 1].source, 'rpc');
      assert.equal(t.client.source, 'rpc');
    });
  }

  it('moves to the node when the Portal answers but its head stops while the chain moves on', async () => {
    const behaviour: PortalBehaviour = { mode: 'up' };
    const t = await start(20, behaviour);
    t.chain.start(20);
    const delivered = await read(t, 60, (last) => {
      if (last >= 30 && behaviour.frozenAt == null) behaviour.frozenAt = last;
    });
    assertExactChain(t.chain, delivered, 0, 60);
    assert.equal(t.client.source, 'rpc');
  });

  it('stays on the Portal while the chain itself makes no new block', async () => {
    const t = await start(20, { mode: 'up' });
    const delivered = await read(t, 19);
    assertExactChain(t.chain, delivered, 0, 19);
    const head = delivered[delivered.length - 1];
    // Wait out several head stall windows with no new block anywhere.
    const reader = (async () => {
      for await (const batch of t.source.getStream({ from: 20, parentHash: head.hash })) {
        if (batch.blocks.length) return batch.blocks[0].header.number;
      }
    })();
    await sleep(TIMING.headStallMs * 4);
    assert.equal(t.client.source, 'portal');
    t.chain.add('c');
    assert.equal(await reader, 20);
    assert.equal(t.client.source, 'portal');
  });

  it('moves back to the Portal once it answers at the squid’s block, with no gap or repeat', async () => {
    const behaviour: PortalBehaviour = { mode: 'up' };
    const t = await start(20, behaviour);
    t.chain.start(20);
    let failedAt: number | undefined;
    const delivered = await read(t, 120, (last) => {
      if (last >= 30 && failedAt == null) {
        behaviour.mode = 'hang';
        failedAt = last;
      }
      if (t.client.source === 'rpc' && last >= 50) behaviour.mode = 'up';
    });
    assertExactChain(t.chain, delivered, 0, 120);
    const sources = delivered.map((d) => d.source);
    const firstRpc = sources.indexOf('rpc');
    assert.ok(firstRpc > 0, 'moved to the node');
    assert.ok(sources.indexOf('portal', firstRpc) > firstRpc, 'moved back to the Portal');
    assert.equal(t.client.source, 'portal');
  });

  it('stays on the node while the Portal answers but is behind the squid', async () => {
    const behaviour: PortalBehaviour = { mode: 'up' };
    const t = await start(20, behaviour);
    t.chain.start(20);
    const delivered = await read(t, 100, (last) => {
      if (last >= 30 && behaviour.frozenAt == null) behaviour.frozenAt = last;
    });
    // The Portal answered every check after the move, but at block 30.
    assertExactChain(t.chain, delivered, 0, 100);
    assert.equal(t.client.source, 'rpc');
    const sources = delivered.map((d) => d.source);
    assert.equal(sources.indexOf('portal', sources.indexOf('rpc')), -1, 'never moved back');
  });

  it('doubles the wait between Portal checks when the Portal fails again soon after the move back, up to the cap', async () => {
    const behaviour: PortalBehaviour = { mode: 'up' };
    const t = await start(20, behaviour);
    t.chain.start(15);
    const delays: number[] = [];
    let previous = t.client.source;
    await read(t, 400, () => {
      const now = t.client.source;
      if (now === 'rpc' && previous === 'portal') delays.push(t.client.portalRetryDelayMs);
      // Up for the check, down again as soon as the stream is back on the Portal.
      behaviour.mode = now === 'portal' ? 'hang' : 'up';
      previous = now;
      if (delays.length >= 4) behaviour.mode = 'up';
    });
    assert.deepEqual(delays.slice(0, 4), [250, 500, 1_000, 1_000]);
  });

  it('keeps reading from the node while a Portal check hangs', async () => {
    // A check that blocked the stream would hold it for the whole 1 s probe timeout.
    const behaviour: PortalBehaviour = { mode: 'hang' };
    const t = await start(20, behaviour, { probeTimeoutMs: 1_000, retryMs: 100 });
    await t.source.getHead().catch(() => undefined);
    t.chain.start(20);
    const arrivals: number[] = [];
    const delivered = await read(t, 120, () => arrivals.push(Date.now()));
    assertExactChain(t.chain, delivered, 0, 120);
    assert.equal(t.client.source, 'rpc');
    const gaps = arrivals.slice(1).map((a, i) => a - arrivals[i]);
    assert.ok(Math.max(...gaps) < 500, `longest pause between batches ${Math.max(...gaps)} ms`);
  });

  it('reports a fork when the chain reorganised under the last block across a switch', async () => {
    const behaviour: PortalBehaviour = { mode: 'up' };
    const t = await start(20, behaviour);
    const delivered = await read(t, 19);
    const last = delivered[delivered.length - 1];
    behaviour.mode = 'hang';
    t.chain.reorg(18, 'd');
    // Two new blocks: the node must be two past the squid before the client moves.
    t.chain.add('d');
    t.chain.add('d');
    await assert.rejects(read(t, 25, undefined, 20, last.hash), (error: unknown) => {
      const fork = asFork(error);
      assert.equal(fork.isSqdForkException, true);
      assert.ok(fork.previousBlocks.some((b) => b.hash === t.chain.blocks[18].hash));
      return true;
    });
    assert.equal(t.client.source, 'rpc');
  });

  it('answers getHead from the node, and starts the stream there, when the Portal is down at start', async () => {
    const t = await start(20, { mode: '522' });
    const head = await t.source.getHead();
    assert.equal(head.number, 19);
    assert.equal(t.client.source, 'rpc');
    t.chain.start(20);
    const delivered = await read(t, 30);
    assertExactChain(t.chain, delivered, 0, 30);
    assert.equal(delivered[0].source, 'rpc');
  });

  it('answers getHead within the probe timeout when the Portal hangs', async () => {
    const t = await start(20, { mode: 'hang' });
    const started = Date.now();
    const head = await t.source.getHead();
    assert.equal(head.number, 19);
    assert.ok(Date.now() - started < TIMING.probeTimeoutMs + 400, 'not stuck on the Portal');
  });

  it('fails when the Portal and the node are both down', async () => {
    const rpcDown = new FailoverPortalClient({
      name: 'TEST',
      portal: new PortalClient({
        url: 'http://127.0.0.1:1/datasets/test',
        http: { retryAttempts: 0 },
      }),
      rpc: new RpcPortalClient({
        rpc: new RpcClient({ url: 'http://127.0.0.1:1', retryAttempts: 0 }),
        consistencyAttempts: 1,
      }),
      ...TIMING,
    });
    const source = new DataSourceBuilder()
      .setPortal(rpcDown)
      .setFields(fields)
      .setBlockRange({ from: 0 })
      .addLog({ where: { address: [VAULT], topic0: [TOPIC_A] } })
      .build();
    await assert.rejects(async () => {
      for await (const _ of source.getStream({ from: 0 })) break;
    });
  });
});
