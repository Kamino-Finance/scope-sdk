import { AccountMeta, Address, Instruction, TransactionSigner, isSome } from '@solana/kit';
import { Configuration, OracleMappings } from './@codegen/scope/accounts';
import {
  getRefreshChainlinkPriceInstruction,
  getRefreshPythLazerPriceInstruction,
  getRefreshPriceListInstruction,
} from './@codegen/scope/instructions';
import { getConditionalSources } from './scopeChain';
import { SCOPE_PROGRAM_ADDRESS } from './@codegen/scope/programs';
import {
  OracleType,
  getMostRecentOfDataDecoder,
  getCappedFlooredDataDecoder,
  getCappedMostRecentOfDataDecoder,
  getMultiplicationChainDataDecoder,
  getConditionalDataDecoder,
  getPythLazerEmaRefDataDecoder,
  getPythLazerDataDecoder,
} from './@codegen/scope/types';

export type ChainlinkRefreshPayload = {
  user: TransactionSigner;
  token: number;
  /** Canonically compressed authentic report; never the uncompressed full report. */
  serializedChainlinkReport: Uint8Array;
  verifierAccount: Address;
  accessController: Address;
  /** PDA derived using the first 32 bytes of the UNCOMPRESSED report. */
  configAccount: Address;
  verifierProgramId: Address;
};

export function buildChainlinkRefreshInstruction(
  configuration: Configuration,
  mappings: OracleMappings,
  payload: ChainlinkRefreshPayload,
  programAddress: Address = SCOPE_PROGRAM_ADDRESS
): Instruction {
  const type = validateRefreshEntry(mappings, payload.token);
  if (getOracleRefreshKind(type) !== 'chainlink') throw Error('Entry is not a Chainlink provider');
  if (!payload.serializedChainlinkReport.length) throw Error('Missing authentic Chainlink report');
  return getRefreshChainlinkPriceInstruction({ ...configuration, ...payload }, { programAddress });
}

export type PythLazerRefreshPayload = {
  user: TransactionSigner;
  /** Exact feed order/count of the authentic message, NOT sorted by token ID. */
  tokens: number[];
  serializedPythMessage: Uint8Array;
  pythProgram: Address;
  pythStorage: Address;
  /** Read from authenticated Pyth storage by the caller. User pays the verifier fee. */
  pythTreasury: Address;
};

/** Keep these adjacent and do not insert instructions without rebuilding the indices. */
export function buildPythLazerRefreshInstructions(
  configuration: Configuration,
  mappings: OracleMappings,
  payload: PythLazerRefreshPayload,
  programAddress: Address = SCOPE_PROGRAM_ADDRESS,
  ed25519InstructionIndex = 0
): [Instruction, Instruction] {
  if (!payload.tokens.length || new Set(payload.tokens).size !== payload.tokens.length)
    throw Error('Empty or duplicate Pyth tokens');
  payload.tokens.forEach((token) => {
    if (validateRefreshEntry(mappings, token) !== OracleType.PythLazer) throw Error('Entry is not PythLazer spot');
  });
  const message = payload.serializedPythMessage;
  if (message.length < 102) throw Error('Truncated Pyth SolanaMessage');
  const payloadLength = new DataView(message.buffer, message.byteOffset, message.byteLength).getUint16(100, true);
  if (message.length !== 102 + payloadLength) throw Error('Invalid Pyth payload length');
  if (!Number.isInteger(ed25519InstructionIndex) || ed25519InstructionIndex < 0 || ed25519InstructionIndex >= 65535)
    throw Error('Invalid ed25519 instruction index');
  const start = 16 + 2 * payload.tokens.length;
  if (start + message.length > 65535) throw Error('Pyth message offsets overflow u16');
  const data = new Uint8Array(16);
  data[0] = 1;
  const view = new DataView(data.buffer);
  [
    start + 4,
    ed25519InstructionIndex + 1,
    start + 68,
    ed25519InstructionIndex + 1,
    start + 102,
    payloadLength,
    ed25519InstructionIndex + 1,
  ].forEach((value, index) => view.setUint16(2 + index * 2, value, true));
  const verification: Instruction = {
    programAddress: 'Ed25519SigVerify111111111111111111111111111' as Address,
    accounts: [],
    data,
  };
  return [
    verification,
    getRefreshPythLazerPriceInstruction({ ...configuration, ...payload, ed25519InstructionIndex }, { programAddress }),
  ];
}

