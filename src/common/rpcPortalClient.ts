/**
 * A PortalClient that serves evm-stream from an ordinary JSON-RPC node, for when the
 * SQD Portal is down. It implements the three methods PortalEvmDataSource calls
 * (getHead, getFinalizedHead, getStream) and returns blocks in the Portal's shape,
 * validated by the same schema the Portal client uses.
 *
 * Below the finalized head it reads logs with ranged eth_getLogs, one call per log
 * filter, halving the range when the node refuses it. Above the finalized head it
 * reads one block at a time: headers by number, checked to link by parentHash, and
 * logs by blockHash, so a node that lacks the block fails loudly instead of
 * returning nothing. A parentHash that does not match the node's chain raises the
 * Portal's ForkException with the node's recent blocks, which batch-processor uses
 * to roll back.
 *
 * Supported: log filters (address, topic0-3) with the `transaction` relation,
 * includeAllBlocks, header fields from eth_getBlockByNumber, transaction fields
 * from eth_getBlockByNumber. Anything else throws on the first request.
 */
import { createLogger } from '@subsquid/logger';
import {
  ForkException,
  PortalClient,
  getQuery,
  type AnyQuery,
  type BlockRef,
  type GetQueryBlock,
  type PortalRequestOptions,
  type PortalStream,
  type PortalStreamData,
  type PortalStreamOptions,
  type evm,
} from '@subsquid/portal-client';
import type { RpcClient } from '@subsquid/rpc-client';

const log = createLogger('sqd:rpc-data-source');

export interface RpcPortalClientOptions {
  rpc: RpcClient;
  /** Blocks per eth_getLogs call below the finalized head. Halved on refusal. */
  logRange?: number;
  /** Blocks per eth_getBlockByNumber batch. */
  headerBatch?: number;
  /** Most unfinalized blocks read in one step. */
  hotBatch?: number;
  /** Pause between head polls at the chain tip, ms. */
  pollInterval?: number;
  /** Canonical blocks below the fork point sent with a fork. */
  forkLookback?: number;
  /** Depth used as the finalized head when the node lacks the `finalized` tag. */
  finalityConfirmation?: number;
  /** Attempts to read a consistent view of a block range before giving up. */
  consistencyAttempts?: number;
}

type LogFilter = evm.LogRequest;

export interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  removed?: boolean;
}

export interface RpcBlock {
  number: string;
  hash: string;
  parentHash: string;
  timestamp: string;
  transactions: (string | RpcTransaction)[];
  [key: string]: unknown;
}

export interface RpcTransaction {
  hash: string;
  transactionIndex: string;
  [key: string]: unknown;
}

interface Heads {
  head: BlockRef;
  finalized: BlockRef;
}

interface RawBlock {
  header: Record<string, unknown>;
  logs: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
}

type Step =
  | { kind: 'blocks'; blocks: RawBlock[]; last: BlockRef }
  | { kind: 'fork'; previousBlocks: BlockRef[] };

class InconsistentViewError extends Error {
  get name() {
    return 'InconsistentViewError';
  }
}

// Transaction fields that need eth_getTransactionReceipt; not read in RPC mode.
const RECEIPT_FIELDS: ReadonlyArray<keyof NonNullable<evm.FieldSelection['transaction']>> = [
  'gasUsed',
  'cumulativeGasUsed',
  'effectiveGasPrice',
  'contractAddress',
  'status',
  'l1Fee',
  'l1FeeScalar',
  'l1GasPrice',
  'l1GasUsed',
  'l1BlobBaseFee',
  'l1BlobBaseFeeScalar',
  'l1BaseFeeScalar',
];

const UNSUPPORTED_LOG_RELATIONS = [
  'transactionLogs',
  'transactionTraces',
  'transactionStateDiffs',
] as const;

export function toQty(n: number): string {
  return '0x' + n.toString(16);
}

