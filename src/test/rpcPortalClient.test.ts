import assert from 'node:assert/strict';
import http from 'http';
import { DataSourceBuilder } from '@subsquid/evm-stream';
import { RpcClient } from '@subsquid/rpc-client';
import { getDataSourceKind, getPortalUrl } from '../common/dataSource';
import { Network } from '../model';
import {
  RpcPortalClient,
  isEmptyFilter,
  matchesLogFilter,
  toEthLogsFilter,
  unionEthLogsFilter,
} from '../common/rpcPortalClient';

const VAULT = '0x00000000000000000000000000000000000000aa';
const OTHER = '0x00000000000000000000000000000000000000bb';
const TOPIC_A = '0x' + 'a'.repeat(64);
const TOPIC_B = '0x' + 'b'.repeat(64);
const SENDER = '0x' + '0'.repeat(24) + '1'.repeat(40);

const hex = (n: number) => '0x' + n.toString(16);
const hash = (tag: string, n: number) => '0x' + tag + n.toString(16).padStart(64 - tag.length, '0');

interface ChainLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  logIndex: number;
  transactionIndex: number;
}

interface ChainBlock {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
}

interface LogsQuery {
  fromBlock?: string;
  toBlock?: string;
  blockHash?: string;
  address?: string[];
  topics?: (string[] | null)[];
}

interface RpcCall {
  id: number;
  method: string;
  params: unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value != null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

function parseLogsQuery(value: unknown): LogsQuery {
  assert.ok(isRecord(value), 'eth_getLogs takes a filter object');
  const topics = Array.isArray(value.topics)
    ? value.topics.map((t) => (t == null ? null : stringList(t) ?? null))
    : undefined;
  return {
    fromBlock: optionalString(value.fromBlock),
    toBlock: optionalString(value.toBlock),
    blockHash: optionalString(value.blockHash),
    address: stringList(value.address),
    topics,
  };
}

function parseCall(value: unknown): RpcCall {
  assert.ok(isRecord(value) && typeof value.id === 'number' && typeof value.method === 'string');
  return {
    id: value.id,
    method: value.method,
    params: Array.isArray(value.params) ? value.params : [],
  };
}

interface ForkSeen {
  isSqdForkException: unknown;
  expectedParentHash: unknown;
  previousBlocks: { number: number; hash: string }[];
}

/** Reads the fields batch-processor uses off a thrown fork. */
function asFork(error: unknown): ForkSeen {
  assert.ok(error instanceof Error, 'a fork is an Error');
  const fields: Record<string, unknown> = { ...error };
  const previousBlocks = Array.isArray(fields.previousBlocks)
    ? fields.previousBlocks.filter(
        (b): b is { number: number; hash: string } =>
          isRecord(b) && typeof b.number === 'number' && typeof b.hash === 'string'
      )
    : [];
  return {
    isSqdForkException: fields.isSqdForkException,
    expectedParentHash: fields.expectedParentHash,
    previousBlocks,
  };
}

/** In-memory chain answering eth_getBlockByNumber and eth_getLogs like geth. */
class FakeChain {
  blocks: ChainBlock[] = [];
  logs: ChainLog[] = [];
  finalized = 0;
  maxLogRange = Infinity;
  /** Highest block a ranged eth_getLogs sees, like a load-balanced backend that lags. */
  rangedLogsHead = Infinity;

  constructor(length: number, tag = 'c') {
    for (let n = 0; n < length; n++) this.push(tag, n);
  }

  push(tag: string, n: number) {
    const parentHash = n === 0 ? '0x' + '0'.repeat(64) : this.blocks[n - 1].hash;
    this.blocks[n] = {
      number: n,
      hash: hash(tag, n),
      parentHash,
      timestamp: 1_700_000_000 + n * 12,
    };
  }

  /** Replaces blocks from `n` up with a new branch of the same length. */
  reorg(n: number, tag: string) {
    const length = this.blocks.length;
    for (let i = n; i < length; i++) this.push(tag, i);
  }

  txHash(blockNumber: number, transactionIndex: number) {
    return hash('f' + this.blocks[blockNumber].hash.slice(-6), transactionIndex);
  }

