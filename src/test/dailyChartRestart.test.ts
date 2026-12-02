import assert from 'node:assert/strict';
import { NaraApyChartPoint, NaraSupplyChartPoint, NaraTvlChartPoint, Network, PortVault } from '../model';
import { FakeStore, blockAt, blockTimestamp, config, contextAt, dayEnd, seedTokens } from './support/fakeTransparencyContext';

type TransparencyModule = typeof import('../services/transparency');
type TransparencyService = TransparencyModule['transparencyService'];

const NETWORK = Network.ETHEREUM;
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

/** One head batch, calling the service in the order of the batch handler (src/common/parser/logs.ts). */
async function headBatch(service: TransparencyService, store: FakeStore, head: number): Promise<void> {
  const ctx = contextAt(store, NETWORK, head);
  const blockTime = blockTimestamp(head);
  const portVaults = new Map<string, PortVault>();
  let maps = {
    naraSupplyChartPoints: new Map<string, NaraSupplyChartPoint>(),
    naraTvlChartPoints: new Map<string, NaraTvlChartPoint>(),
    naraApyChartPoints: new Map<string, NaraApyChartPoint>(),
  };
  maps = await service.refreshLatestNaraSnapshotsIfDue({ ctx, config, blockHeight: head, blockTimestamp: blockTime, portVaults, ...maps });
  maps = await service.backfillMissingDailySnapshots({ ctx, config, blockTimestamp: blockTime, portVaults, ...maps });
  ({ naraSupplyChartPoints: maps.naraSupplyChartPoints, naraApyChartPoints: maps.naraApyChartPoints } =
    await service.backfillNaraDailyChartPoints({ ctx, config, ...maps }));
  maps.naraApyChartPoints = await service.backfillNaraApyChartPoints({ ctx, config, naraApyChartPoints: maps.naraApyChartPoints });
  store.upsert([...maps.naraSupplyChartPoints.values(), ...maps.naraApyChartPoints.values()]);
}

/** Nov 29 to Dec 1 of a process that caught up at Dec 1 10:00 and last refreshed the open day at 23:50. */
async function historyUntilBeforeMidnight(): Promise<{ store: FakeStore; service: TransparencyService }> {
  const store = new FakeStore();
  seedTokens(store, NETWORK);
  const service = startProcess();
  await headBatch(service, store, at(1, 10, 0));
  await headBatch(service, store, BEFORE_MIDNIGHT);
  return { store, service };
}

const pointId = (timestamp: number) => `${NETWORK}-${timestamp}`;

function dec1Blocks(store: FakeStore): { supply?: bigint; apy?: bigint } {
  return {
    supply: store.get(NaraSupplyChartPoint, pointId(DEC_1))?.block,
    apy: store.get(NaraApyChartPoint, pointId(DEC_1))?.block,
  };
}

function byTimestamp<T extends { timestamp: bigint }>(points: T[]): T[] {
  return [...points].sort((left, right) => Number(left.timestamp - right.timestamp));
}

function closedDays(store: FakeStore, before: number) {
  return {
    supply: byTimestamp(store.all(NaraSupplyChartPoint)).filter((p) => Number(p.timestamp) < before),
    apy: byTimestamp(store.all(NaraApyChartPoint)).filter((p) => Number(p.timestamp) < before),
  };
}

describe('daily chart points across midnight UTC', () => {
  it('starts from Dec 1 points written at 23:50, before the day ended', async () => {
    const { store } = await historyUntilBeforeMidnight();
    const block = BigInt(BEFORE_MIDNIGHT);
    assert.deepEqual(dec1Blocks(store), { supply: block, apy: block });
  });

  it('a process restarted after midnight ends Dec 1 supply and APY at the day\'s last block', async () => {
    const { store } = await historyUntilBeforeMidnight();

    await headBatch(startProcess(), store, at(2, 0, 30));

    const last = BigInt(DEC_1_LAST_BLOCK);
    assert.deepEqual(dec1Blocks(store), { supply: last, apy: last });
    assert.equal(store.get(NaraApyChartPoint, pointId(DEC_1))?.updatedAt, BigInt(blockTimestamp(DEC_1_LAST_BLOCK)));
  });

  it('a restarted process leaves the same supply and APY chart as one that ran across midnight', async () => {
    const running = await historyUntilBeforeMidnight();
    await headBatch(running.service, running.store, at(2, 0, 30));
    const restarted = await historyUntilBeforeMidnight();
    await headBatch(startProcess(), restarted.store, at(2, 0, 30));

    // The process that ran across midnight finalizes Dec 1 on its first batch after it.
    assert.equal(running.store.get(NaraApyChartPoint, pointId(DEC_1))?.block, BigInt(DEC_1_LAST_BLOCK));
    assert.deepEqual(byTimestamp(restarted.store.all(NaraSupplyChartPoint)), byTimestamp(running.store.all(NaraSupplyChartPoint)));
    // Includes Dec 2's 7/14/30-day averages, which count Dec 1's final APR.
    assert.deepEqual(byTimestamp(restarted.store.all(NaraApyChartPoint)), byTimestamp(running.store.all(NaraApyChartPoint)));
  });

  it('a second restart, with every closed day final, changes no closed day', async () => {
    const { store } = await historyUntilBeforeMidnight();
    await headBatch(startProcess(), store, at(2, 0, 30));
    const DEC_2_START = DEC_1 + 1;
    const before = closedDays(store, DEC_2_START);

    await headBatch(startProcess(), store, at(2, 1, 0));

    assert.deepEqual(closedDays(store, DEC_2_START), before);
    assert.equal(before.apy.length, 3, 'Nov 29, Nov 30 and Dec 1');
  });
});
