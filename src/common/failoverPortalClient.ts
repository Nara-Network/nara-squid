/**
 * A PortalClient that reads blocks from the SQD Portal and moves to a JSON-RPC node by
 * itself when the Portal fails, then moves back once the Portal has recovered. The
 * processor sees one continuous stream: each switch resumes from the block after the
 * last one delivered, with that block's hash as the parent, so the new source checks
 * continuity and reports a fork the usual way.
 *
 * The rules follow Envio HyperIndex's RPC fallback (docs.envio.dev/docs/HyperIndex/rpc-sync):
 * - Move to the node when a Portal request fails, or when the Portal delivers no new block
 *   for 20 s at the chain head (60 s while catching up) and the node is at least two blocks
 *   past the squid. The node check keeps an empty slot, or a block the Portal is about to
 *   deliver, from counting as an outage.
 * - Ask the Portal again 60 s after moving away. The question is one head request with a
 *   short timeout, sent in the background, so a Portal that is still down never stalls the
 *   stream; the stream moves back only when the Portal answers and has reached the squid's
 *   block.
 * - A Portal that fails again within 15 minutes of a move back waits twice as long before
 *   the next check, up to 15 minutes (the increasing reset timeout of a circuit breaker,
 *   learn.microsoft.com/azure/architecture/patterns/circuit-breaker).
 */
import { createLogger } from '@subsquid/logger';
import {
  PortalClient,
  isForkException,
  type AnyQuery,
  type BlockRef,
  type GetQueryBlock,
  type PortalRequestOptions,
  type PortalStream,
  type PortalStreamData,
  type PortalStreamOptions,
} from '@subsquid/portal-client';

const log = createLogger('sqd:data-source');

export type Source = 'portal' | 'rpc';

export interface FailoverPortalClientOptions {
  /** Network name for log lines. */
  name: string;
  portal: PortalClient;
  /** Serves the same queries from a JSON-RPC node (RpcPortalClient). */
  rpc: PortalClient;
  /** No new Portal block for this long at the chain head, with the node ahead: move to the node. */
  headStallMs?: number;
  /** The same while catching up. */
  syncStallMs?: number;
  /** Wait after moving to the node before asking the Portal again. */
  retryMs?: number;
  /** Longest wait between Portal checks, reached by doubling. */
  maxRetryMs?: number;
  /** Timeout for a Portal head request. */
  probeTimeoutMs?: number;
  now?: () => number;
}

type Outcome = 'done' | 'switched';

interface Cursor {
  from: number;
  parentHash: string | undefined;
}

const STALLED = Symbol('stalled');

export class FailoverPortalClient extends PortalClient {
  private readonly name: string;
  private readonly portal: PortalClient;
  private readonly rpc: PortalClient;
  private readonly headStallMs: number;
  private readonly syncStallMs: number;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;

  private active: Source = 'portal';
  private retryDelay: number;
  private retryAt = 0;
  /** When the stream last moved back to the Portal; undefined until it first does. */
  private returnedAt: number | undefined;
  private probing = false;

  constructor(options: FailoverPortalClientOptions) {
    // The base class needs a URL; every request goes to `portal` or `rpc`.
    super({ url: 'http://failover-data-source.invalid' });
    this.name = options.name;
    this.portal = options.portal;
    this.rpc = options.rpc;
    this.headStallMs = options.headStallMs ?? 20_000;
    this.syncStallMs = options.syncStallMs ?? 60_000;
    this.retryMs = options.retryMs ?? 60_000;
    this.maxRetryMs = Math.max(this.retryMs, options.maxRetryMs ?? 15 * 60_000);
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.retryDelay = this.retryMs;
  }

  /** The source blocks come from now. */
  get source(): Source {
    return this.active;
  }

  /** The current wait between Portal checks while on the node. */
  get portalRetryDelayMs(): number {
    return this.retryDelay;
  }

  override async getHead(
    options?: PortalRequestOptions,
    finalized?: boolean
  ): Promise<BlockRef | undefined> {
    if (this.active === 'portal') {
      try {
        return await this.portal.getHead(this.probeOptions(options), finalized);
      } catch (error) {
        if (this.active === 'portal')
          this.moveToRpc(`a Portal head request failed (${describe(error)})`);
      }
    }
    return this.rpc.getHead(options, finalized);
  }