  rpcBlock(block: ChainBlock, full: boolean) {
    const txIndexes = [
      ...new Set(
        this.logs.filter((l) => l.blockNumber === block.number).map((l) => l.transactionIndex)
      ),
    ];
    return {
      number: hex(block.number),
      hash: block.hash,
      parentHash: block.parentHash,
      timestamp: hex(block.timestamp),
      size: '0x220',
      gasLimit: '0x1c9c380',
      transactions: txIndexes.map((i) =>
        full
          ? {
              hash: this.txHash(block.number, i),
              transactionIndex: hex(i),
              from: SENDER.slice(0, 42),
              to: VAULT,
              input: '0xa9059cbb0000',
              value: '0x5',
              nonce: '0x7',
              type: '0x2',
              gas: '0x5208',
            }
          : this.txHash(block.number, i)
      ),
    };
  }

  rpcLog(l: ChainLog) {
    return {
      address: l.address,
      topics: l.topics,
      data: l.data,
      blockNumber: hex(l.blockNumber),
      blockHash: this.blocks[l.blockNumber].hash,
      transactionHash: this.txHash(l.blockNumber, l.transactionIndex),
      transactionIndex: hex(l.transactionIndex),
      logIndex: hex(l.logIndex),
      removed: false,
    };
  }

  answer(
    method: string,
    params: unknown[]
  ): { result?: unknown; error?: { code: number; message: string } } {
    const head = this.blocks.length - 1;
    if (method === 'eth_getBlockByNumber') {
      const [tag, full] = params;
      const n = tag === 'latest' ? head : tag === 'finalized' ? this.finalized : Number(tag);
      const block = this.blocks[n];
      return { result: block ? this.rpcBlock(block, !!full) : null };
    }
    if (method === 'eth_getLogs') {
      const filter = parseLogsQuery(params[0]);
      let from: number;
      let to: number;
      if (filter.blockHash) {
        const block = this.blocks.find((b) => b.hash === filter.blockHash);
        if (!block) return { error: { code: -32000, message: 'unknown block' } };
        from = to = block.number;
      } else {
        from = Number(filter.fromBlock);
        to = Math.min(Number(filter.toBlock), head, this.rangedLogsHead);
        if (to - from + 1 > this.maxLogRange)
          return { error: { code: -32005, message: 'block range too large' } };
      }
      const addresses = filter.address;
      const topics = filter.topics ?? [];
      const result = this.logs
        .filter((l) => l.blockNumber >= from && l.blockNumber <= to)
        // geth: an empty address list matches every address.
        .filter((l) => !addresses || addresses.length === 0 || addresses.includes(l.address))
        .filter((l) => topics.every((t, i) => t == null || t.includes(l.topics[i])))
        .map((l) => this.rpcLog(l));
      return { result };
    }
    return { error: { code: -32601, message: `method ${method} not found` } };
  }
}

async function serve(chain: FakeChain) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body: unknown = JSON.parse(raw);
      const reply = (value: unknown) => {
        const call = parseCall(value);
        return { jsonrpc: '2.0', id: call.id, ...chain.answer(call.method, call.params) };
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address != null && typeof address === 'object', 'server listens on a TCP port');
  const url = `http://127.0.0.1:${address.port}`;
  return { url, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const fields = {
  block: { timestamp: true },
  log: { address: true, topics: true, data: true, transactionHash: true },
  transaction: { from: true, hash: true, input: true, value: true, sighash: true },
} as const;

type Where = { address?: string[]; topic0?: string[]; topic1?: string[]; topic2?: string[] };

function buildSource(
  url: string,
  where: Where[],
  opts: {
    includeAllBlocks?: boolean;
    transaction?: boolean;
    logRange?: number;
    hotBatch?: number;
  } = {}
) {
  const client = new RpcPortalClient({
    rpc: new RpcClient({ url, retryAttempts: 0 }),
    logRange: opts.logRange ?? 1_000,
    hotBatch: opts.hotBatch,
    pollInterval: 5,
    forkLookback: 4,
    consistencyAttempts: 1,
  });
  const builder = new DataSourceBuilder()
    .setPortal(client)
    .setFields(fields)
    .setBlockRange({ from: 0 });
  if (opts.includeAllBlocks) builder.includeAllBlocks({ from: 0 });
  for (const w of where)
    builder.addLog({ where: w, include: opts.transaction ? { transaction: true } : undefined });
  return builder.build();
}

/** Reads the open-ended stream until it has delivered block `until`. */
async function collect(
  source: ReturnType<typeof buildSource>,
  from: number,
  until: number,
  parentHash?: string
) {
  const blocks = [];
  const finalizedHeads: (number | undefined)[] = [];
  for await (const batch of source.getStream({ from, parentHash })) {
    blocks.push(...batch.blocks);
    finalizedHeads.push(batch.finalizedHead?.number);
    const last = batch.blocks[batch.blocks.length - 1];
    if (last && last.header.number >= until) break;
  }
  return { blocks, finalizedHeads };
}

describe('log filter helpers', () => {
  const log = { address: VAULT, topics: [TOPIC_A, SENDER] };

  it('matches a log only when every set key contains its value', () => {
    assert.equal(matchesLogFilter({ address: [VAULT], topic0: [TOPIC_A] }, log), true);
    assert.equal(
      matchesLogFilter({ address: [VAULT.toUpperCase().replace('0X', '0x')] }, log),
      true
    );
    assert.equal(matchesLogFilter({ address: [OTHER] }, log), false);
    assert.equal(matchesLogFilter({ topic1: [SENDER] }, log), true);
    assert.equal(matchesLogFilter({ topic2: [SENDER] }, log), false);
    assert.equal(matchesLogFilter({}, log), true);
  });

  it('builds the exact eth_getLogs filter, trailing wildcards dropped', () => {
    assert.deepEqual(toEthLogsFilter({ address: [VAULT], topic0: [TOPIC_A], topic2: [SENDER] }), {
      address: [VAULT],
      topics: [[TOPIC_A], null, [SENDER]],
    });
    assert.deepEqual(toEthLogsFilter({ topic0: [TOPIC_A] }), { topics: [[TOPIC_A]] });
  });

  it('unions addresses and topic0, and widens when any filter leaves a key open', () => {
    assert.deepEqual(
      unionEthLogsFilter([
        { address: [VAULT], topic0: [TOPIC_A] },
        { address: [OTHER], topic0: [TOPIC_B], topic1: [SENDER] },
      ]),
      {
        address: [VAULT, OTHER],
        topics: [[TOPIC_A, TOPIC_B]],
      }
    );
    assert.deepEqual(unionEthLogsFilter([{ address: [VAULT] }, { topic0: [TOPIC_A] }]), {
      topics: [],
    });
  });

  it('treats an empty list as matching nothing', () => {
    assert.equal(isEmptyFilter({ address: [] }), true);
    assert.equal(isEmptyFilter({ address: [VAULT] }), false);
  });
});

describe('RpcPortalClient', () => {
  let chain: FakeChain;
  let server: Awaited<ReturnType<typeof serve>>;

  beforeEach(async () => {
    chain = new FakeChain(30);
    chain.finalized = 20;
    chain.logs = [
      {
        address: VAULT,
        topics: [TOPIC_A],
        data: '0x01',
        blockNumber: 5,
        logIndex: 3,
        transactionIndex: 1,
      },
      {
        address: VAULT,
        topics: [TOPIC_B],
        data: '0x02',
        blockNumber: 5,
        logIndex: 4,
        transactionIndex: 1,
      },
      {
        address: OTHER,
        topics: [TOPIC_A],
        data: '0x03',
        blockNumber: 9,
        logIndex: 0,
        transactionIndex: 0,
      },
      {
        address: VAULT,
        topics: [TOPIC_A],
        data: '0x04',
        blockNumber: 12,
        logIndex: 7,
        transactionIndex: 2,
      },
      {
        address: VAULT,
        topics: [TOPIC_A],
        data: '0x05',
        blockNumber: 24,
        logIndex: 1,
        transactionIndex: 0,
      },
      {
        address: OTHER,
        topics: [TOPIC_B, SENDER],
        data: '0x06',
        blockNumber: 26,
        logIndex: 2,
        transactionIndex: 0,
      },
    ];
    server = await serve(chain);
  });

  afterEach(() => server.close());

  it('reports the latest and finalized heads', async () => {
    const client = new RpcPortalClient({ rpc: new RpcClient({ url: server.url }) });
    assert.deepEqual(await client.getHead(), { number: 29, hash: chain.blocks[29].hash });
    assert.deepEqual(await client.getFinalizedHead(), { number: 20, hash: chain.blocks[20].hash });
  });

  it('streams exactly the matching logs, finalized by range and the rest by block hash', async () => {
    const source = buildSource(server.url, [
      { address: [VAULT], topic0: [TOPIC_A] },
      { address: [OTHER], topic0: [TOPIC_B], topic1: [SENDER] },
    ]);
    const { blocks } = await collect(source, 0, 29);

    const logs = blocks.flatMap((b) =>
      b.logs.map((l) => `${b.header.number}:${l.logIndex}:${l.data}`)
    );
    assert.deepEqual(logs, ['5:3:0x01', '12:7:0x04', '24:1:0x05', '26:2:0x06']);
    // Blocks with logs, plus the last block of each read so the stream can advance.
    assert.deepEqual(
      blocks.map((b) => b.header.number),
      [5, 12, 20, 24, 26, 29]
    );
    const b5 = blocks[0];
    assert.equal(b5.header.hash, chain.blocks[5].hash);
    assert.equal(b5.header.parentHash, chain.blocks[4].hash);
    assert.equal(b5.header.timestamp, chain.blocks[5].timestamp * 1000);
    assert.equal(b5.logs[0].transactionHash, chain.txHash(5, 1));
    assert.equal(b5.logs[0].transactionIndex, 1);
    assert.deepEqual(b5.transactions, []);
  });

  it('still finds unfinalized logs when ranged reads lag behind the head', async () => {
    chain.rangedLogsHead = 21;
    const source = buildSource(server.url, [
      { address: [VAULT], topic0: [TOPIC_A] },
      { address: [OTHER], topic0: [TOPIC_B], topic1: [SENDER] },
    ]);
    const { blocks } = await collect(source, 0, 29);
    assert.deepEqual(
      blocks.flatMap((b) => b.logs.map((l) => l.data)),
      ['0x01', '0x04', '0x05', '0x06']
    );
  });

  it('keeps every block when includeAllBlocks is set', async () => {
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }], {
      includeAllBlocks: true,
    });
    const { blocks } = await collect(source, 3, 29);
    assert.deepEqual(
      blocks.map((b) => b.header.number),
      Array.from({ length: 27 }, (_, i) => i + 3)
    );
  });

