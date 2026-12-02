import assert from 'node:assert/strict';
import { BigDecimal } from '@subsquid/big-decimal';
import { mapWithConcurrency } from '../helpers/concurrency';
import { NaraApyChartPoint, NaraSupplyChartPoint, NaraTvlChartPoint, Network } from '../model';
import {
  DailyBackfillChain,
  DailyChartDay,
  finalizeDailyChartPoints,
  groupDailyChartPoints,
  isLastBlockAtOrBefore,
} from '../services/transparency';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BASE = Date.UTC(2026, 10, 1);
const START_BLOCK = 100;
const HEAD_BLOCK = 400;
const ASSETS_FROM_BLOCK = 130; // NaraUSD+ "deployed" here: totalAssets is null before it

// One block an hour, with an uneven offset so day ends fall at different points of a block.
function blockTimestamp(height: number): number {
  return BASE + (height - START_BLOCK) * HOUR_MS + ((height * 7919) % 3_000_000);
}

function dayEnd(day: number): number {
  return BASE + (day + 1) * DAY_MS - 1;
}

// The old backfill's result: last block in [START_BLOCK, head] at or before the timestamp.
function lastBlockAtOrBefore(timestamp: number, head = HEAD_BLOCK): number {
  let best = START_BLOCK;
  for (let height = START_BLOCK; height <= head; height++) {
    if (blockTimestamp(height) <= timestamp) {
      best = height;
    }
  }
  return best;
}

function supplyAt(height: number): bigint {
  return 1_000_000n + BigInt(height) * 37n;
}

function assetsAt(height: number): bigint | null {
  return height >= ASSETS_FROM_BLOCK ? BigInt(height) * 11n : null;
}

function formatted(raw: bigint): BigDecimal {
  return BigDecimal(raw.toString()).div(BigDecimal('1000000'));
}

function point(id: string, day: number, block: number, assets: bigint | null = assetsAt(block)): NaraSupplyChartPoint {
  return new NaraSupplyChartPoint({
    id,
    network: Network.ETHEREUM,
    timestamp: BigInt(dayEnd(day)),
    block: BigInt(block),
    naraUsdSupply: supplyAt(block),
    naraUsdSupplyFormatted: formatted(supplyAt(block)),
    naraUsdPlusTotalAssets: assets,
    naraUsdPlusTotalAssetsFormatted: assets == null ? null : formatted(assets),
  });
}

// APY and TVL values are what was read at the block, so a point's block stands for its values.
function apyPoint(day: number, block: number): NaraApyChartPoint {
  return new NaraApyChartPoint({ id: `apy-${day}`, network: Network.ETHEREUM, timestamp: BigInt(dayEnd(day)), block: BigInt(block) });
}

function tvlPoint(day: number, block: number): NaraTvlChartPoint {
  return new NaraTvlChartPoint({ id: `tvl-${day}`, network: Network.ETHEREUM, chain: 'ethereum', timestamp: BigInt(dayEnd(day)), block: BigInt(block) });
}

function supplyOnly(points: NaraSupplyChartPoint[]): DailyChartDay[] {
  return groupDailyChartPoints({ supply: points, apy: [], tvl: [] });
}

type CallLog = { timestamps: number; searches: number; supplyReads: number; assetsReads: number; recaptures: [number, number][] };