/** Scheduling edges only: ref-price gates are intentionally not dependencies. */
export function getRefreshDependencies(mappings: OracleMappings, token: number): number[] {
  const type = validateRefreshEntry(mappings, token);
  const data = mappings.generic[token];
  let sources: number[] = [];
  switch (type) {
    case OracleType.ScopeTwap1h:
    case OracleType.ScopeTwap8h:
    case OracleType.ScopeTwap24h:
    case OracleType.ScopeTwap7d:
      sources = [mappings.twapSourceOrRefPriceToleranceBps[token]];
      break;
    case OracleType.MostRecentOf:
      sources = getMostRecentOfDataDecoder().decode(data).sourceEntries;
      break;
    case OracleType.CappedFloored: {
      const value = getCappedFlooredDataDecoder().decode(data);
      sources = [
        value.sourceEntry,
        ...(isSome(value.capEntry) ? [value.capEntry.value] : []),
        ...(isSome(value.floorEntry) ? [value.floorEntry.value] : []),
      ];
      break;
    }
    case OracleType.CappedMostRecentOf: {
      const value = getCappedMostRecentOfDataDecoder().decode(data);
      sources = [...value.sourceEntries, value.capEntry];
      break;
    }
    case OracleType.MultiplicationChain:
      sources = getMultiplicationChainDataDecoder().decode(data).sourceEntries;
      break;
    case OracleType.Conditional: {
      const value = getConditionalDataDecoder().decode(data);
      // Unused operand slots are unconstrained by the program, not scheduling edges.
      sources = getConditionalSources(value);
      break;
    }
    case OracleType.PythLazerEMA:
      sources = [getPythLazerEmaRefDataDecoder().decode(data).sourceEntry];
      break;
  }
  return [...new Set(sources.filter((source) => Number.isInteger(source) && source >= 0 && source < 512))];
}

export type RefreshPlanOptions = {
  tokens?: number[];
  chainlink?: ChainlinkRefreshPayload[];
  pythLazer?: PythLazerRefreshPayload[];
  maxRemainingAccounts?: number;
  maxComputeUnits?: number;
  /** Conservative per-entry hints; not a substitute for simulation. */
  computeUnits?: (token: number, type: OracleType) => number;
  maxPacketBytes?: number;
  maxAccountLocks?: number;
};
export type RefreshPlanTransaction = {
  id: number;
  tokens: number[];
  route: 'generic' | 'cpi' | 'chainlink' | 'pythLazer';
  instructions: Instruction[];
  /** These transaction IDs must confirm successfully before this transaction is sent. */
  requiresConfirmationOf: number[];
  computeUnits: number;
  packetBytesUpperBound: number;
};
export type RefreshPlan = {
  stages: { transactions: RefreshPlanTransaction[] }[];
  skipped: { token: number; reason: string }[];
};
const COMPUTE_PROGRAM = 'ComputeBudget111111111111111111111111111111' as Address;
function computeBudget(units: number): Instruction {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_PROGRAM, accounts: [], data };
}
function shortSize(value: number): number {
  return value < 128 ? 1 : value < 16384 ? 2 : 3;
}
/** v0 without LUTs, reserving one additional distinct fee payer/signature. LUTs can only shrink keys. */
function resources(instructions: Instruction[]): { bytes: number; locks: number } {
  const keys = new Set<Address>();
  const signers = new Set<Address>();
  for (const ix of instructions) {
    keys.add(ix.programAddress);
    for (const meta of ix.accounts ?? []) {
      keys.add(meta.address);
      if (meta.role >= 2) signers.add(meta.address);
    }
  }
  const locks = keys.size + 1;
  const signatures = signers.size + 1;
  const bytes =
    shortSize(signatures) +
    64 * signatures +
    1 +
    3 +
    shortSize(locks) +
    32 * locks +
    32 +
    shortSize(instructions.length) +
    instructions.reduce(
      (sum, ix) =>
        sum +
        1 +
        shortSize(ix.accounts?.length ?? 0) +
        (ix.accounts?.length ?? 0) +
        shortSize(ix.data?.length ?? 0) +
        (ix.data?.length ?? 0),
      0
    ) +
    1;
  return { bytes, locks };
}