  it('splits eth_getLogs ranges the node refuses', async () => {
    chain.maxLogRange = 3;
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }], {
      logRange: 16,
    });
    const { blocks } = await collect(source, 0, 29);
    assert.deepEqual(
      blocks.flatMap((b) => b.logs.map((l) => l.data)),
      ['0x01', '0x04', '0x05']
    );
  });

  it('treats an empty address list as matching nothing, not everything', async () => {
    const source = buildSource(server.url, [{ address: [], topic0: [TOPIC_A] }]);
    const { blocks } = await collect(source, 0, 29);
    assert.equal(blocks.flatMap((b) => b.logs).length, 0);
  });

  it('includes the parent transaction when the filter asks for it', async () => {
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }], {
      transaction: true,
    });
    const { blocks } = await collect(source, 0, 29);
    const b12 = blocks.find((b) => b.header.number === 12)!;
    assert.equal(b12.transactions.length, 1);
    assert.equal(b12.transactions[0].hash, chain.txHash(12, 2));
    assert.equal(b12.transactions[0].sighash, '0xa9059cbb');
    assert.equal(b12.transactions[0].value, 5n);
    const b24 = blocks.find((b) => b.header.number === 24)!;
    assert.equal(b24.transactions[0].hash, chain.txHash(24, 0));
  });

  it('raises a fork with the node chain when the parent hash does not match', async () => {
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }]);
    await assert.rejects(collect(source, 25, 29, hash('dead', 24)), (error: unknown) => {
      const fork = asFork(error);
      assert.equal(
        fork.isSqdForkException,
        true,
        'the flag batch-processor checks before rolling back'
      );
      assert.equal(fork.expectedParentHash, hash('dead', 24));
      const numbers = fork.previousBlocks.map((b) => b.number);
      assert.deepEqual(
        numbers,
        [20, 21, 22, 23, 24],
        'from below finalized up to the fork point, oldest first'
      );
      assert.equal(fork.previousBlocks.at(-1)?.hash, chain.blocks[24].hash);
      return true;
    });
  });

  it('continues when the parent hash matches, below and above finalized', async () => {
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }]);
    const low = await collect(source, 6, 12, chain.blocks[5].hash);
    assert.equal(low.blocks.at(-1)!.header.number, 20);
    const high = await collect(source, 25, 29, chain.blocks[24].hash);
    assert.equal(high.blocks.at(-1)!.header.number, 29);
  });

  it('follows a reorg of unfinalized blocks with a fork', async () => {
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }]);
    const first = await collect(source, 0, 29);
    const tip = first.blocks.at(-1)!.header;
    chain.reorg(27, 'e');
    chain.push('e', 30);
    await assert.rejects(collect(source, tip.number + 1, 30, tip.hash), (error: unknown) => {
      const fork = asFork(error);
      assert.equal(
        fork.isSqdForkException,
        true,
        'the flag batch-processor checks before rolling back'
      );
      assert.equal(fork.previousBlocks.find((b) => b.number === 26)?.hash, chain.blocks[26].hash);
      assert.equal(fork.previousBlocks.find((b) => b.number === 29)?.hash, hash('e', 29));
      return true;
    });
  });

  it('reports a new finalized head at the tip without blocks', async () => {
    const source = buildSource(server.url, [{ address: [VAULT], topic0: [TOPIC_A] }]);
    const seen: (number | undefined)[] = [];
    let empties = 0;
    for await (const batch of source.getStream({ from: 30, parentHash: chain.blocks[29].hash })) {
      assert.equal(batch.blocks.length, 0);
      seen.push(batch.finalizedHead?.number);
      empties++;
      if (empties === 1) chain.finalized = 25;
      if (empties === 2) break;
    }
    assert.deepEqual(seen, [20, 25]);
  });

  it('refuses queries it cannot serve from RPC', async () => {
    const client = new RpcPortalClient({ rpc: new RpcClient({ url: server.url }) });
    const source = new DataSourceBuilder()
      .setPortal(client)
      .setFields(fields)
      .addTransaction({ where: { to: [VAULT] } })
      .build();
    await assert.rejects(
      collect(source, 0, 29),
      /cannot serve transaction filters; set SQD_DATA_SOURCE=portal/
    );
  });
});