// recaptureDay writes every point the day has at the block, as the daily snapshot does.
function fakeChain(head = HEAD_BLOCK, options: { supplyMissing?: boolean } = {}): { chain: DailyBackfillChain; calls: CallLog } {
  const calls: CallLog = { timestamps: 0, searches: 0, supplyReads: 0, assetsReads: 0, recaptures: [] };
  const chain: DailyBackfillChain = {
    async getBlockTimestamp(height) {
      calls.timestamps++;
      assert.ok(height <= head, `read block ${height} above head ${head}`);
      return blockTimestamp(height);
    },
    async findBlockAtOrBefore(timestamp) {
      calls.searches++;
      return lastBlockAtOrBefore(timestamp, head);
    },
    async readSupply(height) {
      calls.supplyReads++;
      if (options.supplyMissing) {
        return null;
      }
      const raw = supplyAt(height);
      return { rawSupply: raw, formattedSupply: formatted(raw) };
    },
    async readAssets(height) {
      calls.assetsReads++;
      const raw = assetsAt(height);
      return raw == null ? null : { rawAssets: raw, formattedAssets: formatted(raw) };
    },
    async recaptureDay(day, block) {
      assert.ok(block <= head, `recapture at block ${block} above head ${head}`);
      calls.recaptures.push([day.dayEnd, block]);
      if (options.supplyMissing) {
        return false;
      }
      if (day.supply) {
        Object.assign(day.supply, point(day.supply.id, 0, block), { timestamp: day.supply.timestamp });
      }
      for (const written of [day.apy, ...day.tvl]) {
        if (written) {
          written.block = BigInt(block);
        }
      }
      return true;
    },
  };
  return { chain, calls };
}

function snapshot(p: NaraSupplyChartPoint) {
  return {
    block: p.block,
    naraUsdSupply: p.naraUsdSupply,
    naraUsdSupplyFormatted: p.naraUsdSupplyFormatted.toString(),
    naraUsdPlusTotalAssets: p.naraUsdPlusTotalAssets ?? null,
    naraUsdPlusTotalAssetsFormatted: p.naraUsdPlusTotalAssetsFormatted?.toString() ?? null,
  };
}

// What the old code would store for this point: search, then read at the found block.
function expectedAfterFullRecompute(p: NaraSupplyChartPoint, head = HEAD_BLOCK) {
  const block = lastBlockAtOrBefore(Number(p.timestamp), head);
  return snapshot(point(p.id, 0, block));
}

const HEAD = { height: HEAD_BLOCK, timestamp: blockTimestamp(HEAD_BLOCK) };
const OPEN_DAY = Math.floor((HEAD.timestamp - BASE) / DAY_MS);

// Fixture: every kind of stored point the processor can leave behind.
function fixture(): { points: NaraSupplyChartPoint[]; stale: string[] } {
  const points: NaraSupplyChartPoint[] = [];
  for (let day = 1; day < OPEN_DAY; day++) {
    points.push(point(`final-${day}`, day, lastBlockAtOrBefore(dayEnd(day))));
  }
  const provisionalDay = OPEN_DAY - 1;
  points[points.length - 1] = point(`provisional-${provisionalDay}`, provisionalDay, lastBlockAtOrBefore(dayEnd(provisionalDay)) - 3);
  points[4] = point('after-day-end-5', 5, lastBlockAtOrBefore(dayEnd(5)) + 2);
  points[6] = point('assets-null-7', 7, lastBlockAtOrBefore(dayEnd(7)), null);
  points.push(point(`open-${OPEN_DAY}`, OPEN_DAY, HEAD_BLOCK - 5));
  return {
    points,
    stale: ['after-day-end-5', 'assets-null-7', `provisional-${provisionalDay}`, `open-${OPEN_DAY}`],
  };
}

