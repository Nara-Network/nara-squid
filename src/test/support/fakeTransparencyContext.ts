import { BigDecimal } from '@subsquid/big-decimal';
import { FindOperator } from 'typeorm';
import * as AccountantAbi from '../../abi/AccountantWithRateProviders';
import * as NaraUSDPlusAbi from '../../abi/NaraUSDPlus';
import { ProcessorContext } from '../../common/dataSet';
import { Config } from '../../common/types';
import { Network, PortVault, Token } from '../../model';

// A chain with one block every 12 s from START_BLOCK at T0, and a store kept in memory.
// Every eth_call returns the block number it was made at, times 10^18, so a stored value names its
// block, except NaraUSD+'s reward reads, which give an APR between 0 and 25% that changes from
// block to block, and the vault's rate, 1 + height/10^6, so its TVL changes too.
export const START_BLOCK = 1000;
export const T0 = Date.UTC(2026, 10, 29);
export const blockTimestamp = (height: number): number => T0 + (height - START_BLOCK) * 12_000;
/** Last block at or before `timestamp`. */
export const blockAt = (timestamp: number): number => START_BLOCK + Math.floor((timestamp - T0) / 12_000);
export const dayEnd = (year: number, month: number, day: number): number =>
  Date.UTC(year, month, day, 23, 59, 59, 999);

export const VAULT_ADDRESS = '0x00000000000000000000000000000000000000a1';
const BASE_TOKEN_ADDRESS = '0x00000000000000000000000000000000000000b1';

export const config: Config = {
  startBlock: START_BLOCK,
  Port: {
    Vaults: [{
      block: START_BLOCK,
      address: VAULT_ADDRESS,
      Teller: '0x00000000000000000000000000000000000000c1',
      Accountant: '0x00000000000000000000000000000000000000d1',
      AtomicQueue: '0x00000000000000000000000000000000000000e1',
      AtomicSolver: '0x00000000000000000000000000000000000000f1',
      RolesAuthority: '0x0000000000000000000000000000000000000101',
      Manager: '0x0000000000000000000000000000000000000111',
    }],
  },
};

type Row = { id: string };

function matches(row: Row, where: Record<string, unknown> | undefined): boolean {
  return Object.entries(where ?? {}).every(([key, expected]) => {
    const actual: unknown = Reflect.get(row, key);
    if (expected instanceof FindOperator) {
      const value: unknown = expected.value;
      if (expected.type === 'between' && Array.isArray(value)) {
        return typeof actual === 'bigint' && actual >= value[0] && actual <= value[1];
      }
      if (expected.type === 'moreThanOrEqual' && typeof value === 'bigint') {
        return typeof actual === 'bigint' && actual >= value;
      }
      throw new Error(`fake store does not support ${expected.type}`);
    }
    return actual === expected;
  });
}

function ofType<T>(entity: new (...args: never[]) => T, row: Row): T {
  if (!(row instanceof entity)) {
    throw new Error(`stored row ${row.id} is not a ${entity.name}`);
  }
  return row;
}

function copy<T extends object>(row: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(row)), row);
}

export class FakeStore {
  private readonly tables = new Map<string, Map<string, Row>>();

  private table(entity: Function): Map<string, Row> {
    let table = this.tables.get(entity.name);
    if (!table) {
      table = new Map();
      this.tables.set(entity.name, table);
    }
    return table;
  }

  /** Rows come back as copies, like a database: changing one changes nothing until upsert. */
  async find(entity: Function, options: { where?: Record<string, unknown>; order?: Record<string, 'ASC' | 'DESC'> } = {}): Promise<Row[]> {
    const rows = [...this.table(entity).values()].filter((row) => matches(row, options.where));
    for (const [key, direction] of Object.entries(options.order ?? {}).reverse()) {
      rows.sort((left, right) => {
        const a = Number(Reflect.get(left, key));
        const b = Number(Reflect.get(right, key));
        return direction === 'ASC' ? a - b : b - a;
      });
    }
    return rows.map(copy);
  }

