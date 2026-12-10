import {
  AccountMeta,
  AccountRole,
  Address,
  fetchEncodedAccount,
  getAddressDecoder,
  GetAccountInfoApi,
  Rpc,
  address,
} from '@solana/kit';
import {
  WHIRLPOOL_DISCRIMINATOR,
  getWhirlpoolDecoder,
  getWhirlpoolSize,
} from '../@codegen/kliquidity/accounts/whirlpool';

/**
 * CPI account reader pinned to scope-private 1b3d8cf36285b5cac38fd217624d6fde77efab23:
 * exponent-itf/src/state.rs (MarketCpiConfig) and exponent-itf/src/lib.rs (UpdateMarket).
 * Returns extras only: the caller must prepend the mapped market as writable.
 */
export async function getExponentRefreshAccounts(rpc: Rpc<GetAccountInfoApi>, market: Address): Promise<AccountMeta[]> {
  const program = address('XPTrnchoawiUc9iYJrpfchS8vgr8Y5X2QGBdHPXukty');
  const account = await fetchEncodedAccount(rpc, market);
  if (
    !account.exists ||
    account.programAddress !== program ||
    account.data.length < 1293 ||
    ![119, 38, 120, 122, 60, 24, 58, 160].every((v, i) => account.data[i] === v)
  )
    throw Error(`Invalid Exponent market ${market}`);
  const data = account.data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = getAddressDecoder();
  // Body offsets 0, 64 and 224; discriminator adds 8. The fixed body is 1273 bytes.
  const lookupTable = decoder.decode(data, 8);
  const syProgram = decoder.decode(data, 72);
  const storage = decoder.decode(data, 232);
  let offset = 1281;
  const readLength = () => {
    if (offset + 4 > data.length) throw Error('Truncated Exponent market layout');
    const n = view.getUint32(offset, true);
    offset += 4;
    return n;
  };
  for (let i = 0; i < 2; i++) {
    const length = readLength();
    offset += length * 32;
    if (offset > data.length) throw Error('Truncated Exponent market roles');
  }
  const count = readLength();
  if (offset + count * 3 > data.length) throw Error('Truncated Exponent CPI accounts');
  // ALT ProgramState::LookupTable is bincode u32=1; metadata is 56 bytes.
  // authority is Option<Pubkey> with its one-byte tag at 21, not an arbitrary padding byte.
  // Scope uses the table as CPI data, not as a transaction LUT: do not filter by activation slot.
  const alt = await fetchEncodedAccount(rpc, lookupTable);
  if (
    !alt.exists ||
    alt.programAddress !== address('AddressLookupTab1e1111111111111111111111111') ||
    alt.data.length < 56 ||
    (alt.data.length - 56) % 32 !== 0 ||
    alt.data.length > 56 + 256 * 32 ||
    alt.data[21] > 1 ||
    ![1, 0, 0, 0].every((v, i) => alt.data[i] === v)
  )
    throw Error(`Invalid Exponent lookup table ${lookupTable}`);
  const result: AccountMeta[] = [
    { address: storage, role: AccountRole.WRITABLE },
    { address: lookupTable, role: AccountRole.READONLY },
    { address: syProgram, role: AccountRole.READONLY },
    { address: address('3mBi7DRWMdTdDghA1cVLrwDKAgDo7UTDWoeik4GkXCsf'), role: AccountRole.READONLY },
    { address: program, role: AccountRole.READONLY },
  ];
  for (let i = 0; i < count; i++, offset += 3) {
    const index = data[offset],
      signer = data[offset + 1],
      writable = data[offset + 2];
    if (signer !== 0) throw Error('Exponent CPI account requires a signer; Scope cannot sign');
    if (writable > 1) throw Error('Invalid Exponent CPI writable flag');
    if (56 + (index + 1) * 32 > alt.data.length) throw Error(`Exponent LUT index ${index} out of bounds`);
    result.push({
      address: decoder.decode(alt.data, 56 + index * 32),
      role: writable ? AccountRole.WRITABLE : AccountRole.READONLY,
    });
  }
  return result;
}

/**
 * Canary program is selected from the validated mapped feed owner (mainnet or staging).
 * canary-itf/src/accounts.rs: 192-byte zero-copy body, exp at body byte 58.
 * Scope's validate_price_account accepts trailing allocation and exp <= 18; status is not gated.
 */
export async function getCanaryRefreshAccounts(rpc: Rpc<GetAccountInfoApi>, feed: Address): Promise<AccountMeta[]> {
  const account = await fetchEncodedAccount(rpc, feed);
  const owners: Address[] = [
    address('CanarFxHDSnbrPmrE79Qq6hL2p7ZMyyV4ZLTKQ6g7tpK'),
    address('sCanpzodQ7MEC7mpi7ehMtYEkbindzjJQE3JQMAo7fR'),
  ];
  if (
    !account.exists ||
    !owners.includes(account.programAddress) ||
    account.data.length < 200 ||
    account.data[66] > 18 ||
    ![189, 103, 252, 23, 152, 35, 243, 156].every((v, i) => account.data[i] === v)
  ) {
    throw Error(`Invalid Canary PriceFeed account ${feed}`);
  }
  return [{ address: account.programAddress, role: AccountRole.READONLY }];
}

/** Canonical LbPair layout from scope's lb-clmm-itf. */
export async function getMeteoraRefreshAccounts(rpc: Rpc<GetAccountInfoApi>, pool: Address): Promise<AccountMeta[]> {
  const account = await fetchEncodedAccount(rpc, pool);
  const discriminator = [33, 11, 49, 98, 181, 101, 177, 13];
  if (
    !account.exists ||
    account.programAddress !== address('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo') ||
    account.data.length < 904 ||
    !discriminator.every((v, i) => account.data[i] === v)
  ) {
    throw Error(`Invalid Meteora LbPair account ${pool}`);
  }
  const decoder = getAddressDecoder();
  return [88, 120].map((offset) => ({ address: decoder.decode(account.data, offset), role: AccountRole.READONLY }));
}

/** Canonical Whirlpool layout (8-byte discriminator included). */
export async function getOrcaRefreshAccounts(rpc: Rpc<GetAccountInfoApi>, pool: Address): Promise<AccountMeta[]> {
  const account = await fetchEncodedAccount(rpc, pool);
  if (
    !account.exists ||
    account.programAddress !== address('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc') ||
    account.data.length < getWhirlpoolSize() ||
    !WHIRLPOOL_DISCRIMINATOR.every((v, i) => account.data[i] === v)
  ) {
    throw Error(`Invalid Orca Whirlpool account ${pool}`);
  }
  const { tokenMintA, tokenMintB } = getWhirlpoolDecoder().decode(account.data);
  return [tokenMintA, tokenMintB].map((address) => ({ address, role: AccountRole.READONLY }));
}