describe('isLastBlockAtOrBefore', () => {
  const end = dayEnd(3);
  const last = lastBlockAtOrBefore(end);

  it('accepts the last block of the day', () => {
    assert.equal(isLastBlockAtOrBefore({
      dayEnd: end,
      block: last,
      blockTimestamp: blockTimestamp(last),
      nextBlockTimestamp: blockTimestamp(last + 1),
      startBlock: START_BLOCK,
    }), true);
  });

  it('rejects a block written before the day ended (the next block is still in the day)', () => {
    assert.equal(isLastBlockAtOrBefore({
      dayEnd: end,
      block: last - 1,
      blockTimestamp: blockTimestamp(last - 1),
      nextBlockTimestamp: blockTimestamp(last),
      startBlock: START_BLOCK,
    }), false);
  });

  it('rejects a block after the day end', () => {
    assert.equal(isLastBlockAtOrBefore({
      dayEnd: end,
      block: last + 1,
      blockTimestamp: blockTimestamp(last + 1),
      nextBlockTimestamp: blockTimestamp(last + 2),
      startBlock: START_BLOCK,
    }), false);
  });

  it('treats a block exactly at the day end as in the day, and a next block exactly at it as not after', () => {
    assert.equal(isLastBlockAtOrBefore({ dayEnd: 1000, block: 150, blockTimestamp: 1000, nextBlockTimestamp: 1001, startBlock: START_BLOCK }), true);
    assert.equal(isLastBlockAtOrBefore({ dayEnd: 1000, block: 150, blockTimestamp: 999, nextBlockTimestamp: 1000, startBlock: START_BLOCK }), false);
  });

  it('rejects a block below the start block, which the search never returns', () => {
    assert.equal(isLastBlockAtOrBefore({ dayEnd: 1000, block: START_BLOCK - 1, blockTimestamp: 900, nextBlockTimestamp: 1100, startBlock: START_BLOCK }), false);
  });
});

describe('groupDailyChartPoints', () => {
  it('puts each point under its day, days in ascending order', () => {
    const days = groupDailyChartPoints({
      supply: [point('supply-3', 3, 200), point('supply-1', 1, 150)],
      apy: [apyPoint(1, 151)],
      tvl: [tvlPoint(3, 201), tvlPoint(2, 180)],
    });

    assert.deepEqual(
      days.map((day) => [day.dayEnd, day.supply?.id ?? null, day.apy?.id ?? null, day.tvl.map((p) => p.id)]),
      [
        [dayEnd(1), 'supply-1', 'apy-1', []],
        [dayEnd(2), null, null, ['tvl-2']],
        [dayEnd(3), 'supply-3', null, ['tvl-3']],
      ]
    );
  });
});