describe('data source selection', () => {
  it('defaults to the Portal, also when the variable is set but empty', () => {
    assert.equal(getDataSourceKind('ETHEREUM', {}), 'portal');
    assert.equal(getDataSourceKind('ETHEREUM', { SQD_DATA_SOURCE: '' }), 'portal');
    assert.equal(
      getDataSourceKind('ETHEREUM', { SQD_DATA_SOURCE_ETHEREUM: ' ', SQD_DATA_SOURCE: 'rpc' }),
      'rpc'
    );
  });

  it('takes SQD_DATA_SOURCE, with a per-network override', () => {
    assert.equal(getDataSourceKind('ETHEREUM', { SQD_DATA_SOURCE: 'rpc' }), 'rpc');
    assert.equal(
      getDataSourceKind('ETHEREUM_SEPOLIA', {
        SQD_DATA_SOURCE: 'rpc',
        SQD_DATA_SOURCE_ETHEREUM_SEPOLIA: 'portal',
      }),
      'portal'
    );
  });

  it('rejects an unknown value instead of silently using the Portal', () => {
    assert.throws(
      () => getDataSourceKind('ETHEREUM', { SQD_DATA_SOURCE: 'rcp' }),
      /must be "portal" or "rpc"/
    );
  });

  it('overrides the Portal URL per network', () => {
    const configurator = {
      network: Network.ETHEREUM,
      portalUrl: 'https://portal.sqd.dev/datasets/ethereum-mainnet',
    };
    assert.equal(getPortalUrl(configurator, {}), configurator.portalUrl);
    assert.equal(
      getPortalUrl(configurator, {
        SQD_PORTAL_URL_ETHEREUM: 'https://other.example/datasets/ethereum-mainnet',
      }),
      'https://other.example/datasets/ethereum-mainnet'
    );
  });
});
