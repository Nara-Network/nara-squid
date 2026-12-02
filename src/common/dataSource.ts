import { createLogger } from '@subsquid/logger';
import type { PortalClient, PortalClientOptions } from '@subsquid/portal-client';
import { PORTAL_HTTP_RETRY, createRpcClient } from './rpc';
import { RpcPortalClient } from './rpcPortalClient';
import { Configurator, getRpcUrl } from './types';

const log = createLogger('sqd:data-source');

const DEFAULT_PORTAL_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_PORTAL_MAX_IDLE_TIME_MS = 2_000;
const DEFAULT_PORTAL_MAX_WAIT_TIME_MS = 10_000;

export type DataSourceKind = 'portal' | 'rpc';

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

/** SQD_DATA_SOURCE_<NETWORK>, else SQD_DATA_SOURCE, else portal. Empty counts as unset. */
export function getDataSourceKind(network: string, env: Env = process.env): DataSourceKind {
  const value = (
    env[`SQD_DATA_SOURCE_${network}`]?.trim() ||
    env.SQD_DATA_SOURCE?.trim() ||
    'portal'
  ).toLowerCase();
  if (value === 'portal' || value === 'rpc') return value;
  throw new Error(`SQD_DATA_SOURCE must be "portal" or "rpc", got "${value}"`);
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

/** What DataSourceBuilder.setPortal gets: Portal options, or a client that reads JSON-RPC. */
export function createPortalSource(configurator: Configurator): PortalClientOptions | PortalClient {
  const kind = getDataSourceKind(configurator.network);
  if (kind === 'rpc') {
    const endpoint = getRpcUrl(configurator.network);
    const url = typeof endpoint === 'string' ? endpoint : endpoint.url;
    log.warn(
      `${configurator.network}: reading blocks from JSON-RPC at ${describeUrl(url)}, not the SQD Portal`
    );
    return new RpcPortalClient({
      rpc: createRpcClient(endpoint),
      logRange: getPositiveIntegerEnv('SQD_RPC_LOGS_RANGE', 1_000),
      headerBatch: getPositiveIntegerEnv('SQD_RPC_HEADER_BATCH', 100),
      pollInterval: getPositiveIntegerEnv('SQD_RPC_POLL_INTERVAL_MS', 3_000),
      finalityConfirmation: getPositiveIntegerEnv('SQD_RPC_FINALITY_CONFIRMATION', 75),
    });
  }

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