function toNat(hex: unknown): number | undefined {
  if (hex == null) return undefined;
  if (typeof hex === 'number') return hex;
  if (typeof hex === 'string') return Number(BigInt(hex));
  throw new Error(`expected a hex quantity, got ${typeof hex}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value != null;
}

function isRpcTransaction(value: string | RpcTransaction): value is RpcTransaction {
  return typeof value === 'object';
}

function isEvmQuery(query: AnyQuery): query is evm.Query {
  return query.type === 'evm';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lower(values?: string[]): string[] | undefined {
  return values?.map((v) => v.toLowerCase());
}

/** True when the filter can match nothing (an empty list on any key). */
export function isEmptyFilter(filter: LogFilter): boolean {
  return [filter.address, filter.topic0, filter.topic1, filter.topic2, filter.topic3].some(
    (v) => v != null && v.length === 0
  );
}

/** Portal log-filter semantics: every key that is set must contain the log's value. */
export function matchesLogFilter(
  filter: LogFilter,
  rpcLog: Pick<RpcLog, 'address' | 'topics'>
): boolean {
  if (filter.address && !lower(filter.address)!.includes(rpcLog.address.toLowerCase()))
    return false;
  const topics = [filter.topic0, filter.topic1, filter.topic2, filter.topic3];
  for (let i = 0; i < topics.length; i++) {
    const want = topics[i];
    if (want == null) continue;
    const got = rpcLog.topics[i];
    if (got == null || !lower(want)!.includes(got.toLowerCase())) return false;
  }
  return true;
}

/** The eth_getLogs filter that returns exactly the logs a Portal log filter matches. */
export function toEthLogsFilter(filter: LogFilter): {
  address?: string[];
  topics: (string[] | null)[];
} {
  const topics: (string[] | null)[] = [
    filter.topic0,
    filter.topic1,
    filter.topic2,
    filter.topic3,
  ].map((t) => lower(t) ?? null);
  while (topics.length > 0 && topics[topics.length - 1] == null) topics.pop();
  const result: { address?: string[]; topics: (string[] | null)[] } = { topics };
  if (filter.address) result.address = lower(filter.address);
  return result;
}

/**
 * One eth_getLogs filter that returns a superset of the logs of every given filter:
 * addresses and topic0 unioned, other topics dropped. Used for single-block reads,
 * where the superset is small; results are then matched against each filter.
 */
export function unionEthLogsFilter(filters: LogFilter[]): {
  address?: string[];
  topics: (string[] | null)[];
} {
  const address = filters.every((f) => f.address != null)
    ? [...new Set(filters.flatMap((f) => lower(f.address)!))]
    : undefined;
  const topic0 = filters.every((f) => f.topic0 != null)
    ? [...new Set(filters.flatMap((f) => lower(f.topic0)!))]
    : undefined;
  const result: { address?: string[]; topics: (string[] | null)[] } = {
    topics: topic0 ? [topic0] : [],
  };
  if (address) result.address = address;
  return result;
}

/** Portal-shaped header (numbers as numbers, quantities as hex) from an RPC block. */
export function mapHeader(block: RpcBlock): Record<string, unknown> {
  const { transactions, uncles, withdrawals, ...rest } = block;
  return {
    ...rest,
    number: toNat(block.number),
    timestamp: toNat(block.timestamp),
    size: toNat(block.size),
    l1BlockNumber: toNat(block.l1BlockNumber),
  };
}

export function mapLog(rpcLog: RpcLog): Record<string, unknown> {
  return {
    logIndex: toNat(rpcLog.logIndex),
    transactionIndex: toNat(rpcLog.transactionIndex),
    transactionHash: rpcLog.transactionHash,
    address: rpcLog.address,
    data: rpcLog.data,
    topics: rpcLog.topics,
  };
}

export function mapTransaction(tx: RpcTransaction): Record<string, unknown> {
  const input = typeof tx.input === 'string' ? tx.input : '0x';
  const authorizationList = Array.isArray(tx.authorizationList)
    ? tx.authorizationList.filter(isRecord).map((a) => ({
        ...a,
        chainId: toNat(a.chainId),
        nonce: toNat(a.nonce),
        yParity: toNat(a.yParity),
      }))
    : undefined;
  return {
    ...tx,
    transactionIndex: toNat(tx.transactionIndex),
    nonce: toNat(tx.nonce),
    type: toNat(tx.type),
    yParity: toNat(tx.yParity),
    chainId: toNat(tx.chainId),
    authorizationList,
    sighash: input.length >= 10 ? input.slice(0, 10) : '0x',
  };
}

/** Throws when the query asks for something this client cannot serve from RPC. */
export function assertRpcSupported(query: evm.Query): void {
  const unsupported: string[] = [];
  if (query.transactions?.length) unsupported.push('transaction filters');
  if (query.traces?.length) unsupported.push('trace filters');
  if (query.stateDiffs?.length) unsupported.push('state diff filters');
  for (const filter of query.logs ?? []) {
    for (const relation of UNSUPPORTED_LOG_RELATIONS) {
      if (filter[relation]) unsupported.push(`log relation ${relation}`);
    }
  }
  if (query.logs?.some((f) => f.transaction)) {
    const txFields = query.fields?.transaction ?? {};
    for (const field of RECEIPT_FIELDS) {
      if (txFields[field]) unsupported.push(`transaction field ${field}`);
    }
  }
  if (unsupported.length > 0) {
    throw new Error(
      `RPC data source cannot serve ${[...new Set(unsupported)].join(', ')}; set SQD_DATA_SOURCE=portal`
    );
  }
}

export class RpcPortalClient extends PortalClient {
  private readonly rpc: RpcClient;
  // Shrinks when the node refuses a range and stays shrunk, so a provider cap costs one
  // refusal per process rather than one per chunk.
  private logRange: number;
  private readonly headerBatch: number;
  private readonly hotBatch: number;
  private readonly pollInterval: number;
  private readonly forkLookback: number;
  private readonly finalityConfirmation: number;
  private readonly consistencyAttempts: number;
  private finalizedTagSupported = true;

  constructor(options: RpcPortalClientOptions) {
    // The base class needs a URL; no request ever goes to it.
    super({ url: 'http://rpc-data-source.invalid' });
    this.rpc = options.rpc;
    this.logRange = Math.max(1, options.logRange ?? 1_000);
    this.headerBatch = Math.max(1, options.headerBatch ?? 100);
    this.hotBatch = Math.max(1, options.hotBatch ?? 20);
    this.pollInterval = options.pollInterval ?? 3_000;
    this.forkLookback = Math.max(1, options.forkLookback ?? 256);
    this.finalityConfirmation = options.finalityConfirmation ?? 75;
    this.consistencyAttempts = Math.max(1, options.consistencyAttempts ?? 5);
  }

  override async getHead(
    _options?: PortalRequestOptions,
    finalized?: boolean
  ): Promise<BlockRef | undefined> {
    const heads = await this.getHeads();
    return finalized ? heads.finalized : heads.head;
  }

  override getFinalizedHead(options?: PortalRequestOptions): Promise<BlockRef | undefined> {
    return this.getHead(options, true);
  }

  override getStream<Q extends AnyQuery>(
    query: Q,
    _options?: PortalStreamOptions,
    finalized?: boolean
  ): PortalStream<GetQueryBlock<Q>> {
    if (!isEvmQuery(query))
      throw new Error(`RPC data source serves evm queries only, got ${query.type}`);
    // GetQueryBlock<Q> is derived from the caller's field selection; the blocks are cast by
    // the schema getQuery builds from that same selection, which the checker cannot relate.
    return this.stream(query, !!finalized) as unknown as PortalStream<GetQueryBlock<Q>>;
  }

  private async *stream(
    query: evm.Query,
    finalizedOnly: boolean
  ): AsyncGenerator<PortalStreamData<unknown>> {
    assertRpcSupported(query);
    const [normalized, schema] = getQuery(query);
    const filters = (normalized.logs ?? []).filter((f) => !isEmptyFilter(f));
    const includeAllBlocks = !!normalized.includeAllBlocks;
    const toBlock = normalized.toBlock;
    let from = normalized.fromBlock ?? 0;
    let parentHash = normalized.parentBlockHash;
    let reportedFinalized: string | undefined;

    while (toBlock == null || from <= toBlock) {
      const heads = await this.getHeads();
      const top = finalizedOnly ? heads.finalized.number : heads.head.number;
      const meta = {
        bytes: 0,
        headNumber: heads.head.number,
        finalizedHeadNumber: heads.finalized.number,
        finalizedHeadHash: heads.finalized.hash,
      };

      if (from > top) {
        // At the tip: report a new finalized head (lets the processor advance it), then wait.
        if (reportedFinalized !== heads.finalized.hash) {
          reportedFinalized = heads.finalized.hash;
          yield { blocks: [], meta };
        }
        await sleep(this.pollInterval);
        continue;
      }

      let end = Math.min(top, toBlock ?? Infinity);
      let step: Step;
      if (from <= heads.finalized.number) {
        end = Math.min(end, heads.finalized.number, from + this.logRange - 1);
        step = await this.withConsistentView(() =>
          this.readFinalizedRange(filters, includeAllBlocks, from, end, parentHash)
        );
      } else {
        end = Math.min(end, from + this.hotBatch - 1);
        step = await this.withConsistentView(() =>
          this.readHotRange(filters, includeAllBlocks, from, end, parentHash)
        );
      }

      if (step.kind === 'fork') {
        log.warn(`block ${from} does not follow ${parentHash}; reporting a fork to the processor`);
        throw new ForkException(from, parentHash!, step.previousBlocks);
      }

      const blocks = step.blocks.map((raw) => {
        const failure = schema.validate(raw);
        if (failure)
          throw new Error(
            `RPC block ${raw.header.number} does not fit the Portal schema: ${failure}`
          );
        return schema.cast(raw);
      });
      reportedFinalized = heads.finalized.hash;
      yield { blocks, meta };
      from = end + 1;
      parentHash = step.last.hash;
    }
  }

  /** Latest and finalized heads; falls back to a fixed depth when `finalized` is unsupported. */
  async getHeads(): Promise<Heads> {
    if (this.finalizedTagSupported) {
      try {
        const [latest, finalized] = await this.rpc.batchCall<RpcBlock | null>([
          { method: 'eth_getBlockByNumber', params: ['latest', false] },
          { method: 'eth_getBlockByNumber', params: ['finalized', false] },
        ]);
        if (latest == null) throw new Error('RPC node returned no latest block');
        if (finalized != null) return { head: toRef(latest), finalized: toRef(finalized) };
        this.finalizedTagSupported = false;
      } catch (error) {
        if (!/finalized|invalid|unsupported|not supported/i.test(String(error))) throw error;
        this.finalizedTagSupported = false;
      }
      log.warn(`RPC node has no 'finalized' block; using head - ${this.finalityConfirmation}`);
    }
    const latest = await this.rpc.call<RpcBlock | null>('eth_getBlockByNumber', ['latest', false]);
    if (latest == null) throw new Error('RPC node returned no latest block');
    const head = toRef(latest);
    const finalizedNumber = Math.max(0, head.number - this.finalityConfirmation);
    const [finalized] = await this.getBlocks([finalizedNumber], () => false);
    return { head, finalized: toRef(finalized) };
  }

  private async withConsistentView(read: () => Promise<Step>): Promise<Step> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof InconsistentViewError) || attempt >= this.consistencyAttempts)
          throw error;
        log.warn(`${error.message}; reading again (attempt ${attempt + 1})`);
        await sleep(1_000 * attempt);
      }
    }
  }

  /** Blocks from..end, all at or below the finalized head. */
  private async readFinalizedRange(
    filters: LogFilter[],
    includeAllBlocks: boolean,
    from: number,
    end: number,
    parentHash: string | undefined
  ): Promise<Step> {
    const logs = (
      await Promise.all(filters.map((f) => this.getLogsInRange(toEthLogsFilter(f), from, end)))
    ).flat();
    const matched = this.matchLogs(filters, logs);

    const emit = new Set<number>([end, ...matched.keys()]);
    if (includeAllBlocks) for (let n = from; n <= end; n++) emit.add(n);
    const fetch = new Set(emit);
    if (parentHash != null) fetch.add(from);

    const numbers = [...fetch].sort((a, b) => a - b);
    const headers = await this.getBlocks(numbers, (n) => !!matched.get(n)?.needsTx);
    const byNumber = new Map(headers.map((b) => [toNat(b.number)!, b]));

    if (parentHash != null && byNumber.get(from)!.parentHash !== parentHash) {
      return { kind: 'fork', previousBlocks: await this.getPreviousBlocks(from) };
    }
    return {
      kind: 'blocks',
      blocks: this.buildBlocks(
        [...emit].sort((a, b) => a - b),
        byNumber,
        matched
      ),
      last: toRef(byNumber.get(end)!),
    };
  }

  /** Unfinalized blocks from..end, read by hash so a lagging node fails instead of hiding logs. */
  private async readHotRange(
    filters: LogFilter[],
    includeAllBlocks: boolean,
    from: number,
    end: number,
    parentHash: string | undefined
  ): Promise<Step> {
    const numbers: number[] = [];
    for (let n = from; n <= end; n++) numbers.push(n);
    const headers = await this.getBlocks(numbers, () => false);

    if (parentHash != null && headers[0].parentHash !== parentHash) {
      return { kind: 'fork', previousBlocks: await this.getPreviousBlocks(from) };
    }
    for (let i = 1; i < headers.length; i++) {
      if (headers[i].parentHash !== headers[i - 1].hash) {
        throw new InconsistentViewError(`blocks ${from}-${end} do not link (reorg while reading)`);
      }
    }

    let logs: RpcLog[] = [];
    if (filters.length > 0) {
      const union = unionEthLogsFilter(filters);
      const perBlock = await this.rpc.batchCall<RpcLog[]>(
        headers.map((h) => ({ method: 'eth_getLogs', params: [{ ...union, blockHash: h.hash }] }))
      );
      logs = perBlock.flat();
    }
    const matched = this.matchLogs(filters, logs);
    const byNumber = new Map(headers.map((b) => [toNat(b.number)!, b]));

    const txBlocks = [...matched.entries()].filter(([, m]) => m.needsTx).map(([n]) => n);
    if (txBlocks.length > 0) {
      for (const full of await this.getBlocks(txBlocks, () => true)) {
        if (full.hash !== byNumber.get(toNat(full.number)!)!.hash) {
          throw new InconsistentViewError(`block ${toNat(full.number)} changed while reading`);
        }
        byNumber.set(toNat(full.number)!, full);
      }
    }

    const emit = new Set<number>([end, ...matched.keys()]);
    if (includeAllBlocks) numbers.forEach((n) => emit.add(n));
    return {
      kind: 'blocks',
      blocks: this.buildBlocks(
        [...emit].sort((a, b) => a - b),
        byNumber,
        matched
      ),
      last: toRef(byNumber.get(end)!),
    };
  }

  /** Groups matching logs by block, deduplicated, and notes which blocks need transactions. */
  private matchLogs(
    filters: LogFilter[],
    logs: RpcLog[]
  ): Map<
    number,
    { blockHash: string; logs: Map<number, RpcLog>; needsTx: boolean; txIndexes: Set<number> }
  > {
    const result = new Map<
      number,
      { blockHash: string; logs: Map<number, RpcLog>; needsTx: boolean; txIndexes: Set<number> }
    >();
    for (const rpcLog of logs) {
      if (rpcLog.removed) continue;
      const hits = filters.filter((f) => matchesLogFilter(f, rpcLog));
      if (hits.length === 0) continue;
      const number = toNat(rpcLog.blockNumber)!;
      let entry = result.get(number);
      if (entry == null) {
        entry = {
          blockHash: rpcLog.blockHash,
          logs: new Map(),
          needsTx: false,
          txIndexes: new Set(),
        };
        result.set(number, entry);
      }
      if (entry.blockHash !== rpcLog.blockHash) {
        throw new InconsistentViewError(`logs of block ${number} came from two different blocks`);
      }
      entry.logs.set(toNat(rpcLog.logIndex)!, rpcLog);
      if (hits.some((f) => f.transaction)) {
        entry.needsTx = true;
        entry.txIndexes.add(toNat(rpcLog.transactionIndex)!);
      }
    }
    return result;
  }

  private buildBlocks(
    numbers: number[],
    byNumber: Map<number, RpcBlock>,
    matched: ReturnType<RpcPortalClient['matchLogs']>
  ): RawBlock[] {
    return numbers.map((n) => {
      const block = byNumber.get(n)!;
      const entry = matched.get(n);
      if (entry && entry.blockHash !== block.hash) {
        throw new InconsistentViewError(
          `logs of block ${n} are from ${entry.blockHash}, header is ${block.hash}`
        );
      }
      const logs = entry
        ? [...entry.logs.entries()].sort(([a], [b]) => a - b).map(([, l]) => mapLog(l))
        : [];
      const transactions = entry?.needsTx
        ? block.transactions
            .filter(isRpcTransaction)
            .filter((tx) => entry.txIndexes.has(toNat(tx.transactionIndex)!))
            .map(mapTransaction)
        : [];
      if (entry?.needsTx && transactions.length !== entry.txIndexes.size) {
        throw new InconsistentViewError(`block ${n} lacks a transaction its logs point to`);
      }
      return { header: mapHeader(block), logs, transactions };
    });
  }

  /** eth_getLogs over from..end, halving the range while the node refuses it. */
  private async getLogsInRange(
    filter: { address?: string[]; topics: (string[] | null)[] },
    from: number,
    end: number
  ): Promise<RpcLog[]> {
    const span = end - from + 1;
    try {
      return await this.rpc.call<RpcLog[]>(
        'eth_getLogs',
        [{ ...filter, fromBlock: toQty(from), toBlock: toQty(end) }],
        span > 1 ? { retryAttempts: 3 } : undefined
      );
    } catch (error) {
      if (span <= 1) throw error;
      const half = Math.floor(span / 2);
      this.logRange = Math.max(1, Math.min(this.logRange, half));
      log.warn(
        `eth_getLogs ${from}-${end} failed (${String(error).slice(0, 200)}); splitting into ${half}-block ranges`
      );
      const left = await this.getLogsInRange(filter, from, from + half - 1);
      const right = await this.getLogsInRange(filter, from + half, end);
      return left.concat(right);
    }
  }

  /** Blocks by number, in order; `full(n)` asks for full transactions. */
  async getBlocks(numbers: number[], full: (n: number) => boolean): Promise<RpcBlock[]> {
    const result: RpcBlock[] = [];
    for (let i = 0; i < numbers.length; i += this.headerBatch) {
      const chunk = numbers.slice(i, i + this.headerBatch);
      const blocks = await this.rpc.batchCall<RpcBlock | null>(
        chunk.map((n) => ({ method: 'eth_getBlockByNumber', params: [toQty(n), full(n)] }))
      );
      blocks.forEach((block, j) => {
        if (block == null || toNat(block.number) !== chunk[j]) {
          throw new InconsistentViewError(`RPC node returned no block ${chunk[j]}`);
        }
        result.push(block);
      });
    }
    return result;
  }

  /** The node's blocks below `from`, oldest first, deep enough to reach a block the processor kept. */
  private async getPreviousBlocks(from: number): Promise<BlockRef[]> {
    const heads = await this.getHeads();
    const top = from - 1;
    const bottom = Math.max(0, Math.min(top - this.forkLookback, heads.finalized.number));
    const numbers: number[] = [];
    for (let n = bottom; n <= top; n++) numbers.push(n);
    const blocks = await this.getBlocks(numbers, () => false);
    return blocks.map(toRef);
  }
}

function toRef(block: RpcBlock): BlockRef {
  return { number: toNat(block.number)!, hash: block.hash };
}