  override getFinalizedHead(options?: PortalRequestOptions): Promise<BlockRef | undefined> {
    return this.getHead(options, true);
  }

  override getStream<Q extends AnyQuery>(
    query: Q,
    options?: PortalStreamOptions,
    finalized?: boolean
  ): PortalStream<GetQueryBlock<Q>> {
    return this.stream(query, options, !!finalized);
  }

  private async *stream<Q extends AnyQuery>(
    query: Q,
    options: PortalStreamOptions | undefined,
    finalized: boolean
  ): AsyncGenerator<PortalStreamData<GetQueryBlock<Q>>> {
    const cursor: Cursor = { from: query.fromBlock, parentHash: query.parentBlockHash };
    const toBlock = query.toBlock;
    while (toBlock == null || cursor.from <= toBlock) {
      const next: Q = { ...query, fromBlock: cursor.from, parentBlockHash: cursor.parentHash };
      const outcome =
        this.active === 'portal'
          ? yield* this.fromPortal(next, options, finalized, cursor)
          : yield* this.fromRpc(next, options, finalized, cursor);
      if (outcome === 'done') return;
    }
  }

  private async *fromPortal<Q extends AnyQuery>(
    query: Q,
    options: PortalStreamOptions | undefined,
    finalized: boolean,
    cursor: Cursor
  ): AsyncGenerator<PortalStreamData<GetQueryBlock<Q>>, Outcome> {
    const it = this.portal.getStream(query, options, finalized)[Symbol.asyncIterator]();
    let lastBlockAt = this.now();
    let atHead = false;
    let pending = quiet(it.next());
    try {
      while (true) {
        const limit: number = atHead ? this.headStallMs : this.syncStallMs;
        let result: IteratorResult<PortalStreamData<GetQueryBlock<Q>>> | typeof STALLED;
        try {
          result = await withDeadline(pending, lastBlockAt + limit - this.now());
        } catch (error) {
          if (isForkException(error)) throw error;
          this.moveToRpc(`the Portal stream failed (${describe(error)})`);
          return 'switched';
        }
        // A failed head request moved the client while this stream waited.
        if (this.active !== 'portal') return 'switched';
        if (result === STALLED) {
          const nodeHead = await this.nodeHead();
          // The node has no newer block (an empty slot) or cannot tell: keep waiting. One newer
          // block may not have reached the Portal yet; two mean it had a block interval for it.
          if (nodeHead == null || nodeHead <= cursor.from) {
            lastBlockAt = this.now();
            continue;
          }
          this.moveToRpc(
            `no new block from the Portal for ${seconds(limit)} while the node is at ` +
              `${nodeHead} and the squid at ${cursor.from - 1}`
          );
          return 'switched';
        }
        if (result.done) return 'done';
        const batch: PortalStreamData<GetQueryBlock<Q>> = result.value;
        yield batch;
        const last = lastRef(batch.blocks);
        if (last) {
          cursor.from = last.number + 1;
          cursor.parentHash = last.hash;
          lastBlockAt = this.now();
        }
        if (batch.meta.headNumber != null) atHead = cursor.from > batch.meta.headNumber;
        if (this.active !== 'portal') return 'switched';
        pending = quiet(it.next());
      }
    } finally {
      void it.return?.().catch(() => undefined);
    }
  }