describe('finalizeDailyChartPoints', () => {
  it('ends with every supply point equal to a full recompute, rewriting only the stale ones', async () => {
    const { points, stale } = fixture();
    const { chain, calls } = fakeChain();
    const expected = new Map(points.map((p) => [p.id, expectedAfterFullRecompute(p)]));
    const finalBefore = points.filter((p) => !stale.includes(p.id)).map((p) => p.id);
    // The fixture has the cases it claims: final points already match a full recompute.
    for (const id of finalBefore) {
      assert.deepEqual(snapshot(points.find((p) => p.id === id)!), expected.get(id), id);
    }
    for (const id of stale) {
      assert.notDeepEqual(snapshot(points.find((p) => p.id === id)!), expected.get(id), id);
    }

    const finalDays = new Set<number>();
    const { supplyUpdated, recapturedDays, stats } = await finalizeDailyChartPoints({
      days: supplyOnly(points), head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain, concurrency: 4,
    });

    for (const p of points) {
      assert.deepEqual(snapshot(p), expected.get(p.id), p.id);
    }
    const provisionalDay = OPEN_DAY - 1;
    assert.deepEqual(supplyUpdated.map((p) => p.id).sort(), ['assets-null-7', `open-${OPEN_DAY}`]);
    assert.deepEqual(recapturedDays, [dayEnd(5), dayEnd(provisionalDay)]);
    const closed = points.length - 1;
    assert.equal(stats.checked, closed);
    assert.equal(calls.timestamps, 2 * closed);
    assert.equal(calls.searches, 2, 'only the provisional and after-day-end points need a search');
    assert.equal(stats.searched, 2);
    assert.equal(calls.supplyReads, 2, 'the open day and the null totalAssets; recaptures read for themselves');
    assert.equal(calls.recaptures.length, 2);
    assert.equal(finalDays.size, closed);
  });

  it('on the next run in the same process reads only the open day', async () => {
    const { points } = fixture();
    const days = supplyOnly(points);
    const finalDays = new Set<number>();
    await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain: fakeChain().chain, concurrency: 4,
    });

    const { chain, calls } = fakeChain();
    const { supplyUpdated, recapturedDays, stats } = await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain, concurrency: 4,
    });

    assert.deepEqual(supplyUpdated.map((p) => p.id), [`open-${OPEN_DAY}`]);
    assert.deepEqual(recapturedDays, []);
    assert.equal(stats.checked, 0);
    assert.equal(calls.timestamps, 0);
    assert.equal(calls.searches, 0);
  });

  it('finalizes the day that closed since the last run', async () => {
    const { points } = fixture();
    const days = supplyOnly(points);
    const finalDays = new Set<number>();
    await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain: fakeChain().chain, concurrency: 4,
    });

    const nextHead = HEAD_BLOCK + 30;
    const { chain, calls } = fakeChain(nextHead);
    const { supplyUpdated, recapturedDays } = await finalizeDailyChartPoints({
      days,
      head: { height: nextHead, timestamp: blockTimestamp(nextHead) },
      startBlock: START_BLOCK,
      hasYieldMetrics: true,
      finalDays,
      chain,
      concurrency: 4,
    });

    const openPoint = points[points.length - 1];
    assert.deepEqual(supplyUpdated, []);
    assert.deepEqual(recapturedDays, [Number(openPoint.timestamp)]);
    assert.equal(Number(openPoint.block), lastBlockAtOrBefore(Number(openPoint.timestamp), nextHead));
    assert.ok(Number(openPoint.block) < nextHead, 'the day closed, so its block is no longer the head');
    assert.equal(calls.timestamps, 2);
  });

  it('leaves a day as stored, and unproven, when the recapture finds no token (as before)', async () => {
    const { points } = fixture();
    const target = points.find((p) => p.id.startsWith('provisional-'))!;
    const before = snapshot(target);
    const finalDays = new Set<number>();
    const { supplyUpdated } = await finalizeDailyChartPoints({
      days: supplyOnly([target]), head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays,
      chain: fakeChain(HEAD_BLOCK, { supplyMissing: true }).chain, concurrency: 1,
    });

    assert.deepEqual(supplyUpdated, []);
    assert.deepEqual(snapshot(target), before);
    assert.equal(finalDays.has(Number(target.timestamp)), false);
  });

  it('does not treat a null totalAssets as missing on a network without yield metrics', async () => {
    const { points } = fixture();
    const target = points.find((p) => p.id === 'assets-null-7')!;
    const { supplyUpdated, recapturedDays } = await finalizeDailyChartPoints({
      days: supplyOnly([target]), head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: false, finalDays: new Set(),
      chain: fakeChain().chain, concurrency: 1,
    });

    assert.deepEqual(supplyUpdated, []);
    assert.deepEqual(recapturedDays, []);
  });

  it('re-reads totalAssets on every run while it stays null before the vault existed', async () => {
    const day = 0;
    const early = point('pre-vault-0', day, lastBlockAtOrBefore(dayEnd(day)), null);
    assert.ok(Number(early.block) < ASSETS_FROM_BLOCK);
    const days = supplyOnly([early]);
    const finalDays = new Set<number>();
    await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain: fakeChain().chain, concurrency: 1,
    });

    const { chain, calls } = fakeChain();
    const { supplyUpdated } = await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain, concurrency: 1,
    });

    assert.deepEqual(supplyUpdated.map((p) => p.id), ['pre-vault-0']);
    assert.equal(calls.timestamps, 0, 'its block is already proven');
    assert.equal(calls.searches, 0);
    assert.equal(early.naraUsdPlusTotalAssets, null);
  });

  it('recaptures a day whose APY or TVL point predates the day end, at its final supply block, with no search', async () => {
    const last = lastBlockAtOrBefore(dayEnd(3));
    const supply = point('supply-3', 3, last);
    const days = groupDailyChartPoints({ supply: [supply], apy: [apyPoint(3, last - 3)], tvl: [tvlPoint(3, last - 3)] });
    const { chain, calls } = fakeChain();
    const finalDays = new Set<number>();

    const { recapturedDays, stats } = await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain, concurrency: 1,
    });

    assert.deepEqual(recapturedDays, [dayEnd(3)]);
    assert.deepEqual(calls.recaptures, [[dayEnd(3), last]]);
    assert.equal(calls.searches, 0);
    assert.equal(stats.checked, 2, 'two distinct stored blocks');
    assert.deepEqual([days[0].supply?.block, days[0].apy?.block, days[0].tvl[0].block], [BigInt(last), BigInt(last), BigInt(last)]);
    assert.equal(finalDays.has(dayEnd(3)), true);
  });

  it('searches for the last block when none of the day\'s points is on it', async () => {
    const last = lastBlockAtOrBefore(dayEnd(3));
    const days = groupDailyChartPoints({ supply: [], apy: [apyPoint(3, last - 3)], tvl: [tvlPoint(3, last - 1)] });
    const { chain, calls } = fakeChain();

    await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays: new Set(), chain, concurrency: 1,
    });

    assert.equal(calls.searches, 1);
    assert.deepEqual(calls.recaptures, [[dayEnd(3), last]]);
  });

  it('leaves a day whose points all sit on its last block alone, and remembers it', async () => {
    const last = lastBlockAtOrBefore(dayEnd(3));
    const days = groupDailyChartPoints({ supply: [point('supply-3', 3, last)], apy: [apyPoint(3, last)], tvl: [tvlPoint(3, last)] });
    const { chain, calls } = fakeChain();
    const finalDays = new Set<number>();

    const { recapturedDays, stats } = await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays, chain, concurrency: 1,
    });

    assert.deepEqual(recapturedDays, []);
    assert.deepEqual(calls.recaptures, []);
    assert.equal(stats.checked, 1);
    assert.equal(finalDays.has(dayEnd(3)), true);
  });

  it('leaves the open day\'s APY and TVL points to the head refresh', async () => {
    const days = groupDailyChartPoints({
      supply: [point(`open-${OPEN_DAY}`, OPEN_DAY, HEAD_BLOCK - 5)],
      apy: [apyPoint(OPEN_DAY, HEAD_BLOCK - 5)],
      tvl: [tvlPoint(OPEN_DAY, HEAD_BLOCK - 5)],
    });
    const { chain, calls } = fakeChain();

    const { supplyUpdated, recapturedDays } = await finalizeDailyChartPoints({
      days, head: HEAD, startBlock: START_BLOCK, hasYieldMetrics: true, finalDays: new Set(), chain, concurrency: 1,
    });

    assert.deepEqual(supplyUpdated.map((p) => [p.id, p.block]), [[`open-${OPEN_DAY}`, BigInt(HEAD_BLOCK)]]);
    assert.deepEqual(recapturedDays, []);
    assert.deepEqual([days[0].apy?.block, days[0].tvl[0].block], [BigInt(HEAD_BLOCK - 5), BigInt(HEAD_BLOCK - 5)]);
    assert.equal(calls.recaptures.length, 0);
  });
});

describe('mapWithConcurrency', () => {
  it('keeps input order and never runs more than the limit at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency([30, 5, 20, 1, 10, 2, 8], 3, async (ms, index) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, ms));
      inFlight--;
      return index * 10;
    });

    assert.deepEqual(results, [0, 10, 20, 30, 40, 50, 60]);
    assert.equal(peak, 3);
  });

  it('rejects with the first error and starts no new item after it', async () => {
    const started: number[] = [];
    await assert.rejects(
      mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item);
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (item === 1) {
          throw new Error('boom');
        }
        return item;
      }),
      /boom/
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(started.length <= 3, `started ${started.join(',')}`);
  });

  it('refuses a limit below 1', async () => {
    await assert.rejects(mapWithConcurrency([1], 0, async (x) => x), RangeError);
  });
});
