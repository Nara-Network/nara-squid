import assert from 'node:assert/strict';
import http from 'http';

export const VAULT = '0x00000000000000000000000000000000000000aa';
export const OTHER = '0x00000000000000000000000000000000000000bb';
export const TOPIC_A = '0x' + 'a'.repeat(64);
export const TOPIC_B = '0x' + 'b'.repeat(64);
export const SENDER = '0x' + '0'.repeat(24) + '1'.repeat(40);

export const hex = (n: number) => '0x' + n.toString(16);
export const hash = (tag: string, n: number) =>
  '0x' + tag + n.toString(16).padStart(64 - tag.length, '0');

export interface ChainLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  logIndex: number;
  transactionIndex: number;
}

export interface ChainBlock {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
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

export interface ForkSeen {
  isSqdForkException: unknown;
  expectedParentHash: unknown;
  previousBlocks: { number: number; hash: string }[];
}

/** Reads the fields batch-processor uses off a thrown fork. */
export function asFork(error: unknown): ForkSeen {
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
export class FakeChain {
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

export async function serve(chain: FakeChain) {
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
