import assert from 'node:assert/strict';
import { NaraApyChartPoint, NaraSupplyChartPoint, NaraTvlChartPoint, Network, PortVault } from '../model';
import {
  FakeStore,
  blockAt,
  blockTimestamp,
  config,
  contextAt,
  dayEnd,
  seedTokens,
  vaults,
} from './support/fakeTransparencyContext';

type TransparencyModule = typeof import('../services/transparency');
type TransparencyService = TransparencyModule['transparencyService'];

const NETWORK = Network.ETHEREUM;
const NO_VAULTS = new Map<string, PortVault>();
const at = (day: number, hour: number, minute: number): number => blockAt(Date.UTC(2026, 11, day, hour, minute));

const DEC_1 = dayEnd(2026, 11, 1);
const DEC_1_LAST_BLOCK = blockAt(DEC_1);
const BEFORE_MIDNIGHT = at(1, 23, 50);

/** A processor process: the service with empty per-process state, as after a restart. */
function startProcess(): TransparencyService {
  const path = require.resolve('../services/transparency');
  delete require.cache[path];
  // require() is untyped; this names the type of the module it loads.
  const reloaded: TransparencyModule = require('../services/transparency');
  return reloaded.transparencyService;
}

/**
 * One head batch, calling the service in the order of the batch handler (src/common/parser/logs.ts).
 * `batchVaults` is what the batch's own logs put in portVaults; the stored vaults are added before
 * the daily backfill, as updateAllVaultTvl does.
 */
async function headBatch(service: TransparencyService, store: FakeStore, head: number, batchVaults: Map<string, PortVault>): Promise<void> {
  const ctx = contextAt(store, NETWORK, head);
  const blockTime = blockTimestamp(head);
  let maps = {
    naraSupplyChartPoints: new Map<string, NaraSupplyChartPoint>(),
    naraTvlChartPoints: new Map<string, NaraTvlChartPoint>(),
    naraApyChartPoints: new Map<string, NaraApyChartPoint>(),
  };
  maps = await service.refreshLatestNaraSnapshotsIfDue({ ctx, config, blockHeight: head, blockTimestamp: blockTime, portVaults: batchVaults, ...maps });
  maps = await service.backfillMissingDailySnapshots({ ctx, config, blockTimestamp: blockTime, portVaults: batchVaults, ...maps });
  maps = await service.backfillNaraDailyChartPoints({ ctx, config, portVaults: vaults(NETWORK), ...maps });
  maps.naraApyChartPoints = await service.backfillNaraApyChartPoints({ ctx, config, naraApyChartPoints: maps.naraApyChartPoints });
  store.upsert([...maps.naraSupplyChartPoints.values(), ...maps.naraTvlChartPoints.values(), ...maps.naraApyChartPoints.values()]);
}

/**
 * Nov 29 to Dec 1 of a process that caught up at Dec 1 10:00 and last refreshed the open day at
 * 23:50. By default the 23:50 batch's logs touched the vault, so Dec 1 has supply, APY and TVL
 * points at 23:50; with no vault logs it has no TVL point.
 */
async function historyUntilBeforeMidnight(
  vaultLogsAt2350: Map<string, PortVault> = vaults(NETWORK)
): Promise<{ store: FakeStore; service: TransparencyService }> {
  const store = new FakeStore();
  seedTokens(store, NETWORK);
  const service = startProcess();
  await headBatch(service, store, at(1, 10, 0), NO_VAULTS);
  await headBatch(service, store, BEFORE_MIDNIGHT, vaultLogsAt2350);
  return { store, service };
}

const supplyId = (timestamp: number) => `${NETWORK}-${timestamp}`;
const tvlId = (timestamp: number) => `${NETWORK}-ethereum-${timestamp}`;

function dec1Blocks(store: FakeStore): { supply?: bigint; apy?: bigint; tvl?: bigint } {
  return {
    supply: store.get(NaraSupplyChartPoint, supplyId(DEC_1))?.block,
    apy: store.get(NaraApyChartPoint, supplyId(DEC_1))?.block,
    tvl: store.get(NaraTvlChartPoint, tvlId(DEC_1))?.block,
  };
}

function byTimestamp<T extends { timestamp: bigint }>(points: T[]): T[] {
  return [...points].sort((left, right) => Number(left.timestamp - right.timestamp));
}

