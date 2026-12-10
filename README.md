# Scope SDK

The Scope SDK is a TypeScript client SDK for easy access to the [Scope price oracle aggregator](https://github.com/kamino-finance/scope/) for Solana.

## Install

[![npm](https://img.shields.io/npm/v/@kamino-finance/scope-sdk)](https://www.npmjs.com/package/@kamino-finance/scope-sdk)

```shell
npm install @solana/kit @kamino-finance/scope-sdk
```

## Usage

```javascript
import { Scope, ScopeToken } from '@kamino-finance/scope-sdk';
import { clusterApiUrl, Connection } from '@solana/kit';

const connection = new Connection(clusterApiUrl('mainnet-beta'));
const scope = new Scope('mainnet-beta', web3Client.connection); 

// get all prices supported by Scope Oracle 
const oraclePrices = await scope.getOraclePrices();
```

## Read the price and oracle status

`Scope.resolveScopeChain` returns the raw chain price as a Decimal, its oldest timestamp
and slot as bigints, and the zero-valued entries with their numeric oracle types.
Chains may be padded at the end with `65535` (KLend, Kliquidity) or `512` (the Scope program's own chains).
Pass mappings from the same feed to identify a Conditional or CanaryBreakers guard
and to list the zero entries inside a zero-valued MultiplicationChain.

```typescript
const feed = { feed: 'kamino' };
const prices = await scope.getSingleOraclePrices(feed);
const mappings = await scope.getOracleMappingsByAddress(prices.oracleMappings);
const result = Scope.resolveScopeChain([414], prices, mappings, {
  nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
  maxAgeSeconds: 300n,
});
```

A published positive price is `live`. A zero guard used directly as a chain link gives `circuitBreaker`,
and any other zero gives `zero`. A zero MultiplicationChain always gives `zero`: it stores only its sources'
oldest slot and timestamp, so its accounts cannot show which input zeroed it. Its `zeroedEntries` still list the
entries inside it that are zero now, guards included. With a clock and maximum age, any expired or future-dated chain entry marks the raw price
`stale`. An uninitialized entry or invalid chain gives `missing` with a null price.
Callers choose how to value an asset when the price is unavailable.

For a separate Scope deployment, pass `{ programId }` as the third constructor argument.
The client derives the feed PDA and checks account ownership against that program.

## Compose a refresh into a lending transaction

`Scope.refreshPriceListIx(feed, tokens)` is the composition API used by klend actions
and leverage builders. It returns **one `Instruction` or `null`**, not a transaction plan:

```typescript
const refreshIx = await scope.refreshPriceListIx({ config: scopeConfigAddress }, tokenIds);
const instructions = [
  ...computeBudgetIxs,
  ...(refreshIx ? [refreshIx] : []),
  ...setupIxs,
  ...lendingIxs,
  ...cleanupIxs,
];
```

`refreshPriceListIxWithAccounts(tokens, configuration, mappings)` has the same contract
with caller-fetched accounts. Both preserve requested token order and duplicates, filter
signed-report providers, and return `null` for empty or signed-only lists. They do not
expand dependencies, reorder tokens, add compute-budget instructions, or split the list.
The caller owns dependency freshness/order, full-transaction compute and packet limits,
LUT selection and simulation. Klend leverage code counts this prefix as zero or one
instruction when computing flash-borrow indices; do not substitute a flattened plan.

The generic instruction may include CPI entries alongside other tokens. Singleton CPI
transactions are the standalone planner's failure-isolation policy, not an on-chain
batching restriction. A failed CPI still aborts the **entire lending transaction**;
simulation and valid upstream accounts/programs remain essential.

Only ComputeBudget instructions may precede the generic refresh; setup, lending and
cleanup instructions may follow it. Do not insert multiple generic refreshes (even for
different feeds) into one transaction. Signed Pyth/Chainlink updates are not acquired
by this API: arrange fresh prices separately. If dependencies or signed reports need
standalone updates, confirm them before building/sending the lending transaction.

## Refresh every active oracle type (standalone planning only)

`Scope.planRefreshAll(feed, options)` returns ordered stages of **separate transactions**,
plus an explicit `skipped: { token, reason }[]`. `planRefreshAllWithAccounts(configuration,
mappings, options)` uses caller-fetched configuration and mappings. Neither method acquires
payloads, signs, sends, simulates, resumes suspended entries, or updates upstream protocols.

```typescript
import { Scope, ChainlinkRefreshPayload, PythLazerRefreshPayload } from '@kamino-finance/scope-sdk';

// Obtain these authentic payloads and verifier/storage context through your own provider.
const chainlink: ChainlinkRefreshPayload[] = suppliedChainlinkReports;
const pythLazer: PythLazerRefreshPayload[] = suppliedPythMessages;
const plan = await scope.planRefreshAll({ feed: 'your-feed' }, {
  // Omit tokens to select all mapping slots; requested IDs are deduplicated.
  tokens: requestedTokenIds,
  chainlink,
  pythLazer,
  maxRemainingAccounts: 24,
  maxComputeUnits: 500_000,
});
console.log(plan.skipped);
// Caller responsibility: compile, simulate, sign, send and confirm each transaction
// independently, honoring stages and transaction.requiresConfirmationOf IDs.
```

### Routes and dependencies

The pinned reference `1b3d8cf36285b5cac38fd217624d6fde77efab23` has 53 persisted
ordinals: 14 tombstones, 33 generic routes (including three CPI singletons), and six
signed-provider routes. There is a route for every active type, including
Token2022Multiplier, Canary and ExponentTranching. The legacy `refreshPriceListIx`
remains a **generic-only composition** builder; use the planner for an all-prices crank
operation rather than replacing a lending transaction's single refresh prefix.

The planner expands dependencies for the four Scope TWAP windows, MostRecentOf,
CappedFloored, CappedMostRecentOf, MultiplicationChain, Conditional and PythLazerEMA,
using the generated mapping codecs. It rejects cycles, skips frozen/default/retired/
unknown entries, and propagates missing-payload or blocked-source reasons to dependents.
Reference-price gates are not scheduling edges. No filter rejects a legitimate zero price.
TWAP windows must be enabled on the source; a Pyth EMA source must be spot PythLazer
with EMA enabled. Sources are staged before dependents, even when a generic source
could otherwise share an instruction.

**Confirm source transactions before sending their dependents.** In particular, the
signed Pyth update must confirm before the separate generic PythLazerEMA projection.
Use confirmation slots as `minContextSlot` on subsequent caller-managed RPC reads;
re-read mappings and mutable oracle accounts and re-plan when necessary. Plans are
snapshots, not a guarantee that feed mappings or accounts remain unchanged. Transaction
success does not guarantee every price advanced: suspension, freshness and reference-price
checks can result in a successful no-write or entry skip. Read the resulting prices/state.

### Authentic signed envelopes

- `buildChainlinkRefreshInstruction(configuration, mappings, payload, programAddress?)`
  supports Chainlink, ChainlinkRWA, ChainlinkNAV, ChainlinkX and ChainlinkExchangeRate.
  Supply the **canonically compressed** authentic report, verifier program/config,
  access controller, report-config PDA and user signer. The report-config PDA must use
  the first 32 bytes of the **uncompressed** report. The mapping is a feed ID, not an
  extra account. No credentials or report service are fetched.
- `buildPythLazerRefreshInstructions(configuration, mappings, payload, programAddress?,
  ed25519InstructionIndex = 0)` returns `[ed25519, refresh]`. Supply the authentic
  serialized SolanaMessage, exact token order/count corresponding to its feeds,
  Pyth program/storage, treasury read from storage, and the writable user fee signer.
  The builder validates the serialized message length and native ed25519 offsets;
  authenticity, feed identities and configured verifier context are verified on-chain,
  not inferred from construction. Do not reorder/subset a message. A planner payload
  bundle must contain only selected entries (including automatically selected dependencies).
  Duplicate/overlapping payloads are rejected. Missing payloads are explicit skips.

The planner prepends one ComputeBudget limit instruction, so its ed25519 index is 1
and the referenced refresh index is 2. Preserve this layout. To add instructions before
a standalone Pyth pair, rebuild it with the actual ed25519 index. Keep the pair adjacent.
Do not insert another instruction into an already built envelope.

### Transaction/resource boundaries

In the standalone planner, every generic batch is its **own transaction**, preceded only by ComputeBudget.
Never concatenate generic batches, or prepend signed refresh, ed25519, sync-native,
external reserve refresh or market-update instructions: the on-chain prefix guard
rejects them. KlendCTokenExchangeRate, Canary and ExponentTranching each get a singleton
transaction in this planner; Scope performs their required CPIs internally. Simulate the actual Scope
transaction because CPI reverts cannot be soft-skipped.

Defaults cap the sum of real ordered per-entry remaining metas at 24, CU hints at
500,000 (15,000 base plus 100,000 per local entry; CPI and signed routes reserve the
whole budget), and unique account locks at 64. Positional duplicate metas are preserved;
the transaction compiler unions writable privileges. `computeUnits(token, type)` can
supply measured hints; these are planning estimates, never execution guarantees.
Each instruction is also capped at 255 positional account references by the pinned
Kit compiler, independently of unique account locks or configurable batching budgets.

`packetBytesUpperBound` conservatively sizes v0 without LUTs, reserving an extra distinct
fee payer/signature. Oversized singletons fail explicitly rather than returning an
unusable partial plan. Configure `maxRemainingAccounts`, `maxComputeUnits`,
`maxPacketBytes` and `maxAccountLocks` within encoding limits as needed. An entry that
only fits with LUT compression can be built with the low-level builders, but is rejected
by this conservative planner: it has no payer/LUT compile context. The Exponent ALT is
used to resolve CPI accounts; it is not automatically a transaction lookup table.
Compile and check the final serialized packet (maximum 1,232 bytes), then simulate with
your actual payer, signatures and LUTs before sending. Any added instructions require
rechecking both the packet bound and Pyth instruction indices.
