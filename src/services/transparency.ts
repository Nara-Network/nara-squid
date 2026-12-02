import { BigDecimal } from '@subsquid/big-decimal';
import { normalizeDecimals } from '../helpers/common';
import { mapWithConcurrency } from '../helpers/concurrency';
import { ProcessorContext } from '../common/dataSet';
import { Config } from '../common/types';
import {
  NaraApyChartPoint,
  NaraSupplyChartPoint,
  NaraTvlChartPoint,
  Network,
  PortVault,
} from '../model';
import { naraService, START_APY_CALC_DATE } from './nara';
import { portService } from './port';
import { Between, MoreThanOrEqual } from 'typeorm';

const LATEST_APY_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const DAILY_BACKFILL_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Days checked or recaptured at once by the daily chart backfill. Each check is two header
// reads per distinct stored block; the RPC client rate-limits and batches the calls underneath.
const DAILY_BACKFILL_CONCURRENCY = 8;

// APR statistics are daily snapshots of the NaraUSD+ vesting distribution.
// `apr` is the point-in-time vesting run-rate APR, while `apy7d/14d/30d` are
// rolling averages of those daily APR snapshots.
const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_DAILY_BACKFILL_AT = new Map<string, number>();
const LAST_LATEST_SUPPLY_REFRESH_AT = new Map<string, number>();
const LAST_APY_BACKFILL_AT = new Map<string, number>();
// Per network: day ends whose supply, APY and TVL points this process has proven final.
const FINAL_DAY_ENDS = new Map<string, Set<number>>();
const NEXT_DAILY_SNAPSHOT_TIMESTAMP_BY_NETWORK = new Map<string, DailySnapshotCursor>();

type BlockAtTimestamp = {
  height: number;
  timestamp: number;
};

type DailySnapshotCursor = {
  nextTimestamp: number;
  verifiedThrough: number;
};

function getDayEndTimestamp(timestampMs: number): number {
  const date = new Date(timestampMs);
  date.setUTCHours(23, 59, 59, 999);
  return date.getTime();
}

function getDailyPointId(network: Network, timestampMs: number): string {
  return `${network}-${timestampMs}`;
}

function normalizeNetworkSlug(network: Network): string {
  switch (network) {
    case Network.ETHEREUM:
      return 'ethereum';
    case Network.ETHEREUM_SEPOLIA:
      return 'ethereum-sepolia';
    default:
      return String(network).toLowerCase().replace(/_/g, '-');
  }
}

function shouldCaptureDailySnapshot(currentTimestamp: number, nextTimestamp?: number): boolean {
  if (nextTimestamp == null) {
    return false;
  }

  return getDayEndTimestamp(currentTimestamp) !== getDayEndTimestamp(nextTimestamp);
}

function shouldBackfillNaraDailyChartPoints(
  ctx: ProcessorContext,
  blockTimestamp: number
): boolean {
  // Kill switch: NARA_SKIP_CHART_BACKFILL=true skips the daily and legacy APY chart backfills.
  if (process.env.NARA_SKIP_CHART_BACKFILL === 'true') {
    return false;
  }
  if (!ctx.isHead || ctx.blocks.length !== 1) {
    return false;
  }

  const lastBackfillAt = LAST_DAILY_BACKFILL_AT.get(ctx.syncedNetwork) ?? 0;
  if (lastBackfillAt === 0) {
    return true;
  }

  return (blockTimestamp - lastBackfillAt) >= DAILY_BACKFILL_INTERVAL_MS;
}