describe('daily chart points across midnight UTC', () => {
  it('starts from Dec 1 points written at 23:50, before the day ended', async () => {
    const { store } = await historyUntilBeforeMidnight();
    const block = BigInt(BEFORE_MIDNIGHT);
    assert.deepEqual(dec1Blocks(store), { supply: block, apy: block, tvl: block });
  });

  it('a process restarted after midnight ends Dec 1 supply, APY and TVL at the day\'s last block', async () => {
    const { store } = await historyUntilBeforeMidnight();

    await headBatch(startProcess(), store, at(2, 0, 30), NO_VAULTS);

    const last = BigInt(DEC_1_LAST_BLOCK);
    assert.deepEqual(dec1Blocks(store), { supply: last, apy: last, tvl: last });
    assert.equal(store.get(NaraApyChartPoint, supplyId(DEC_1))?.updatedAt, BigInt(blockTimestamp(DEC_1_LAST_BLOCK)));
  });

  it('a restarted process leaves the same supply and APY chart as one that ran across midnight', async () => {
    const running = await historyUntilBeforeMidnight();
    await headBatch(running.service, running.store, at(2, 0, 30), NO_VAULTS);
    const restarted = await historyUntilBeforeMidnight();
    await headBatch(startProcess(), restarted.store, at(2, 0, 30), NO_VAULTS);

    // The process that ran across midnight finalizes Dec 1 supply and APY on its first batch after it.
    assert.equal(running.store.get(NaraApyChartPoint, supplyId(DEC_1))?.block, BigInt(DEC_1_LAST_BLOCK));
    assert.deepEqual(byTimestamp(restarted.store.all(NaraSupplyChartPoint)), byTimestamp(running.store.all(NaraSupplyChartPoint)));
    // Includes Dec 2's 7/14/30-day averages, which count Dec 1's final APR.
    assert.deepEqual(byTimestamp(restarted.store.all(NaraApyChartPoint)), byTimestamp(running.store.all(NaraApyChartPoint)));
  });

  it('rewrites the Dec 1 TVL point with the value at the day\'s last block', async () => {
    const { store } = await historyUntilBeforeMidnight();
    const atBeforeMidnight = store.get(NaraTvlChartPoint, tvlId(DEC_1))?.tvlUsd;

    await headBatch(startProcess(), store, at(2, 0, 30), NO_VAULTS);

    // The value captured at the last block on its own, from a store with nothing else in it.
    const reference = new FakeStore();
    seedTokens(reference, NETWORK);
    const captured = await startProcess().captureDailySnapshotsForBlock({
      ctx: contextAt(reference, NETWORK, DEC_1_LAST_BLOCK),
      config,
      blockHeight: DEC_1_LAST_BLOCK,
      blockTimestamp: blockTimestamp(DEC_1_LAST_BLOCK),
      portVaults: vaults(NETWORK),
      naraSupplyChartPoints: new Map(),
      naraTvlChartPoints: new Map(),
      naraApyChartPoints: new Map(),
    });
    const expected = captured.naraTvlChartPoints.get(tvlId(DEC_1))?.tvlUsd;
    assert.notEqual(expected, atBeforeMidnight, 'the vault value changes between 23:50 and the day end');
    assert.equal(store.get(NaraTvlChartPoint, tvlId(DEC_1))?.tvlUsd, expected);
    assert.deepEqual(store.all(NaraTvlChartPoint).map((p) => p.id), [tvlId(DEC_1)]);
  });

  it('creates no TVL point for a day that had none, like a process that ran across midnight', async () => {
    const running = await historyUntilBeforeMidnight(NO_VAULTS);
    await headBatch(running.service, running.store, at(2, 0, 30), NO_VAULTS);
    const restarted = await historyUntilBeforeMidnight(NO_VAULTS);
    await headBatch(startProcess(), restarted.store, at(2, 0, 30), NO_VAULTS);

    assert.equal(restarted.store.get(NaraApyChartPoint, supplyId(DEC_1))?.block, BigInt(DEC_1_LAST_BLOCK));
    assert.deepEqual(running.store.all(NaraTvlChartPoint), []);
    assert.deepEqual(restarted.store.all(NaraTvlChartPoint), []);
  });

  it('a process that ran across midnight finalizes the Dec 1 TVL point at its next daily backfill', async () => {
    const { store, service } = await historyUntilBeforeMidnight();
    await headBatch(service, store, at(2, 0, 30), NO_VAULTS);

    // 24 h after the first daily backfill (Dec 1 10:00).
    await headBatch(service, store, at(2, 10, 1), NO_VAULTS);

    const last = BigInt(DEC_1_LAST_BLOCK);
    assert.deepEqual(dec1Blocks(store), { supply: last, apy: last, tvl: last });
  });
});
