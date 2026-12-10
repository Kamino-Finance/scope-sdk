import Decimal from 'decimal.js';
import type { Address } from '@solana/kit';
import type { OracleMappings, OraclePrices } from './@codegen/scope/accounts';
import {
  Condition,
  type ConditionalData,
  getMultiplicationChainDataDecoder,
  OracleType,
  type DatedPrice,
  type MultiplicationChainData,
} from './@codegen/scope/types';
import { U16_MAX } from './constants';

export const FROZEN_FLAG = 0x80;
// The pinned IDL ends at ExponentTranching (52).
export const CANARY_BREAKERS_TYPE = 53;
const MAX_ENTRIES = 512;
const multiplicationChainDecoder = getMultiplicationChainDataDecoder();

export function stripFrozenFlag(rawPriceType: number): OracleType {
  return rawPriceType & ~FROZEN_FLAG;
}

export function isPriceFrozen(rawPriceType: number): boolean {
  return (rawPriceType & FROZEN_FLAG) !== 0;
}

export type ScopeChainMappings = { address: Address; data: OracleMappings };
export type ScopeChainStatus = 'live' | 'stale' | 'circuitBreaker' | 'zero' | 'missing';
export type ScopeChainFreshness = { nowSeconds: bigint; maxAgeSeconds: bigint };
export type ResolvedScopeChain = {
  price: Decimal | null;
  timestamp: bigint;
  lastUpdatedSlot: bigint;
  status: ScopeChainStatus;
  zeroedEntries: { index: number; oracleType: number | null }[];
};

function isStale(timestamp: bigint, freshness?: ScopeChainFreshness): boolean {
  return (
    freshness !== undefined &&
    (timestamp > freshness.nowSeconds || freshness.nowSeconds - timestamp > freshness.maxAgeSeconds)
  );
}

function isPublished(entry: DatedPrice | undefined): entry is DatedPrice {
  return (
    entry !== undefined &&
    entry.unixTimestamp > 0n &&
    entry.lastUpdatedSlot > 0n &&
    entry.price.value >= 0n &&
    entry.price.exp >= 0n
  );
}

export function getConditionalSources(value: ConditionalData): number[] {
  const sourceCount =
    value.condition === Condition.NonZero
      ? 1
      : value.condition === Condition.WithinRangeAbs || value.condition === Condition.OutsideRangeAbs
        ? 3
        : 2;
  return value.sources.slice(0, sourceCount);
}

export function multiplicationSources(
  data: Pick<MultiplicationChainData, 'sourceEntries' | 'sourcesMaxAgeS'>,
  index: number
): number[] {
  const end = data.sourceEntries.findIndex((source) => source >= MAX_ENTRIES);
  const sources = end === -1 ? data.sourceEntries : data.sourceEntries.slice(0, end);
  if (data.sourcesMaxAgeS === 0n || sources.includes(index) || sources.filter((source) => source === 0).length > 1)
    return [];
  if (end !== -1 && data.sourceEntries.slice(end).some((source) => source < MAX_ENTRIES)) return [];
  return sources;
}

/**
 * A stored product keeps neither its inputs nor when it was computed: its slot and timestamp are its sources' oldest,
 * and a Conditional takes its own from its sources. Its zero is never attributed to a guard; the zero entries inside
 * it are listed without causation.
 */
function getZeroedEntries(
  roots: number[],
  prices: OraclePrices,
  mappings: OracleMappings | undefined,
  freshness: ScopeChainFreshness | undefined
): Pick<ResolvedScopeChain, 'zeroedEntries' | 'status'> {
  const zeroedEntries: ResolvedScopeChain['zeroedEntries'] = [];
  const visited = new Set<number>();
  const typeOf = (index: number): number | null => {
    const rawType = mappings?.priceTypes[index];
    return rawType === undefined ? null : stripFrozenFlag(rawType);
  };
  function collect(index: number): void {
    const entry = prices.prices[index];
    if (visited.has(index) || !isPublished(entry) || entry.price.value !== 0n) return;
    visited.add(index);
    const oracleType = typeOf(index);
    zeroedEntries.push({ index, oracleType });
    if (oracleType !== OracleType.MultiplicationChain || isStale(entry.unixTimestamp, freshness)) return;
    const bytes = mappings?.generic[index];
    if (bytes && bytes.length >= multiplicationChainDecoder.fixedSize)
      multiplicationSources(multiplicationChainDecoder.decode(bytes), index).forEach(collect);
  }
  roots.forEach(collect);
  const hasBreaker = roots.some((index) => {
    const entry = prices.prices[index];
    const oracleType = typeOf(index);
    return (
      (oracleType === OracleType.Conditional || oracleType === CANARY_BREAKERS_TYPE) &&
      entry?.price.exp === 0n &&
      !isStale(entry.unixTimestamp, freshness)
    );
  });
  return { status: hasBreaker ? 'circuitBreaker' : 'zero', zeroedEntries };
}

/**
 * Resolve the published raw price. Trailing padding may be `65535` (KLend, Kliquidity) or `512` (the Scope program's
 * own chains). Optional mappings identify zero-valued guards and optional age limits mark stale readings.
 */
export function resolveScopeChain(
  chain: readonly number[],
  prices: OraclePrices,
  mappings?: ScopeChainMappings | null,
  freshness?: ScopeChainFreshness
): ResolvedScopeChain {
  const missing: ResolvedScopeChain = {
    price: null,
    timestamp: 0n,
    lastUpdatedSlot: 0n,
    status: 'missing',
    zeroedEntries: [],
  };
  const isPadding = (index: number) => index === U16_MAX || index === MAX_ENTRIES;
  const end = chain.findIndex(isPadding);
  const links = end === -1 ? chain : chain.slice(0, end);
  if (
    !links.length ||
    (chain.length > 1 && chain.every((index) => index === 0)) ||
    (end !== -1 && !chain.slice(end).every(isPadding))
  )
    return missing;

  let price = new Decimal(1);
  let timestamp: bigint | undefined;
  let lastUpdatedSlot: bigint | undefined;
  const zeros: number[] = [];
  let stale = false;
  for (const index of links) {
    if (!Number.isInteger(index) || index < 0 || index >= MAX_ENTRIES) return missing;
    const entry = prices.prices[index];
    if (!isPublished(entry)) return missing;
    stale ||= isStale(entry.unixTimestamp, freshness);
    timestamp = timestamp === undefined || entry.unixTimestamp < timestamp ? entry.unixTimestamp : timestamp;
    lastUpdatedSlot =
      lastUpdatedSlot === undefined || entry.lastUpdatedSlot < lastUpdatedSlot
        ? entry.lastUpdatedSlot
        : lastUpdatedSlot;
    if (entry.price.value === 0n) zeros.push(index);
    price = price.mul(new Decimal(`${entry.price.value}e-${entry.price.exp}`));
  }
  if (
    timestamp === undefined ||
    lastUpdatedSlot === undefined ||
    !price.isFinite() ||
    (price.isZero() && !zeros.length)
  )
    return missing;
  const feedMappings = mappings?.address === prices.oracleMappings ? mappings.data : undefined;
  const result = zeros.length
    ? getZeroedEntries(zeros, prices, feedMappings, freshness)
    : { status: 'live' as const, zeroedEntries: [] };
  return {
    price,
    timestamp,
    lastUpdatedSlot,
    ...result,
    status: stale ? 'stale' : result.status,
  };
}
