import { createLogger } from '@subsquid/logger';
import { PortalClient, type PortalClientOptions } from '@subsquid/portal-client';
import { FailoverPortalClient } from './failoverPortalClient';
import { PORTAL_HTTP_RETRY, createRpcClient } from './rpc';
import { RpcPortalClient } from './rpcPortalClient';
import { Configurator, getRpcUrl } from './types';

const log = createLogger('sqd:data-source');

const DEFAULT_PORTAL_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_PORTAL_MAX_IDLE_TIME_MS = 2_000;
const DEFAULT_PORTAL_MAX_WAIT_TIME_MS = 10_000;

export type DataSourceKind = 'auto' | 'portal' | 'rpc';

type Env = Record<string, string | undefined>;

export function getPositiveIntegerEnv(
  name: string,
  fallback: number,
  env: Env = process.env
): number {
  const value = env[name];
  if (value == null) return fallback;

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * SQD_DATA_SOURCE_<NETWORK>, else SQD_DATA_SOURCE, else auto. Empty counts as unset.
 * auto: the Portal, moving to the RPC node and back by itself. portal, rpc: that source only.
 */
export function getDataSourceKind(network: string, env: Env = process.env): DataSourceKind {
  const value = (
    env[`SQD_DATA_SOURCE_${network}`]?.trim() ||
    env.SQD_DATA_SOURCE?.trim() ||
    'auto'
  ).toLowerCase();
  if (value === 'auto' || value === 'portal' || value === 'rpc') return value;
  throw new Error(`SQD_DATA_SOURCE must be "auto", "portal" or "rpc", got "${value}"`);
}

/** SQD_PORTAL_URL_<NETWORK>, else the configured dataset URL. */
export function getPortalUrl(
  configurator: Pick<Configurator, 'network' | 'portalUrl'>,
  env: Env = process.env
): string {
  return env[`SQD_PORTAL_URL_${configurator.network}`] || configurator.portalUrl;
}

function describeUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'an invalid URL';
  }
}

function createRpcSource(configurator: Configurator): RpcPortalClient {
  const endpoint = getRpcUrl(configurator.network);
  return new RpcPortalClient({
    rpc: createRpcClient(endpoint),
    logRange: getPositiveIntegerEnv('SQD_RPC_LOGS_RANGE', 1_000),
    headerBatch: getPositiveIntegerEnv('SQD_RPC_HEADER_BATCH', 100),
    pollInterval: getPositiveIntegerEnv('SQD_RPC_POLL_INTERVAL_MS', 3_000),
    finalityConfirmation: getPositiveIntegerEnv('SQD_RPC_FINALITY_CONFIRMATION', 75),
  });
}

function rpcHost(configurator: Configurator): string {
  const endpoint = getRpcUrl(configurator.network);
  return describeUrl(typeof endpoint === 'string' ? endpoint : endpoint.url);
}

function getPortalOptions(configurator: Configurator): PortalClientOptions {
  const url = getPortalUrl(configurator);
  if (url !== configurator.portalUrl) {
    log.warn(`${configurator.network}: Portal URL overridden to ${describeUrl(url)}`);
  }
  return {
    url,
    maxBytes: getPositiveIntegerEnv('SQD_PORTAL_MAX_BYTES', DEFAULT_PORTAL_MAX_BYTES),
    maxIdleTime: getPositiveIntegerEnv(
      'SQD_PORTAL_MAX_IDLE_TIME_MS',
      DEFAULT_PORTAL_MAX_IDLE_TIME_MS
    ),
    maxWaitTime: getPositiveIntegerEnv(
      'SQD_PORTAL_MAX_WAIT_TIME_MS',
      DEFAULT_PORTAL_MAX_WAIT_TIME_MS
    ),
    http: PORTAL_HTTP_RETRY,
  };
}

/** What DataSourceBuilder.setPortal gets: Portal options, or a client that reads JSON-RPC. */
export function createPortalSource(configurator: Configurator): PortalClientOptions | PortalClient {
  const kind = getDataSourceKind(configurator.network);
  if (kind === 'rpc') {
    log.warn(
      `${configurator.network}: reading blocks from JSON-RPC at ${rpcHost(configurator)}, not the SQD Portal`
    );
    return createRpcSource(configurator);
  }
  if (kind === 'portal') return getPortalOptions(configurator);

  log.info(
    `${configurator.network}: reading blocks from the SQD Portal; JSON-RPC at ` +
      `${rpcHost(configurator)} takes over while the Portal is down`
  );
  return new FailoverPortalClient({
    name: configurator.network,
    portal: new PortalClient(getPortalOptions(configurator)),
    rpc: createRpcSource(configurator),
    headStallMs: getPositiveIntegerEnv('SQD_FAILOVER_HEAD_STALL_MS', 20_000),
    syncStallMs: getPositiveIntegerEnv('SQD_FAILOVER_SYNC_STALL_MS', 60_000),
    retryMs: getPositiveIntegerEnv('SQD_FAILOVER_RETRY_MS', 60_000),
    maxRetryMs: getPositiveIntegerEnv('SQD_FAILOVER_MAX_RETRY_MS', 15 * 60_000),
  });
}