async function getBlockAtOrBeforeTimestamp(
  ctx: ProcessorContext,
  startBlock: number,
  targetTimestamp: number
): Promise<BlockAtTimestamp> {
  let low = startBlock;
  let high = ctx.blocks[ctx.blocks.length - 1].header.height;
  let bestMatch: BlockAtTimestamp = {
    height: startBlock,
    timestamp: ctx.blocks[0].header.timestamp,
  };

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const block = await ctx._chain.client.call('eth_getBlockByNumber', [
      `0x${mid.toString(16)}`,
      false,
    ]) as { timestamp: string } | null;

    if (!block?.timestamp) {
      throw new Error(`[NARA] Failed to fetch block ${mid} while resolving snapshot timestamp`);
    }

    const blockTimestamp = parseInt(block.timestamp, 16) * 1000;
    if (blockTimestamp <= targetTimestamp) {
      bestMatch = {
        height: mid,
        timestamp: blockTimestamp,
      };
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return bestMatch;
}

async function getBlockTimestamp(ctx: ProcessorContext, blockHeight: number): Promise<number> {
  const block = await ctx._chain.client.call('eth_getBlockByNumber', [
    `0x${blockHeight.toString(16)}`,
    false,
  ]) as { timestamp: string } | null;

  if (!block?.timestamp) {
    throw new Error(`[NARA] Failed to fetch block ${blockHeight} timestamp`);
  }

  return parseInt(block.timestamp, 16) * 1000;
}

function hasVestingDistributionSnapshot(point: NaraApyChartPoint): boolean {
  return (
    point.naraUsdSupply > 0n &&
    point.naraUsdPlusTotalAssets > 0n &&
    point.naraUsdPlusLastDistributionAt > 0n &&
    point.naraUsdPlusVestingPeriod > 0n
  );
}

function calculateAverageAprForWindow(
  points: NaraApyChartPoint[],
  currentTimestamp: number,
  windowDays: number
): bigint | null {
  const windowStart = Math.max(
    currentTimestamp - ((windowDays - 1) * DAY_MS),
    START_APY_CALC_DATE
  );
  const aprValues = points
    .filter((point) => {
      const timestamp = Number(point.timestamp);
      return timestamp >= windowStart && timestamp <= currentTimestamp;
    })
    .filter(hasVestingDistributionSnapshot)
    .map((point) => point.apr);

  if (aprValues.length === 0) {
    return null;
  }

  const sum = aprValues.reduce((total, apr) => total + apr, 0n);
  return sum / BigInt(aprValues.length);
}

async function calculateRollingVestingAprAverages(params: {
  ctx: ProcessorContext;
  currentPoint: NaraApyChartPoint;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<{
  apy7d: bigint | null;
  apy14d: bigint | null;
  apy30d: bigint | null;
}> {
  const { ctx, currentPoint, naraApyChartPoints } = params;
  const currentTimestamp = Number(currentPoint.timestamp);
  const earliestWindowStart = Math.max(
    currentTimestamp - ((30 - 1) * DAY_MS),
    START_APY_CALC_DATE
  );

  const dbPoints = await ctx.store.find(NaraApyChartPoint, {
    where: {
      network: ctx.syncedNetwork,
      timestamp: Between(BigInt(earliestWindowStart), BigInt(currentTimestamp)),
    },
    order: { timestamp: 'ASC' },
  });

  const pointsById = new Map<string, NaraApyChartPoint>();
  for (const point of dbPoints) {
    pointsById.set(point.id, point);
  }
  for (const point of naraApyChartPoints.values()) {
    const timestamp = Number(point.timestamp);
    if (
      point.network === ctx.syncedNetwork &&
      timestamp >= earliestWindowStart &&
      timestamp <= currentTimestamp
    ) {
      pointsById.set(point.id, point);
    }
  }
  pointsById.set(currentPoint.id, currentPoint);

  const points = Array.from(pointsById.values());

  return {
    apy7d: calculateAverageAprForWindow(points, currentTimestamp, 7),
    apy14d: calculateAverageAprForWindow(points, currentTimestamp, 14),
    apy30d: calculateAverageAprForWindow(points, currentTimestamp, 30),
  };
}

export function findFirstMissingDailySnapshotTimestamp(params: {
  startTimestamp: number;
  lastCompleteDayEnd: number;
  existingTimestamps: Iterable<number>;
}): number {
  const { startTimestamp, lastCompleteDayEnd, existingTimestamps } = params;
  if (startTimestamp > lastCompleteDayEnd) {
    return lastCompleteDayEnd + DAY_MS;
  }

  const existingTimestampSet = new Set(existingTimestamps);
  for (
    let timestamp = startTimestamp;
    timestamp <= lastCompleteDayEnd;
    timestamp += DAY_MS
  ) {
    if (!existingTimestampSet.has(timestamp)) {
      return timestamp;
    }
  }

  return lastCompleteDayEnd + DAY_MS;
}

async function getNextMissingDailySnapshotTimestamp(params: {
  ctx: ProcessorContext;
  config: Config;
  lastCompleteDayEnd: number;
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
}): Promise<number> {
  const { ctx, config, lastCompleteDayEnd, naraSupplyChartPoints } = params;
  const startBlockTimestamp = await getBlockTimestamp(ctx, config.startBlock);
  const startTimestamp = getDayEndTimestamp(startBlockTimestamp);
  const existingTimestamps = new Set<number>();

  for (const point of naraSupplyChartPoints.values()) {
    const timestamp = Number(point.timestamp);
    if (
      point.network === ctx.syncedNetwork &&
      timestamp >= startTimestamp &&
      timestamp <= lastCompleteDayEnd
    ) {
      existingTimestamps.add(timestamp);
    }
  }

  const dbPoints = await ctx.store.find(NaraSupplyChartPoint, {
    where: {
      network: ctx.syncedNetwork,
      timestamp: Between(BigInt(startTimestamp), BigInt(lastCompleteDayEnd)),
    },
    order: { timestamp: 'ASC' },
  });

  for (const point of dbPoints) {
    existingTimestamps.add(Number(point.timestamp));
  }

  return findFirstMissingDailySnapshotTimestamp({
    startTimestamp,
    lastCompleteDayEnd,
    existingTimestamps,
  });
}

async function recalculateRollingVestingAprAveragesFromTimestamp(params: {
  ctx: ProcessorContext;
  startTimestamp: number;
  /** Last point to recalculate; defaults to the 30-day window that starts at startTimestamp. */
  endTimestamp?: number;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<Map<string, NaraApyChartPoint>> {
  const { ctx, startTimestamp, naraApyChartPoints } = params;
  const latestAffectedTimestamp = params.endTimestamp ?? startTimestamp + ((30 - 1) * DAY_MS);
  const dbPoints = await ctx.store.find(NaraApyChartPoint, {
    where: {
      network: ctx.syncedNetwork,
      timestamp: Between(BigInt(startTimestamp), BigInt(latestAffectedTimestamp)),
    },
    order: { timestamp: 'ASC' },
  });

  const pointsById = new Map<string, NaraApyChartPoint>();
  for (const point of dbPoints) {
    pointsById.set(point.id, point);
  }
  for (const point of naraApyChartPoints.values()) {
    const timestamp = Number(point.timestamp);
    if (
      point.network === ctx.syncedNetwork &&
      timestamp >= startTimestamp &&
      timestamp <= latestAffectedTimestamp
    ) {
      pointsById.set(point.id, point);
    }
  }

  const points = Array.from(pointsById.values())
    .sort((left, right) => Number(left.timestamp) - Number(right.timestamp));

  for (const point of points) {
    const { apy7d, apy14d, apy30d } = await calculateRollingVestingAprAverages({
      ctx,
      currentPoint: point,
      naraApyChartPoints,
    });

    point.apy7d = apy7d ?? 0n;
    point.apy14d = apy14d ?? 0n;
    point.apy30d = apy30d ?? 0n;
    naraApyChartPoints.set(point.id, point);
  }

  return naraApyChartPoints;
}

async function backfillMissingDailySnapshots(params: {
  ctx: ProcessorContext;
  config: Config;
  blockTimestamp: number;
  portVaults: Map<string, PortVault>;
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<{
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}> {
  let {
    ctx,
    config,
    blockTimestamp,
    portVaults,
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  } = params;

  const lastCompleteDayEnd = getDayEndTimestamp(blockTimestamp) - DAY_MS;
  const cacheKey = ctx.syncedNetwork;
  const cachedCursor = NEXT_DAILY_SNAPSHOT_TIMESTAMP_BY_NETWORK.get(cacheKey);
  let nextSnapshotTimestamp: number;

  if (cachedCursor && cachedCursor.verifiedThrough >= lastCompleteDayEnd) {
    nextSnapshotTimestamp = cachedCursor.nextTimestamp;
  } else if (cachedCursor && cachedCursor.nextTimestamp <= lastCompleteDayEnd) {
    nextSnapshotTimestamp = cachedCursor.nextTimestamp;
  } else {
    nextSnapshotTimestamp = await getNextMissingDailySnapshotTimestamp({
      ctx,
      config,
      lastCompleteDayEnd,
      naraSupplyChartPoints,
    });
  }

  let earliestBackfilledApyTimestamp: number | null = null;

  while (nextSnapshotTimestamp <= lastCompleteDayEnd) {
    const snapshotBlock = await getBlockAtOrBeforeTimestamp(
      ctx,
      config.startBlock,
      nextSnapshotTimestamp
    );

    ; ({
      naraSupplyChartPoints,
      naraTvlChartPoints,
      naraApyChartPoints,
    } = await captureDailySnapshotsForBlock({
      ctx,
      config,
      blockHeight: snapshotBlock.height,
      blockTimestamp: snapshotBlock.timestamp,
      portVaults,
      naraSupplyChartPoints,
      naraTvlChartPoints,
      naraApyChartPoints,
    }));

    if (naraService.hasNaraYieldMetrics(ctx.syncedNetwork)) {
      const snapshotTimestamp = getDayEndTimestamp(snapshotBlock.timestamp);
      earliestBackfilledApyTimestamp = Math.min(
        earliestBackfilledApyTimestamp ?? snapshotTimestamp,
        snapshotTimestamp
      );
    }

    nextSnapshotTimestamp += DAY_MS;
  }

  if (earliestBackfilledApyTimestamp != null) {
    naraApyChartPoints = await recalculateRollingVestingAprAveragesFromTimestamp({
      ctx,
      startTimestamp: earliestBackfilledApyTimestamp,
      naraApyChartPoints,
    });
  }

  NEXT_DAILY_SNAPSHOT_TIMESTAMP_BY_NETWORK.set(cacheKey, {
    nextTimestamp: nextSnapshotTimestamp,
    verifiedThrough: lastCompleteDayEnd,
  });

  return {
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  };
}

async function buildNaraApyChartPoint(params: {
  ctx: ProcessorContext;
  blockHeight: number;
  blockTimestamp: number;
  naraUsdSupply?: bigint;
  naraUsdPlusTotalAssets?: bigint;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<NaraApyChartPoint> {
  const {
    ctx,
    blockHeight,
    blockTimestamp,
    naraUsdSupply: suppliedNaraUsdSupply,
    naraUsdPlusTotalAssets: suppliedNaraUsdPlusTotalAssets,
    naraApyChartPoints,
  } = params;

  const snapshotTimestamp = getDayEndTimestamp(blockTimestamp);

  if (snapshotTimestamp < START_APY_CALC_DATE) {
    return new NaraApyChartPoint({
      id: getDailyPointId(ctx.syncedNetwork, snapshotTimestamp),
      network: ctx.syncedNetwork,
      timestamp: BigInt(snapshotTimestamp),
      block: BigInt(blockHeight),
      updatedAt: BigInt(blockTimestamp),
      exchangeRate: 0n,
      naraUsdSupply: suppliedNaraUsdSupply ?? 0n,
      naraUsdPlusTotalAssets: suppliedNaraUsdPlusTotalAssets ?? 0n,
      naraUsdPlusVestingAmount: 0n,
      naraUsdPlusLastDistributionAt: 0n,
      naraUsdPlusVestingPeriod: 0n,
      apr: 0n,
      apy7d: 0n,
      apy14d: 0n,
      apy30d: 0n,
    });
  }

  const [naraUsdSupply, naraUsdPlusTotalAssets, vestingDistribution] = await Promise.all([
    suppliedNaraUsdSupply != null
      ? Promise.resolve(suppliedNaraUsdSupply)
      : naraService.getNaraUsdTotalSupplyAtBlock(ctx, blockHeight)
          .then((supply) => supply?.rawSupply ?? 0n),
    suppliedNaraUsdPlusTotalAssets != null
      ? Promise.resolve(suppliedNaraUsdPlusTotalAssets)
      : naraService.getNaraUsdPlusTotalAssetsAtBlock(ctx, blockHeight)
          .then((assets) => assets?.rawAssets ?? 0n),
    naraService.getNaraUsdPlusVestingDistributionAtBlock(ctx, blockHeight),
  ]);

  const apr = vestingDistribution
    ? naraService.calculateVestingDistributionApr({
        naraUsdSupply,
        naraUsdPlusTotalAssets,
        naraUsdPlusVestingAmount: vestingDistribution.vestingAmount,
        naraUsdPlusLastDistributionAt: vestingDistribution.lastDistributionAt,
        naraUsdPlusVestingPeriod: vestingDistribution.vestingPeriod,
        blockTimestamp,
      })
    : null;

  const point = new NaraApyChartPoint({
    id: getDailyPointId(ctx.syncedNetwork, snapshotTimestamp),
    network: ctx.syncedNetwork,
    timestamp: BigInt(snapshotTimestamp),
    block: BigInt(blockHeight),
    updatedAt: BigInt(blockTimestamp),
    exchangeRate: 0n,
    naraUsdSupply,
    naraUsdPlusTotalAssets,
    naraUsdPlusVestingAmount: vestingDistribution?.vestingAmount ?? 0n,
    naraUsdPlusLastDistributionAt: vestingDistribution?.lastDistributionAt ?? 0n,
    naraUsdPlusVestingPeriod: vestingDistribution?.vestingPeriod ?? 0n,
    apr: apr ?? 0n,
    apy7d: 0n,
    apy14d: 0n,
    apy30d: 0n,
  });

  const { apy7d, apy14d, apy30d } = await calculateRollingVestingAprAverages({
    ctx,
    currentPoint: point,
    naraApyChartPoints,
  });

  point.apy7d = apy7d ?? 0n;
  point.apy14d = apy14d ?? 0n;
  point.apy30d = apy30d ?? 0n;

  return point;
}

async function captureDailySnapshotsForBlock(params: {
  ctx: ProcessorContext;
  config: Config;
  blockHeight: number;
  blockTimestamp: number;
  /** The last block at or before the snapshot's day end, when the caller already proved it. */
  dayEndBlock?: number;
  portVaults: Map<string, PortVault>;
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<{
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}> {
  const {
    ctx,
    config,
    blockHeight,
    blockTimestamp,
    dayEndBlock,
    portVaults,
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  } = params;

  const snapshotTimestamp = getDayEndTimestamp(blockTimestamp);
  const supplySnapshotBlock = dayEndBlock != null
    ? { height: dayEndBlock }
    : await getBlockAtOrBeforeTimestamp(ctx, config.startBlock, snapshotTimestamp);

  const [naraUsdSupply, naraUsdPlusAssets] = await Promise.all([
    naraService.getNaraUsdTotalSupplyAtBlock(
      ctx,
      supplySnapshotBlock.height
    ),
    naraService.getNaraUsdPlusTotalAssetsAtBlock(
      ctx,
      supplySnapshotBlock.height
    ),
  ]);

  if (naraUsdSupply) {
    const supplyPointId = getDailyPointId(ctx.syncedNetwork, snapshotTimestamp);
    naraSupplyChartPoints.set(
      supplyPointId,
      new NaraSupplyChartPoint({
        id: supplyPointId,
        network: ctx.syncedNetwork,
        timestamp: BigInt(snapshotTimestamp),
        block: BigInt(supplySnapshotBlock.height),
        naraUsdSupply: naraUsdSupply.rawSupply,
        naraUsdSupplyFormatted: naraUsdSupply.formattedSupply,
        naraUsdPlusTotalAssets: naraUsdPlusAssets?.rawAssets ?? null,
        naraUsdPlusTotalAssetsFormatted: naraUsdPlusAssets?.formattedAssets ?? null,
      })
    );
  }

  const block = BigInt(blockHeight);

  const activeVaultConfigs = (config.Port?.Vaults ?? []).filter(
    (vault) => vault.block <= blockHeight
  );
  const activeVaultAddresses = new Set(
    activeVaultConfigs.map((vault) => vault.address.toLowerCase())
  );
  const tvlByChain = new Map<string, bigint>();

  for (const portVault of portVaults.values()) {
    if (!activeVaultAddresses.has(portVault.address.toLowerCase())) {
      continue;
    }

    const currentTvlRaw = await portService.calculateVaultTvlAtBlock(ctx, portVault, blockHeight);
    const currentTvl18 = normalizeDecimals(currentTvlRaw, Number(portVault.baseToken.decimals), 18);
    const chain = normalizeNetworkSlug(portVault.network);

    tvlByChain.set(chain, (tvlByChain.get(chain) ?? 0n) + currentTvl18);
  }

  for (const [chain, tvlUsd] of tvlByChain.entries()) {
    const tvlPointId = `${ctx.syncedNetwork}-${chain}-${snapshotTimestamp}`;
    naraTvlChartPoints.set(
      tvlPointId,
      new NaraTvlChartPoint({
        id: tvlPointId,
        network: ctx.syncedNetwork,
        chain,
        timestamp: BigInt(snapshotTimestamp),
        block,
        tvlUsd,
      })
    );
  }

  if (naraService.hasNaraYieldMetrics(ctx.syncedNetwork)) {
    const apyPoint = await buildNaraApyChartPoint({
      ctx,
      blockHeight,
      blockTimestamp,
      naraUsdSupply: naraUsdSupply?.rawSupply,
      naraUsdPlusTotalAssets: naraUsdPlusAssets?.rawAssets ?? undefined,
      naraApyChartPoints,
    });
    naraApyChartPoints.set(apyPoint.id, apyPoint);
  }

  return {
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  };
}

async function refreshLatestNaraSnapshotsIfDue(params: {
  ctx: ProcessorContext;
  config: Config;
  blockHeight: number;
  blockTimestamp: number;
  portVaults: Map<string, PortVault>;
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<{
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}> {
  const {
    ctx,
    config,
    blockHeight,
    blockTimestamp,
    portVaults,
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  } = params;

  const snapshotTimestamp = getDayEndTimestamp(blockTimestamp);
  if (!naraService.hasNaraYieldMetrics(ctx.syncedNetwork)) {
    const lastSupplyRefreshAt = LAST_LATEST_SUPPLY_REFRESH_AT.get(ctx.syncedNetwork) ?? 0;
    if (lastSupplyRefreshAt > 0 && blockTimestamp - lastSupplyRefreshAt < LATEST_APY_REFRESH_INTERVAL_MS) {
      return {
        naraSupplyChartPoints,
        naraTvlChartPoints,
        naraApyChartPoints,
      };
    }

    LAST_LATEST_SUPPLY_REFRESH_AT.set(ctx.syncedNetwork, blockTimestamp);
    return captureDailySnapshotsForBlock({
      ctx,
      config,
      blockHeight,
      blockTimestamp,
      portVaults,
      naraSupplyChartPoints,
      naraTvlChartPoints,
      naraApyChartPoints,
    });
  }

  const pointId = getDailyPointId(ctx.syncedNetwork, snapshotTimestamp);
  const existingPoint = naraApyChartPoints.get(pointId) ?? await ctx.store.findOne(NaraApyChartPoint, {
    where: { id: pointId },
  });

  if (
    existingPoint &&
    (blockTimestamp - Number(existingPoint.updatedAt)) < LATEST_APY_REFRESH_INTERVAL_MS
  ) {
    return {
      naraSupplyChartPoints,
      naraTvlChartPoints,
      naraApyChartPoints,
    };
  }

  return captureDailySnapshotsForBlock({
    ctx,
    config,
    blockHeight,
    blockTimestamp,
    portVaults,
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  });
}

type SupplyReading = { rawSupply: bigint; formattedSupply: BigDecimal };
type AssetsReading = { rawAssets: bigint; formattedAssets: BigDecimal };
type ChainHead = { height: number; timestamp: number };

/** One UTC day's stored chart points; `dayEnd` is the day's 23:59:59.999 timestamp. */
export type DailyChartDay = {
  dayEnd: number;
  supply: NaraSupplyChartPoint | null;
  apy: NaraApyChartPoint | null;
  tvl: NaraTvlChartPoint[];
};

/** Chain reads and writes the daily chart backfill needs; the processor wires them to RPC. */
export type DailyBackfillChain = {
  getBlockTimestamp(height: number): Promise<number>;
  /** Same as getBlockAtOrBeforeTimestamp: the last block in [startBlock, head] at or before `timestamp`. */
  findBlockAtOrBefore(timestamp: number): Promise<number>;
  readSupply(height: number): Promise<SupplyReading | null>;
  readAssets(height: number): Promise<AssetsReading | null>;
  /**
   * Rewrites the day's points as the daily snapshot captures them at `block`, the day's last
   * block. Resolves false when a point the day had could not be written again.
   */
  recaptureDay(day: DailyChartDay, block: number): Promise<boolean>;
};

export type DailyBackfillStats = {
  days: number;
  points: number;
  /** Distinct stored blocks checked against the chain (two header reads each). */
  checked: number;
  /** Stale days with no stored block on the day's last block: binary search, as before. */
  searched: number;
  /** Closed days rewritten at their last block. */
  recaptured: number;
  /** Supply re-read without a recapture: the open day at the head, or a null totalAssets. */
  read: number;
};

/**
 * True when `block` is what getBlockAtOrBeforeTimestamp(startBlock, dayEnd) returns: the last
 * block at or before `dayEnd`. Block timestamps strictly increase, so one such block exists.
 */
export function isLastBlockAtOrBefore(params: {
  dayEnd: number;
  block: number;
  blockTimestamp: number;
  nextBlockTimestamp: number;
  startBlock: number;
}): boolean {
  const { dayEnd, block, blockTimestamp, nextBlockTimestamp, startBlock } = params;
  return block >= startBlock && blockTimestamp <= dayEnd && nextBlockTimestamp > dayEnd;
}

/** Groups stored points by day end, in ascending order. */
export function groupDailyChartPoints(params: {
  supply: Iterable<NaraSupplyChartPoint>;
  apy: Iterable<NaraApyChartPoint>;
  tvl: Iterable<NaraTvlChartPoint>;
}): DailyChartDay[] {
  const days = new Map<number, DailyChartDay>();
  const dayFor = (timestamp: bigint): DailyChartDay => {
    const dayEnd = Number(timestamp);
    let day = days.get(dayEnd);
    if (!day) {
      day = { dayEnd, supply: null, apy: null, tvl: [] };
      days.set(dayEnd, day);
    }
    return day;
  };
  for (const point of params.supply) {
    dayFor(point.timestamp).supply = point;
  }
  for (const point of params.apy) {
    dayFor(point.timestamp).apy = point;
  }
  for (const point of params.tvl) {
    dayFor(point.timestamp).tvl.push(point);
  }
  return [...days.values()].sort((left, right) => left.dayEnd - right.dayEnd);
}

function storedBlocks(day: DailyChartDay): number[] {
  const blocks = new Set<number>();
  if (day.supply) {
    blocks.add(Number(day.supply.block));
  }
  if (day.apy) {
    blocks.add(Number(day.apy.block));
  }
  for (const point of day.tvl) {
    blocks.add(Number(point.block));
  }
  return [...blocks];
}

/**
 * Brings every closed day's supply, APY and TVL points to the day's last block, touching only
 * days that can differ from it.
 *
 * Values at a fixed past block never change, so a day whose stored blocks are all its last
 * block is final. A day goes stale when its points were last written while it was open (the
 * head refresh writes the head block) and no capture ran after midnight: the missing-day
 * capture skips a day that has points, so this happens after a restart past midnight. A stale
 * day is recaptured as the daily snapshot does it, at a stored block already proven to be the
 * last one, else at the searched one. The open day's supply is re-read at the head, and a
 * final supply point with a null totalAssets is re-read at its block.
 */
export async function finalizeDailyChartPoints(params: {
  days: DailyChartDay[];
  head: ChainHead;
  startBlock: number;
  hasYieldMetrics: boolean;
  finalDays: Set<number>;
  chain: DailyBackfillChain;
  concurrency: number;
}): Promise<{ supplyUpdated: NaraSupplyChartPoint[]; recapturedDays: number[]; stats: DailyBackfillStats }> {
  const { days, head, startBlock, hasYieldMetrics, finalDays, chain, concurrency } = params;
  const stats: DailyBackfillStats = {
    days: days.length,
    points: days.reduce((total, day) => total + (day.supply ? 1 : 0) + (day.apy ? 1 : 0) + day.tvl.length, 0),
    checked: 0,
    searched: 0,
    recaptured: 0,
    read: 0,
  };
  const supplyUpdated: NaraSupplyChartPoint[] = [];
  const recapturedDays: number[] = [];

  const rereadSupply = async (point: NaraSupplyChartPoint, block: number): Promise<void> => {
    stats.read++;
    const naraUsdSupply = await chain.readSupply(block);
    if (!naraUsdSupply) {
      return;
    }
    const naraUsdPlusAssets = await chain.readAssets(block);
    point.block = BigInt(block);
    point.naraUsdSupply = naraUsdSupply.rawSupply;
    point.naraUsdSupplyFormatted = naraUsdSupply.formattedSupply;
    point.naraUsdPlusTotalAssets = naraUsdPlusAssets?.rawAssets ?? null;
    point.naraUsdPlusTotalAssetsFormatted = naraUsdPlusAssets?.formattedAssets ?? null;
    supplyUpdated.push(point);
  };

  const isFinal = async (dayEnd: number, block: number): Promise<boolean> => {
    if (block < startBlock || block >= head.height) {
      return false;
    }
    stats.checked++;
    const [blockTimestamp, nextBlockTimestamp] = await Promise.all([
      chain.getBlockTimestamp(block),
      chain.getBlockTimestamp(block + 1),
    ]);
    return isLastBlockAtOrBefore({ dayEnd, block, blockTimestamp, nextBlockTimestamp, startBlock });
  };

  await mapWithConcurrency(days, concurrency, async (day) => {
    const { dayEnd, supply } = day;

    // Day not over: every block up to the head is at or before dayEnd, so the search returns the head.
    // Its APY and TVL points belong to the head refresh.
    if (dayEnd >= head.timestamp) {
      if (supply) {
        await rereadSupply(supply, head.height);
      }
      return;
    }

    const fieldsMissing = hasYieldMetrics && supply != null && supply.naraUsdPlusTotalAssets == null;
    if (finalDays.has(dayEnd)) {
      if (supply && fieldsMissing) {
        await rereadSupply(supply, Number(supply.block));
      }
      return;
    }

    const blocks = storedBlocks(day);
    const finalFlags = await Promise.all(blocks.map((block) => isFinal(dayEnd, block)));
    const finalBlock = blocks.find((_, index) => finalFlags[index]);
    if (finalFlags.every(Boolean) && finalBlock != null) {
      finalDays.add(dayEnd);
      if (supply && fieldsMissing) {
        await rereadSupply(supply, finalBlock);
      }
      return;
    }

    let block = finalBlock;
    if (block == null) {
      stats.searched++;
      block = await chain.findBlockAtOrBefore(dayEnd);
    }
    stats.recaptured++;
    recapturedDays.push(dayEnd);
    if (await chain.recaptureDay(day, block)) {
      finalDays.add(dayEnd);
    }
  });

  recapturedDays.sort((left, right) => left - right);
  return { supplyUpdated, recapturedDays, stats };
}

function mergeById<T extends { id: string; network: Network }>(
  stored: T[],
  pending: Map<string, T>,
  network: Network
): T[] {
  const byId = new Map<string, T>();
  for (const point of stored) {
    byId.set(point.id, point);
  }
  for (const point of pending.values()) {
    if (point.network === network) {
      byId.set(point.id, point);
    }
  }
  return [...byId.values()];
}

async function backfillNaraDailyChartPoints(params: {
  ctx: ProcessorContext;
  config: Config;
  portVaults: Map<string, PortVault>;
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<{
  naraSupplyChartPoints: Map<string, NaraSupplyChartPoint>;
  naraTvlChartPoints: Map<string, NaraTvlChartPoint>;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}> {
  const {
    ctx,
    config,
    portVaults,
    naraSupplyChartPoints,
    naraTvlChartPoints,
    naraApyChartPoints,
  } = params;
  const result = { naraSupplyChartPoints, naraTvlChartPoints, naraApyChartPoints };

  const headHeader = ctx.blocks[ctx.blocks.length - 1].header;
  if (!shouldBackfillNaraDailyChartPoints(ctx, headHeader.timestamp)) {
    return result;
  }

  const startedAt = Date.now();
  const network = ctx.syncedNetwork;
  const [storedSupply, storedApy, storedTvl] = await Promise.all([
    ctx.store.find(NaraSupplyChartPoint, { where: { network } }),
    ctx.store.find(NaraApyChartPoint, { where: { network } }),
    ctx.store.find(NaraTvlChartPoint, { where: { network } }),
  ]);
  // Points captured earlier in this batch are not stored yet; they replace their stored rows.
  const days = groupDailyChartPoints({
    supply: mergeById(storedSupply, naraSupplyChartPoints, network),
    apy: mergeById(storedApy, naraApyChartPoints, network),
    tvl: mergeById(storedTvl, naraTvlChartPoints, network),
  });

  let finalDays = FINAL_DAY_ENDS.get(network);
  if (!finalDays) {
    finalDays = new Set<number>();
    FINAL_DAY_ENDS.set(network, finalDays);
  }

  const blockTimestamps = new Map<number, number>();
  const timestampOf = async (height: number): Promise<number> => {
    const known = blockTimestamps.get(height);
    if (known != null) {
      return known;
    }
    const timestamp = await getBlockTimestamp(ctx, height);
    blockTimestamps.set(height, timestamp);
    return timestamp;
  };

  const { supplyUpdated, recapturedDays, stats } = await finalizeDailyChartPoints({
    days,
    head: { height: headHeader.height, timestamp: headHeader.timestamp },
    startBlock: config.startBlock,
    hasYieldMetrics: naraService.hasNaraYieldMetrics(network),
    finalDays,
    concurrency: DAILY_BACKFILL_CONCURRENCY,
    chain: {
      getBlockTimestamp: timestampOf,
      findBlockAtOrBefore: async (timestamp) => {
        const found = await getBlockAtOrBeforeTimestamp(ctx, config.startBlock, timestamp);
        blockTimestamps.set(found.height, found.timestamp);
        return found.height;
      },
      readSupply: (height) => naraService.getNaraUsdTotalSupplyAtBlock(ctx, height),
      readAssets: (height) => naraService.getNaraUsdPlusTotalAssetsAtBlock(ctx, height),
      recaptureDay: async (day, block) => {
        await captureDailySnapshotsForBlock({
          ctx,
          config,
          blockHeight: block,
          blockTimestamp: await timestampOf(block),
          dayEndBlock: block,
          // TVL points are rewritten where the day has them; none are created here.
          portVaults: day.tvl.length > 0 ? portVaults : new Map<string, PortVault>(),
          naraSupplyChartPoints,
          naraTvlChartPoints,
          naraApyChartPoints,
        });
        const written = [
          ...(day.supply ? [naraSupplyChartPoints.get(day.supply.id)] : []),
          ...(day.apy ? [naraApyChartPoints.get(day.apy.id)] : []),
          ...day.tvl.map((point) => naraTvlChartPoints.get(point.id)),
        ];
        return written.every((point) => point != null && Number(point.block) === block);
      },
    },
  });

  for (const point of supplyUpdated) {
    naraSupplyChartPoints.set(point.id, point);
  }
  if (recapturedDays.length > 0 && naraService.hasNaraYieldMetrics(network)) {
    // A day's new APR moves the 7/14/30-day averages of the 29 days after it.
    await recalculateRollingVestingAprAveragesFromTimestamp({
      ctx,
      startTimestamp: recapturedDays[0],
      endTimestamp: recapturedDays[recapturedDays.length - 1] + ((30 - 1) * DAY_MS),
      naraApyChartPoints,
    });
  }

  LAST_DAILY_BACKFILL_AT.set(network, headHeader.timestamp);
  ctx.log.info(
    `[NARA] daily chart backfill network=${network} days=${stats.days} points=${stats.points} ` +
    `checked=${stats.checked} searched=${stats.searched} recaptured=${stats.recaptured} ` +
    `read=${stats.read} took=${Date.now() - startedAt}ms`
  );
  return result;
}

function shouldBackfillNaraApyChartPoints(ctx: ProcessorContext): boolean {
  // Kill switch: NARA_SKIP_CHART_BACKFILL=true skips the daily and legacy APY chart backfills.
  if (process.env.NARA_SKIP_CHART_BACKFILL === 'true') {
    return false;
  }
  if (!ctx.isHead || ctx.blocks.length !== 1) {
    return false;
  }
  if (!naraService.hasNaraYieldMetrics(ctx.syncedNetwork)) {
    return false;
  }
  // Run once per process: this propagates a methodology/anchor change to the
  // already-stored APR history in place, without a full resync.
  return (LAST_APY_BACKFILL_AT.get(ctx.syncedNetwork) ?? 0) === 0;
}

// Recompute vesting distribution snapshots and rolling APR averages only for
// legacy points created before vesting snapshot columns existed and after the
// APR anchor. Fresh syncs already build these fields correctly, and pre-anchor
// rows stay zero, so rebuilding every row would add a large RPC cost at head.
async function backfillNaraApyChartPoints(params: {
  ctx: ProcessorContext;
  config: Config;
  naraApyChartPoints: Map<string, NaraApyChartPoint>;
}): Promise<Map<string, NaraApyChartPoint>> {
  const { ctx, naraApyChartPoints } = params;

  if (!shouldBackfillNaraApyChartPoints(ctx)) {
    return naraApyChartPoints;
  }

  const startedAt = Date.now();
  const existingPoints = await ctx.store.find(NaraApyChartPoint, {
    where: {
      network: ctx.syncedNetwork,
      naraUsdSupply: 0n,
      timestamp: MoreThanOrEqual(BigInt(START_APY_CALC_DATE)),
    },
    order: { timestamp: 'ASC' },
  });

  for (const point of existingPoints) {
    const pointBlockTimestamp = Number(point.updatedAt);
    const rebuiltPoint = await buildNaraApyChartPoint({
      ctx,
      blockHeight: Number(point.block),
      blockTimestamp: pointBlockTimestamp,
      naraApyChartPoints,
    });

    naraApyChartPoints.set(point.id, rebuiltPoint);
  }

  LAST_APY_BACKFILL_AT.set(ctx.syncedNetwork, ctx.blocks[ctx.blocks.length - 1].header.timestamp);
  ctx.log.info(
    `[NARA] apy chart backfill network=${ctx.syncedNetwork} points=${existingPoints.length} ` +
    `took=${Date.now() - startedAt}ms`
  );
  return naraApyChartPoints;
}

export const transparencyService = {
  backfillMissingDailySnapshots,
  backfillNaraDailyChartPoints,
  backfillNaraApyChartPoints,
  captureDailySnapshotsForBlock,
  refreshLatestNaraSnapshotsIfDue,
  shouldCaptureDailySnapshot,
};