  private async *fromRpc<Q extends AnyQuery>(
    query: Q,
    options: PortalStreamOptions | undefined,
    finalized: boolean,
    cursor: Cursor
  ): AsyncGenerator<PortalStreamData<GetQueryBlock<Q>>, Outcome> {
    const it = this.rpc.getStream(query, options, finalized)[Symbol.asyncIterator]();
    this.checkPortalInBackground(() => cursor.from - 1);
    try {
      while (true) {
        let result: IteratorResult<PortalStreamData<GetQueryBlock<Q>>>;
        try {
          result = await it.next();
        } catch (error) {
          if (isForkException(error)) throw error;
          // The node failed. Use the Portal if it answers; otherwise the error stands.
          log.warn(`${this.name}: the RPC node failed (${describe(error)}); asking the Portal`);
          if (await this.tryPortal(() => cursor.from - 1)) return 'switched';
          throw error;
        }
        if (result.done) return 'done';
        const batch: PortalStreamData<GetQueryBlock<Q>> = result.value;
        yield batch;
        const last = lastRef(batch.blocks);
        if (last) {
          cursor.from = last.number + 1;
          cursor.parentHash = last.hash;
        }
        // A background check that found the Portal back moved the client.
        if (this.active !== 'rpc') return 'switched';
        this.checkPortalInBackground(() => cursor.from - 1);
      }
    } finally {
      void it.return?.().catch(() => undefined);
    }
  }

  /** Starts a Portal check when one is due. The stream never waits on it. */
  private checkPortalInBackground(position: () => number): void {
    if (this.probing || this.active !== 'rpc' || this.now() < this.retryAt) return;
    this.probing = true;
    void this.tryPortal(position).finally(() => {
      this.probing = false;
    });
  }

  /** Asks the Portal for its head; moves back to it when it answers at or past `position()`. */
  private async tryPortal(position: () => number): Promise<boolean> {
    let head: BlockRef | undefined;
    try {
      head = await this.portal.getHead(this.probeOptions());
    } catch (error) {
      this.retryAt = this.now() + this.retryDelay;
      log.info(
        `${this.name}: the Portal is still unavailable (${describe(error)}); ` +
          `next check in ${seconds(this.retryDelay)}`
      );
      return false;
    }
    const at = position();
    if (head == null || head.number < at) {
      this.retryAt = this.now() + this.retryDelay;
      log.info(
        `${this.name}: the Portal answers at block ${head?.number ?? 'none'}, behind the squid ` +
          `at ${at}; next check in ${seconds(this.retryDelay)}`
      );
      return false;
    }
    this.active = 'portal';
    this.returnedAt = this.now();
    log.warn(
      `${this.name}: the Portal is back at block ${head.number}; reading blocks from it again`
    );
    return true;
  }

  private moveToRpc(reason: string): void {
    const now = this.now();
    // A Portal that fails again soon after the move back waits twice as long next time.
    const flapped = this.returnedAt != null && now - this.returnedAt < this.maxRetryMs;
    this.retryDelay = flapped ? Math.min(this.retryDelay * 2, this.maxRetryMs) : this.retryMs;
    this.retryAt = now + this.retryDelay;
    this.active = 'rpc';
    log.warn(
      `${this.name}: reading blocks from the RPC node, not the SQD Portal: ${reason}; ` +
        `next Portal check in ${seconds(this.retryDelay)}`
    );
  }

  /** The node's head, or undefined when it does not answer in time. */
  private async nodeHead(): Promise<number | undefined> {
    try {
      const head = await withDeadline(this.rpc.getHead(), this.probeTimeoutMs);
      return head === STALLED ? undefined : head?.number;
    } catch {
      return undefined;
    }
  }

  private probeOptions(options?: PortalRequestOptions): PortalRequestOptions {
    return {
      ...options,
      retryAttempts: 0,
      httpTimeout: this.probeTimeoutMs,
      abort: options?.abort ?? AbortSignal.timeout(this.probeTimeoutMs),
    };
  }
}

/** Resolves to STALLED when `promise` has not settled within `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof STALLED> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof STALLED>((resolve) => {
    timer = setTimeout(() => resolve(STALLED), Math.max(0, ms));
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** The same promise, marked handled: a read abandoned at a switch may reject later. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value != null;
}

function lastRef(blocks: readonly unknown[]): BlockRef | undefined {
  const last = blocks[blocks.length - 1];
  if (!isRecord(last) || !isRecord(last.header)) return undefined;
  const { number, hash } = last.header;
  return typeof number === 'number' && typeof hash === 'string' ? { number, hash } : undefined;
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0].slice(0, 200);
}

function seconds(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${(ms / 1000).toFixed(1)} s`;
}