/** Builds instructions only. No payload acquisition, simulation, signing or broadcasting. */
export async function buildRefreshPlan(
  configuration: Configuration,
  mappings: OracleMappings,
  programAddress: Address,
  accountsFor: (token: number) => Promise<AccountMeta[]>,
  options: RefreshPlanOptions = {}
): Promise<RefreshPlan> {
  const maxMetas = options.maxRemainingAccounts ?? 24;
  const maxCu = options.maxComputeUnits ?? 500000;
  const maxPacket = options.maxPacketBytes ?? 1232;
  const maxLocks = options.maxAccountLocks ?? 64;
  for (const [name, value] of Object.entries({ maxMetas, maxCu, maxPacket, maxLocks })) {
    if (!Number.isInteger(value) || value <= 0) throw Error(`Invalid refresh budget ${name}`);
  }
  if (maxCu > 1400000 || maxPacket > 1232 || maxLocks > 256)
    throw Error('Refresh budget exceeds protocol encoding limits');
  const blocked = new Map<number, string>();
  const edges = new Map<number, number[]>();
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const order: number[] = [];
  const visit = (token: number): void => {
    if (visiting.has(token)) throw Error(`Scope refresh dependency cycle at ${token}`);
    if (visited.has(token)) return;
    visited.add(token);
    try {
      validateRefreshEntry(mappings, token);
    } catch (error) {
      blocked.set(token, String(error));
      return;
    }
    if (mappings.priceTypes[token] & 128) {
      blocked.set(token, 'frozen');
      return;
    }
    if (mappings.priceInfoAccounts[token] === '11111111111111111111111111111111') {
      blocked.set(token, 'default mapping');
      return;
    }
    visiting.add(token);
    let dependencies: number[];
    try {
      dependencies = getRefreshDependencies(mappings, token);
    } catch (error) {
      blocked.set(token, `invalid dependency config: ${String(error)}`);
      visiting.delete(token);
      return;
    }
    edges.set(token, dependencies);
    dependencies.forEach(visit);
    visiting.delete(token);
    order.push(token);
  };
  [...new Set(options.tokens ?? Array.from(mappings.priceTypes, (_, index) => index))].forEach(visit);
  const chainlink = new Map<number, ChainlinkRefreshPayload>();
  for (const payload of options.chainlink ?? []) {
    if (chainlink.has(payload.token)) throw Error(`Duplicate Chainlink payload for ${payload.token}`);
    chainlink.set(payload.token, payload);
  }
  const pyth = new Map<number, PythLazerRefreshPayload>();
  for (const payload of options.pythLazer ?? [])
    for (const token of payload.tokens) {
      if (pyth.has(token)) throw Error(`Duplicate Pyth payload for ${token}`);
      pyth.set(token, payload);
    }
  const result: RefreshPlan = { stages: [], skipped: [] };
  const txFor = new Map<number, RefreshPlanTransaction>();
  const levelFor = new Map<number, number>();
  const metas = new Map<number, AccountMeta[]>();
  let nextId = 0;
  const fits = (instructions: Instruction[]): boolean => {
    // Kit also limits positional references, even when duplicate keys use very few locks.
    if (instructions.some((instruction) => (instruction.accounts?.length ?? 0) > 255)) return false;
    const size = resources(instructions);
    return size.bytes <= maxPacket && size.locks <= maxLocks;
  };
  const genericIx = (tokens: number[]): Instruction => {
    const instruction = getRefreshPriceListInstruction(
      {
        ...configuration,
        instructionSysvarAccountInfo: 'Sysvar1nstructions1111111111111111111111111' as Address,
        tokens,
      },
      { programAddress }
    );
    return { ...instruction, accounts: [...instruction.accounts, ...tokens.flatMap((token) => metas.get(token)!)] };
  };
  // Resolve eligibility in topological order before starting any account discovery.
  const discovery: number[] = [];
  for (const token of order) {
    if (blocked.has(token)) continue;
    const dependencies = edges.get(token) ?? [];
    const missing = dependencies.find((source) => blocked.has(source));
    if (missing !== undefined) {
      blocked.set(token, `blocked dependency ${missing}: ${blocked.get(missing)}`);
      continue;
    }
    const type = validateRefreshEntry(mappings, token);
    const kind = getOracleRefreshKind(type);
    if (type === OracleType.PythLazerEMA) {
      const source = dependencies[0];
      if (
        source === undefined ||
        (mappings.priceTypes[source] & 127) !== OracleType.PythLazer ||
        !getPythLazerDataDecoder().decode(mappings.generic[source]).emaEnabled
      ) {
        blocked.set(token, 'Pyth EMA source must be PythLazer with EMA enabled');
        continue;
      }
    }
    const twapBit = [
      OracleType.ScopeTwap1h,
      OracleType.ScopeTwap8h,
      OracleType.ScopeTwap24h,
      OracleType.ScopeTwap7d,
    ].indexOf(type);
    if (twapBit >= 0 && !(mappings.twapEnabledBitmask[dependencies[0]]?.bitmask & (1 << twapBit))) {
      blocked.set(token, 'TWAP window disabled on source');
      continue;
    }
    if (kind === 'chainlink' && !chainlink.has(token)) {
      blocked.set(token, 'missing authentic Chainlink payload');
    } else if (kind === 'pythLazer' && !pyth.has(token)) {
      blocked.set(token, 'missing authentic Pyth payload');
    } else if (kind === 'generic' || kind === 'cpi') {
      discovery.push(token);
    }
  }
  // Only the fixed-size worker pool fans out. Outcomes never reject: packing
  // consumes them in token order without waiting for unrelated speculative reads.
  type DiscoveryOutcome = { metas: AccountMeta[] } | { error: unknown };
  const discoveries = new Map(
    discovery.map((token) => {
      let complete!: (outcome: DiscoveryOutcome) => void;
      const ready = new Promise<DiscoveryOutcome>((resolve) => {
        complete = resolve;
      });
      return [token, { ready, complete }] as const;
    })
  );
  let nextDiscovery = 0;
  let stopped = false;
  const discover = async (): Promise<void> => {
    while (!stopped && nextDiscovery < discovery.length) {
      const token = discovery[nextDiscovery++];
      try {
        discoveries.get(token)!.complete({ metas: await accountsFor(token) });
      } catch (error) {
        // Earlier tokens are already scheduled, so they can still determine the error.
        stopped = true;
        discoveries.get(token)!.complete({ error });
      }
    }
  };
  for (let worker = 0; worker < Math.min(8, discovery.length); worker++) void discover();
  try {
    for (const token of order) {
      if (blocked.has(token) || txFor.has(token)) continue;
      const dependencies = edges.get(token) ?? [];
      const type = validateRefreshEntry(mappings, token);
      const kind = getOracleRefreshKind(type);
      const level = dependencies.length ? 1 + Math.max(...dependencies.map((source) => levelFor.get(source) ?? -1)) : 0;
      const confirmations = [
        ...new Set(dependencies.flatMap((source) => (txFor.has(source) ? [txFor.get(source)!.id] : []))),
      ];
      let tokens = [token];
      let instructions: Instruction[];
      let cu: number;
      if (kind === 'chainlink') {
        const payload = chainlink.get(token);
        if (!payload) {
          blocked.set(token, 'missing authentic Chainlink payload');
          continue;
        }
        cu = maxCu;
        instructions = [
          computeBudget(cu),
          buildChainlinkRefreshInstruction(configuration, mappings, payload, programAddress),
        ];
      } else if (kind === 'pythLazer') {
        const payload = pyth.get(token);
        if (!payload) {
          blocked.set(token, 'missing authentic Pyth payload');
          continue;
        }
        // A signed message cannot be subsetted or re-ordered. Reject a bundle containing unselected/blocked entries.
        if (payload.tokens.some((source) => !edges.has(source) || blocked.has(source)))
          throw Error('Pyth payload includes unselected or blocked entries');
        tokens = payload.tokens;
        cu = maxCu;
        instructions = [
          computeBudget(cu),
          ...buildPythLazerRefreshInstructions(configuration, mappings, payload, programAddress, 1),
        ];
      } else {
        const outcome = await discoveries.get(token)!.ready;
        if ('error' in outcome) throw outcome.error;
        metas.set(token, outcome.metas);
        const hint = options.computeUnits?.(token, type) ?? (kind === 'cpi' ? maxCu - 15000 : 100000);
        if (!Number.isInteger(hint) || hint <= 0) throw Error(`Invalid compute hint for ${token}`);
        cu = 15000 + hint;
        instructions = [computeBudget(cu), genericIx(tokens)];
        const stage = result.stages[level];
        const previous = stage?.transactions[stage.transactions.length - 1];
        if (kind === 'generic' && previous?.route === 'generic') {
          const combined = [...previous.tokens, token];
          const combinedCu = previous.computeUnits + hint;
          const candidate = [computeBudget(combinedCu), genericIx(combined)];
          if (
            combined.reduce((sum, id) => sum + metas.get(id)!.length, 0) <= maxMetas &&
            combinedCu <= maxCu &&
            fits(candidate)
          ) {
            previous.tokens = combined;
            previous.instructions = candidate;
            previous.computeUnits = combinedCu;
            previous.packetBytesUpperBound = resources(candidate).bytes;
            previous.requiresConfirmationOf = [...new Set([...previous.requiresConfirmationOf, ...confirmations])];
            txFor.set(token, previous);
            levelFor.set(token, level);
            continue;
          }
        }
        if (metas.get(token)!.length > maxMetas)
          throw Error(`Entry ${token} exceeds remaining-account budget; supply a larger configurable budget`);
      }
      if (cu > maxCu || !fits(instructions))
        throw Error(
          `Entry ${token} exceeds CU/packet/account-reference/account-lock budget; explicit rejection (no payer/LUT compilation)`
        );
      const transaction: RefreshPlanTransaction = {
        id: nextId++,
        tokens,
        route: kind as RefreshPlanTransaction['route'],
        instructions,
        computeUnits: cu,
        requiresConfirmationOf: confirmations,
        packetBytesUpperBound: resources(instructions).bytes,
      };
      while (result.stages.length <= level) result.stages.push({ transactions: [] });
      result.stages[level].transactions.push(transaction);
      for (const source of tokens) {
        txFor.set(source, transaction);
        levelFor.set(source, level);
      }
    }
  } finally {
    // In-flight read-only lookups retain their handlers, but cannot delay failure.
    stopped = true;
  }
  result.skipped = [...blocked].map(([token, reason]) => ({ token, reason }));
  result.stages = result.stages.filter((stage) => stage.transactions.length);
  return result;
}

