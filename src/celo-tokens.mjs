/**
 * Authoritative Celo Mainnet (eip155:42220) token, protocol, and contract registry
 * for ShipBastion Stablecoin Corridors (Track 1 — Agents Open for Business).
 *
 * All addresses, EIP-712 domain names/versions, decimals, and transfer methods are
 * verified verbatim against:
 *   - https://api.x402.celo.org/supported
 *   - https://x402.celo.org/skill.md
 *   - https://api.textilecredit.com/v2/rfq/levels?chainId=42220
 *   - https://celo.blockscout.com (LimitOrderReactor & ERC-8004 IdentityRegistry)
 */

export const CELO_CHAIN_ID = 42220;
export const CELO_CAIP2 = "eip155:42220";
export const CELO_RPC_URL = process.env.CELO_RPC_URL || "https://forno.celo.org";

export const SHIPBASTION_PAY_TO = "0x4Ac77B91D00E4E7707868FfAbeF8a544637FE6b0";
export const SHIPBASTION_ORIGIN = "https://api.shipbastion.com";
export const DEFAULT_ATTRIBUTION_TAG = process.env.CELO_ATTRIBUTION_TAG || "celo_e99952ade61c";

export const OFFICIAL_CELO_FACILITATOR = "https://api.x402.celo.org";
export const TEXTILE_FX_API_BASE = "https://api.textilecredit.com";

export const CELO_CONTRACTS = Object.freeze({
  TEXTILE_LIMIT_ORDER_REACTOR: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3",
  PERMIT2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  ERC8004_IDENTITY_REGISTRY: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  ERC8004_REPUTATION_REGISTRY: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  SELF_AGENT_REGISTRY: "0xaC3DF9ABf80d0F5c020C06B04Cced27763355944",
});

/**
 * Known 18-decimal Celo fee-currency adapters that report the same name()/symbol()
 * as native 6-decimal USDT/USAT and MUST NEVER be used for x402 or Textile FX quotes.
 */
export const FORBIDDEN_FEE_ADAPTERS = new Set([
  "0x0e2a3e05bc9a16f5292a6170456a710cb89c6f72", // USDT 18-dec fee adapter trap
  "0x0357ee22278c922e1d36cfe6b899269b161880c4", // USAT 18-dec fee adapter trap
]);

/**
 * Authoritative Celo Mainnet x402 + Textile FX assets.
 * Note: extra.name is the EIP-712 signing domain name (NOT the ticker symbol).
 */
export const CELO_ASSETS = Object.freeze({
  USDT: Object.freeze({
    symbol: "USDT",
    asset: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
    decimals: 6,
    assetTransferMethod: "eip3009",
    eip2612GasSponsoring: false,
    extra: Object.freeze({ name: "Tether USD", version: "1", assetTransferMethod: "eip3009" }),
    isLocalCurrency: false,
    textileCorridorWithUsdt: false,
  }),
  USDC: Object.freeze({
    symbol: "USDC",
    asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C",
    decimals: 6,
    assetTransferMethod: "eip3009",
    eip2612GasSponsoring: false,
    extra: Object.freeze({ name: "USDC", version: "2", assetTransferMethod: "eip3009" }),
    isLocalCurrency: false,
    textileCorridorWithUsdt: true,
  }),
  USAT: Object.freeze({
    symbol: "USAT",
    asset: "0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771",
    decimals: 6,
    assetTransferMethod: "eip3009",
    eip2612GasSponsoring: false,
    extra: Object.freeze({ name: "Tether America USD", version: "1", assetTransferMethod: "eip3009" }),
    isLocalCurrency: false,
    textileCorridorWithUsdt: false,
  }),
  wBRL: Object.freeze({
    symbol: "wBRL",
    asset: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0",
    decimals: 18,
    assetTransferMethod: "permit2",
    eip2612GasSponsoring: true,
    extra: Object.freeze({ name: "Real Brasileño", version: "1", assetTransferMethod: "permit2" }),
    isLocalCurrency: true,
    textileCorridorWithUsdt: true,
    fallbackPerUsd: 5.66,
  }),
  wARS: Object.freeze({
    symbol: "wARS",
    asset: "0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D",
    decimals: 18,
    assetTransferMethod: "permit2",
    eip2612GasSponsoring: true,
    extra: Object.freeze({ name: "Peso Argentino", version: "1", assetTransferMethod: "permit2" }),
    isLocalCurrency: true,
    textileCorridorWithUsdt: true,
    fallbackPerUsd: 1749.0,
  }),
  cNGN: Object.freeze({
    symbol: "cNGN",
    asset: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f",
    decimals: 6,
    assetTransferMethod: "permit2",
    // cNGN has NO EIP-2612 permit() — per x402.celo.org/skill.md, NEVER advertise eip2612GasSponsoring on cNGN-only routes
    eip2612GasSponsoring: false,
    extra: Object.freeze({ name: "cNGN", version: "1", assetTransferMethod: "permit2" }),
    isLocalCurrency: true,
    textileCorridorWithUsdt: true,
    fallbackPerUsd: 1439.0,
  }),
  wMXN: Object.freeze({
    symbol: "wMXN",
    asset: "0x337E7456B420bD3481e7FA61fA9850343d610d34",
    decimals: 18,
    assetTransferMethod: "permit2",
    eip2612GasSponsoring: true,
    extra: Object.freeze({ name: "Peso Mexicano", version: "1", assetTransferMethod: "permit2" }),
    isLocalCurrency: true,
    textileCorridorWithUsdt: false,
    fallbackPerUsd: 20.4,
  }),
  wCOP: Object.freeze({
    symbol: "wCOP",
    asset: "0x8a1D45e102e886510e891d2Ec656a708991e2D76",
    decimals: 18,
    assetTransferMethod: "permit2",
    eip2612GasSponsoring: true,
    extra: Object.freeze({ name: "Peso Colombiano", version: "1", assetTransferMethod: "permit2" }),
    isLocalCurrency: true,
    textileCorridorWithUsdt: false,
    fallbackPerUsd: 4350.0,
  }),
});