  async findOne(entity: Function, options: { where?: Record<string, unknown> } = {}): Promise<Row | null> {
    return (await this.find(entity, options))[0] ?? null;
  }

  upsert(rows: Iterable<Row>): void {
    for (const row of rows) {
      this.table(row.constructor).set(row.id, copy(row));
    }
  }

  get<T>(entity: new (...args: never[]) => T, id: string): T | undefined {
    const row = this.table(entity).get(id);
    return row == null ? undefined : ofType(entity, copy(row));
  }

  all<T>(entity: new (...args: never[]) => T): T[] {
    return [...this.table(entity).values()].map((row) => ofType(entity, copy(row)));
  }
}

export function seedTokens(store: FakeStore, network: Network): void {
  store.upsert([
    new Token({ id: 'nara-usd', network, symbol: 'NaraUSD', address: '0x' + '1'.repeat(40), decimals: 18n }),
    new Token({ id: 'nara-usd-plus', network, symbol: 'NaraUSD+', address: '0x' + '2'.repeat(40), decimals: 18n }),
    new Token({ id: 'usdc', network, symbol: 'USDC', address: BASE_TOKEN_ADDRESS, decimals: 6n, price: BigDecimal('1') }),
  ]);
}

export function vaults(network: Network): Map<string, PortVault> {
  const baseToken = new Token({ id: 'usdc', network, symbol: 'USDC', address: BASE_TOKEN_ADDRESS, decimals: 6n, price: BigDecimal('1') });
  const vault = new PortVault({
    id: `${VAULT_ADDRESS}-${network}`,
    network,
    address: VAULT_ADDRESS,
    accountant: '0x00000000000000000000000000000000000000d1',
    baseToken,
    decimals: 6,
  });
  return new Map([[VAULT_ADDRESS, vault]]);
}

const VESTING_PERIOD_SECONDS = 8 * 60 * 60;

function callResult(selector: string, height: number): bigint {
  switch (selector) {
    case NaraUSDPlusAbi.functions.vestingAmount.selector:
      // A ten-thousandth of the supply or less: about 0 to 25% a year at the vesting period.
      return BigInt((height % 500) + 1) * 10n ** 16n;
    case NaraUSDPlusAbi.functions.lastDistributionTimestamp.selector:
      return BigInt(blockTimestamp(height) / 1000 - 3600);
    case NaraUSDPlusAbi.functions.vestingPeriod.selector:
      return BigInt(VESTING_PERIOD_SECONDS);
    case AccountantAbi.functions.getRate.selector:
      return 10n ** 18n + BigInt(height) * 10n ** 12n;
    default:
      return BigInt(height) * 10n ** 18n;
  }
}

export function contextAt(store: FakeStore, network: Network, head: number): ProcessorContext {
  const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');
  const context = {
    blocks: [{ header: { height: head, timestamp: blockTimestamp(head) } }],
    isHead: true,
    syncedNetwork: network,
    store,
    log: { info() {}, warn() {}, error() {}, debug() {}, trace() {} },
    _chain: {
      client: {
        async call(method: string, params: unknown[]): Promise<unknown> {
          const height = parseInt(String(params[method === 'eth_call' ? 1 : 0]), 16);
          if (height > head) {
            throw new Error(`read of block ${height} above head ${head}`);
          }
          if (method === 'eth_getBlockByNumber') {
            return { timestamp: '0x' + (blockTimestamp(height) / 1000).toString(16) };
          }
          if (method === 'eth_call') {
            return word(callResult(String(Reflect.get(Object(params[0]), 'data')).slice(0, 10), height));
          }
          throw new Error(`fake chain does not serve ${method}`);
        },
      },
    },
  };
  // ProcessorContext is a large SDK type (typeorm Store, Logger, RpcClient). This fake
  // implements only what the transparency service calls, so the checker cannot see it fits.
  return context as unknown as ProcessorContext;
}