/** `Unused` and the retired ordinals, which the generated enum names `DeprecatedPlaceholder*`. */
export const DEPRECATED_ORACLE_TYPES: ReadonlySet<OracleType> = new Set([
  0, 1, 2, 3, 4, 6, 7, 9, 10, 17, 20, 21, 22, 24,
]);
export const SIGNED_REPORT_ORACLE_TYPES: ReadonlySet<OracleType> = new Set([
  OracleType.Chainlink,
  OracleType.PythLazer,
  OracleType.ChainlinkRWA,
  OracleType.ChainlinkNAV,
  OracleType.ChainlinkX,
  OracleType.ChainlinkExchangeRate,
]);
export const CPI_ORACLE_TYPES: ReadonlySet<OracleType> = new Set([
  OracleType.KlendCTokenExchangeRate,
  OracleType.Canary,
  OracleType.ExponentTranching,
]);
export type OracleRefreshKind = 'deprecated' | 'unsupported' | 'chainlink' | 'pythLazer' | 'cpi' | 'generic';

/** Exhaustive for the reference Scope enum, including compatibility tombstones. */
export function getOracleRefreshKind(rawType: number): OracleRefreshKind {
  const type = rawType & 0x7f;
  if (!Number.isInteger(rawType) || rawType < 0 || rawType > 255 || type > 52) return 'unsupported';
  if (DEPRECATED_ORACLE_TYPES.has(type)) return 'deprecated';
  if (type === OracleType.PythLazer) return 'pythLazer';
  if (SIGNED_REPORT_ORACLE_TYPES.has(type)) return 'chainlink';
  if (CPI_ORACLE_TYPES.has(type)) return 'cpi';
  return 'generic';
}

export function validateRefreshEntry(mappings: OracleMappings, token: number): OracleType {
  if (
    !Number.isInteger(token) ||
    token < 0 ||
    token >= 512 ||
    token >= mappings.priceTypes.length ||
    !mappings.priceInfoAccounts[token]
  )
    throw Error(`Invalid Scope entry index ${token}`);
  const kind = getOracleRefreshKind(mappings.priceTypes[token]);
  if (kind === 'deprecated' || kind === 'unsupported')
    throw Error(`${kind} Scope oracle type ${mappings.priceTypes[token]} at index ${token}`);
  return mappings.priceTypes[token] & 0x7f;
}