export const ASSET_BY_ADDRESS = new Map(
  Object.values(CELO_ASSETS).map((a) => [a.asset.toLowerCase(), a])
);

export function resolveCeloAsset(symbolOrAddress) {
  const raw = String(symbolOrAddress || "").trim();
  if (!raw) throw new Error("Empty Celo asset identifier");
  if (FORBIDDEN_FEE_ADAPTERS.has(raw.toLowerCase())) {
    throw new Error(
      `Refusing 18-decimal Celo fee-currency adapter ${raw}; use the canonical 6-decimal token contract`
    );
  }
  if (CELO_ASSETS[raw]) return CELO_ASSETS[raw];
  const byCase = Object.values(CELO_ASSETS).find(
    (a) => a.symbol.toLowerCase() === raw.toLowerCase()
  );
  if (byCase) return byCase;
  const byAddr = ASSET_BY_ADDRESS.get(raw.toLowerCase());
  if (byAddr) return byAddr;
  throw new Error(`Unsupported Celo asset '${raw}'. Supported: ${Object.keys(CELO_ASSETS).join(", ")}`);
}

/**
 * Convert a human decimal amount (string or finite positive number) to exact base-10
 * atomic units without IEEE-754 precision loss for 18-decimal tokens.
 */
export function toAtomicUnits(humanAmount, decimals) {
  if (typeof humanAmount === "number" && (!Number.isFinite(humanAmount) || humanAmount <= 0)) {
    throw new Error(`Invalid humanAmount: ${humanAmount}`);
  }
  const str = typeof humanAmount === "number" ? humanAmount.toFixed(Math.min(decimals, 8)) : String(humanAmount).trim();
  if (!/^\d+(?:\.\d+)?$/.test(str)) {
    throw new Error(`Invalid decimal string '${str}'`);
  }
  const [whole, frac = ""] = str.split(".");
  const paddedFrac = (frac + "0".repeat(decimals)).slice(0, decimals);
  const raw = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFrac || "0");
  if (raw <= 0n) throw new Error(`Amount rounds to 0 atomic units for ${decimals} decimals`);
  return raw.toString(10);
}

/**
 * Format base-10 atomic units into a clean human decimal string.
 */
export function fromAtomicUnits(atomicStr, decimals, maxFrac = 6) {
  const val = BigInt(String(atomicStr));
  const scale = 10n ** BigInt(decimals);
  const whole = val / scale;
  const rem = val % scale;
  if (rem === 0n) return whole.toString(10);
  const fracFull = rem.toString(10).padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  return fracFull ? `${whole.toString(10)}.${fracFull}` : whole.toString(10);
}
