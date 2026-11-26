/**
 * ShipBastion Celo Local-Currency x402 v2 Corridor Routes (Zero npm dependencies!)
 *
 * Implements Official Track 1 Idea #5 ("Agents Open for Business"):
 *   "x402 service priced in a local currency: a pay-per-request API priced in wARS
 *    or wBRL through Celo's x402 facilitator, using Textile FX to move earnings
 *    between local stablecoins and USD₮."
 *
 * Designed as a clean zero-dependency drop-in module for `https://api.shipbastion.com`
 * AND runnable standalone via `src/standalone-server.mjs`.
 *
 * Routes exposed:
 *   - GET /v1/celo/corridor/rates                (FREE — live Textile FX Celo corridor rates & x402 local prices)
 *   - GET /v1/celo/corridor/agent.json           (FREE — ERC-8004 registration-v1 metadata manifest)
 *   - GET /v1/celo/corridor/quote                (PAID x402 v2 — wBRL / wARS Permit2 gasless + USDT / USDC / USAT)
 *   - GET /v1/celo/corridor/security-audit-local (PAID x402 v2 — EVM control-plane audit priced in wBRL / wARS / USDT)
 *   - GET /v1/celo/corridor/cngn-quote           (PAID x402 v2 — cNGN Permit2 without eip2612GasSponsoring + USDT)
 */
import {
  CELO_ASSETS,
  CELO_CAIP2,
  CELO_CHAIN_ID,
  CELO_CONTRACTS,
  CELO_RPC_URL,
  OFFICIAL_CELO_FACILITATOR,
  SHIPBASTION_ORIGIN,
  SHIPBASTION_PAY_TO,
  fromAtomicUnits,
  resolveCeloAsset,
  toAtomicUnits,
} from "./celo-tokens.mjs";
import { fetchLiveCorridorLevels, fetchLocalCurrencyUsdRates, previewCorridorSwap } from "./textile-fx-client.mjs";

const RATE_CACHE_TTL_MS = 300_000; // Matches x402 maxTimeoutSeconds=300 so signed local-currency quotes stay consistent across retries
let cachedRates = null;
let cachedRatesAt = 0;

const settledCorridorNonces = new Set();

export async function getCachedLocalRates(force = false) {
  const now = Date.now();
  if (!force && cachedRates && now - cachedRatesAt < RATE_CACHE_TTL_MS) {
    return cachedRates;
  }
  try {
    cachedRates = await fetchLocalCurrencyUsdRates();
    cachedRatesAt = now;
  } catch (err) {
    if (!cachedRates) {
      cachedRates = {
        asOf: new Date(now).toISOString(),
        source: "fallback-reference",
        perUsd: {
          USDT: 1.0,
          USDC: 1.0,
          USAT: 1.0,
          wBRL: CELO_ASSETS.wBRL.fallbackPerUsd,
          wARS: CELO_ASSETS.wARS.fallbackPerUsd,
          cNGN: CELO_ASSETS.cNGN.fallbackPerUsd,
        },
        spreadBps: {},
        liveCorridors: [],
        degradedReason: String(err?.message || err),
      };
    }
  }
  return cachedRates;
}

/**
 * Compute exact atomic amount for a USD price in any supported Celo asset
 * using live Textile FX rates (e.g., $0.01 -> ~0.0566 wBRL in 18 decimals).
 */
export function priceUsdInAssetAtomic(priceUsd, symbol, rates) {
  const asset = resolveCeloAsset(symbol);
  const perUsd = Number(rates?.perUsd?.[asset.symbol] || asset.fallbackPerUsd || 1.0);
  const localAmount = Number(priceUsd) * perUsd;
  // Round up slightly at the 4th decimal (or 6th for 6-dec USD stables) to protect against micro-slippage
  const precision = asset.decimals === 6 ? 6 : 4;
  const rounded = Math.ceil(localAmount * 10 ** precision) / 10 ** precision;
  return {
    symbol: asset.symbol,
    asset: asset.asset,
    decimals: asset.decimals,
    humanAmount: rounded.toFixed(precision),
    atomicAmount: toAtomicUnits(rounded.toFixed(precision), asset.decimals),
  };
}

/**
 * Read-only EVM security control-plane preflight via public Celo/Base/Ethereum JSON-RPC.
 * Powers /v1/celo/corridor/security-audit-local with zero external dependencies.
 */
const PUBLIC_EVM_RPCS = {
  celo: CELO_RPC_URL,
  base: "https://mainnet.base.org",
  ethereum: "https://ethereum-rpc.publicnode.com",
  arbitrum: "https://arb1.arbitrum.io/rpc",
};
const EIP1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

async function runReadOnlyControlPlaneAudit({ chain = "celo", address }) {
  const rpcUrl = PUBLIC_EVM_RPCS[chain];
  if (!rpcUrl) throw new Error(`Unsupported chain '${chain}'`);
  const t0 = Date.now();
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
    { jsonrpc: "2.0", id: 2, method: "eth_getCode", params: [address, "latest"] },
    { jsonrpc: "2.0", id: 3, method: "eth_getStorageAt", params: [address, EIP1967_IMPL_SLOT, "latest"] },
    { jsonrpc: "2.0", id: 4, method: "eth_getStorageAt", params: [address, EIP1967_ADMIN_SLOT, "latest"] },
    { jsonrpc: "2.0", id: 5, method: "eth_call", params: [{ to: address, data: "0x8da5cb5b" }, "latest"] }, // owner()
  ];
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(8000),
  });
  const arr = await res.json();
  const byId = new Map((Array.isArray(arr) ? arr : []).map((x) => [x.id, x.result]));
  const blockHex = byId.get(1);
  const code = String(byId.get(2) || "0x");
  const implRaw = String(byId.get(3) || "0x");
  const adminRaw = String(byId.get(4) || "0x");
  const ownerRaw = String(byId.get(5) || "0x");

  const decodeAddr = (hex) => {
    if (!hex || hex === "0x" || hex.length < 42) return null;
    const addr = `0x${hex.slice(-40)}`;
    return /^0x0{40}$/i.test(addr) ? null : addr;
  };
  const isContract = code.length > 2;
  const implementation = decodeAddr(implRaw);
  const proxyAdmin = decodeAddr(adminRaw);
  const owner = decodeAddr(ownerRaw);

  return {
    ok: true,
    checkedAtUtc: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    chain,
    blockNumber: blockHex ? parseInt(blockHex, 16) : null,
    address,
    isContract,
    bytecodeBytes: isContract ? (code.length - 2) / 2 : 0,
    proxy: {
      isEip1967Proxy: implementation !== null,
      implementation,
      proxyAdmin,
    },
    controlPlane: {
      owner,
      upgradeRisk: implementation ? (proxyAdmin ? "UPGRADEABLE_PROXY_ADMIN" : "UPGRADEABLE_UUPS_OR_DIRECT") : isContract ? "IMMUTABLE_OR_CUSTOM" : "EOA",
    },
    settlementCorridor: {
      pricedIn: ["wBRL", "wARS", "USDT", "USDC", "USAT"],
      treasuryAutoSweepTarget: "USDT via Textile FX LimitOrderReactor (0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3)",
    },
  };
}

/**
 * Build canonical ERC-8004 registration-v1 metadata JSON for Celo IdentityRegistry.
 */
export function buildErc8004AgentManifest(origin = SHIPBASTION_ORIGIN, agentId = null) {
  const base = origin.replace(/\/+$/, "");
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "ShipBastion Celo Corridor Agent",
    description:
      "Pay-per-request Celo x402 API priced in local stablecoins (wBRL, wARS, cNGN via Permit2 gasless sponsoring) and USD₮/USDC, with autonomous Textile FX LimitOrderReactor treasury settlement and on-chain security/FX intelligence.",
    image: "https://shipbastion.com/og-image.png",
    external_url: "https://shipbastion.com",
    services: [
      {
        name: "web",
        endpoint: `${base}/v1/celo/corridor/rates`,
      },
      {
        name: "x402-corridor-quote",
        endpoint: `${base}/v1/celo/corridor/quote`,
      },
      {
        name: "x402-security-audit-local",
        endpoint: `${base}/v1/celo/corridor/security-audit-local`,
      },
      {
        name: "x402-cngn-quote",
        endpoint: `${base}/v1/celo/corridor/cngn-quote`,
      },
      {
        name: "terms",
        endpoint: `${base}/terms`,
      },
    ],
    x402Support: true,
    active: true,
    supportedTrust: ["reputation"],
    registrations:
      agentId !== null
        ? [
            {
              agentId: Number(agentId),
              agentRegistry: `${CELO_CAIP2}:${CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY}`,
            },
          ]
        : [],
    payment: {
      network: CELO_CAIP2,
      payTo: SHIPBASTION_PAY_TO,
      facilitator: OFFICIAL_CELO_FACILITATOR,
      localCurrencies: ["wBRL", "wARS", "cNGN"],
      usdStablecoins: ["USDT", "USDC", "USAT"],
      fxSettlementReactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
    },
  };
}

export const CORRIDOR_PAID_ROUTES = Object.freeze({
  "/v1/celo/corridor/quote": {
    id: "celo-corridor-quote",
    title: "Celo Stablecoin Corridor FX Depth, Spread & Treasury Sweep Quote (wBRL / wARS / USDT)",
    description:
      "Live Textile FX LimitOrderReactor quote, multi-level liquidity depth, spread bps, and net settlement calculation across Celo local stablecoins (wBRL, wARS, cNGN) and USD₮. Priced natively in wBRL, wARS (gasless Permit2), USDT, USDC, and USAT.",
    priceUsd: 0.01,
    category: "defi",
    acceptedSymbols: ["wBRL", "wARS", "USDT", "USDC", "USAT"],
    advertiseEip2612GasSponsoring: true,
    validate: async (params = {}) => {
      const sell = String(params.sell || "wBRL").trim();
      const buy = String(params.buy || "USDT").trim();
      const sellAsset = resolveCeloAsset(sell);
      const buyAsset = resolveCeloAsset(buy);
      if (sellAsset.symbol === buyAsset.symbol) {
        throw new Error("sell and buy assets must differ");
      }
      const amount = Number(params.amount || (sellAsset.symbol === "wBRL" ? 6 : sellAsset.symbol === "wARS" ? 2000 : sellAsset.symbol === "cNGN" ? 1500 : 1));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
        throw new Error("amount must be a finite positive number <= 10,000,000");
      }
      return { sell: sellAsset.symbol, buy: buyAsset.symbol, amount };
    },
    run: async ({ sell, buy, amount }) => {
      const [preview, levels] = await Promise.all([
        previewCorridorSwap({ sellSymbol: sell, buySymbol: buy, sellAmountHuman: amount }),
        fetchLiveCorridorLevels(CELO_CHAIN_ID),
      ]);
      const pairRow = levels.pairs.find((p) => p.sellSymbol === sell && p.buySymbol === buy) || null;
      return {
        ok: true,
        quotedAtUtc: new Date().toISOString(),
        network: CELO_CAIP2,
        reactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
        preview,
        orderbookDepth: pairRow
          ? {
              minSellHuman: pairRow.minSellHuman,
              maxSellHuman: pairRow.maxSellHuman,
              topRate: pairRow.topRate,
              deepRate: pairRow.deepRate,
              depthSlippageBps: pairRow.depthSlippageBps,
              levelCount: pairRow.levelCount,
            }
          : null,
      };
    },
  },
  "/v1/celo/corridor/security-audit-local": {
    id: "celo-security-audit-local",
    title: "ShipBastion EVM Control-Plane & Proxy Security Audit (Priced in wBRL / wARS / USDT)",
    description:
      "Read-only on-chain EIP-1967 proxy slot, owner/admin control-plane, and upgrade-risk audit on Celo, Base, Ethereum, or Arbitrum — priced natively in Brazilian Real (wBRL), Argentine Peso (wARS) via gasless Permit2, or USD₮/USDC.",
    priceUsd: 0.02,
    category: "security",
    acceptedSymbols: ["wBRL", "wARS", "USDT", "USDC", "USAT"],
    advertiseEip2612GasSponsoring: true,
    validate: async (params = {}) => {
      const chain = String(params.chain || "celo").toLowerCase().trim();
      if (!PUBLIC_EVM_RPCS[chain]) {
        throw new Error(`Unsupported chain '${chain}'. Allowed: ${Object.keys(PUBLIC_EVM_RPCS).join(", ")}`);
      }
      const address = String(params.address || "").trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
        throw new Error("Missing or invalid required query parameter: address (0x... 40-hex EVM address)");
      }
      return { chain, address };
    },
    run: async ({ chain, address }) => runReadOnlyControlPlaneAudit({ chain, address }),
  },
  "/v1/celo/corridor/cngn-quote": {
    id: "celo-corridor-cngn-quote",
    title: "Nigeria cNGN <-> USD₮ Celo Textile FX Corridor Quote (Priced in cNGN / USDT)",
    description:
      "Live cNGN <-> USD₮ Textile FX quote & liquidity depth on Celo Mainnet. Priced natively in 6-decimal cNGN (Permit2, no EIP-2612 permit) and USD₮.",
    priceUsd: 0.01,
    category: "defi",
    acceptedSymbols: ["cNGN", "USDT"],
    // CRITICAL per x402.celo.org/skill.md: cNGN has NO EIP-2612 permit() — do NOT advertise eip2612GasSponsoring!
    advertiseEip2612GasSponsoring: false,
    validate: async (params = {}) => {
      const direction = String(params.direction || "cNGN->USDT").trim();
      if (direction !== "cNGN->USDT" && direction !== "USDT->cNGN") {
        throw new Error("direction must be 'cNGN->USDT' or 'USDT->cNGN'");
      }
      const amount = Number(params.amount || (direction === "cNGN->USDT" ? 1500 : 1));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
        throw new Error("amount must be a finite positive number");
      }
      return { direction, amount };
    },
    run: async ({ direction, amount }) => {
      const [sell, buy] = direction.split("->");
      const preview = await previewCorridorSwap({ sellSymbol: sell, buySymbol: buy, sellAmountHuman: amount });
      return {
        ok: true,
        quotedAtUtc: new Date().toISOString(),
        network: CELO_CAIP2,
        corridor: direction,
        reactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
        preview,
      };
    },
  },
});

/**
 * Build a spec-compliant Celo x402 v2 402 challenge with dynamic local-currency
 * pricing (wBRL/wARS/cNGN Permit2 + USDT/USDC/USAT EIP-3009).
 */
export async function buildCorridor402Challenge(routePath, origin = SHIPBASTION_ORIGIN) {
  const spec = CORRIDOR_PAID_ROUTES[routePath];
  if (!spec) return null;
  const rates = await getCachedLocalRates();
  const fullUrl = `${origin.replace(/\/+$/, "")}${routePath}`;

  const accepts = spec.acceptedSymbols.map((sym) => {
    const meta = resolveCeloAsset(sym);
    const priced = priceUsdInAssetAtomic(spec.priceUsd, sym, rates);
    return {
      scheme: "exact",
      network: CELO_CAIP2,
      amount: priced.atomicAmount,
      maxAmountRequired: priced.atomicAmount,
      asset: meta.asset,
      payTo: SHIPBASTION_PAY_TO,
      maxTimeoutSeconds: 300,
      extra: { ...meta.extra },
    };
  });

  const extensions = {
    bazaar: {
      info: {
        title: spec.title,
        description: spec.description,
        category: spec.category,
        fxRatesAsOf: rates.asOf,
        treasuryReactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
      },
    },
  };

  if (spec.advertiseEip2612GasSponsoring) {
    extensions.eip2612GasSponsoring = {
      info: {
        description: "The facilitator sponsors the EIP-2612 permit to Permit2.",
        version: "1",
      },
    };
  }

  const challenge = {
    x402Version: 2,
    error: `Payment Required (Celo Mainnet ${spec.acceptedSymbols.join(" / ")} via x402 v2)`,
    resource: {
      url: fullUrl,
      description: spec.description,
      mimeType: "application/json",
    },
    accepts,
    extensions,
  };
  const headerBase64 = Buffer.from(JSON.stringify(challenge), "utf8").toString("base64");
  return { challenge, headerBase64, rates };
}

/**
 * Validate BOTH EIP-3009 (`payload.authorization`) and Permit2 (`payload.permit2Authorization`)
 * payment payloads locally before forwarding to https://api.x402.celo.org/verify & /settle.
 */
export function inspectCeloPaymentPayload(paymentPayload, acceptedOffer) {
  const transferMethod = acceptedOffer?.extra?.assetTransferMethod || "eip3009";
  const requiredAmount = BigInt(String(acceptedOffer.amount || acceptedOffer.maxAmountRequired || "0"));
  const nowSec = Math.floor(Date.now() / 1000);

  if (transferMethod === "permit2") {
    const p2 = paymentPayload?.payload?.permit2Authorization;
    if (!p2 || typeof p2 !== "object") {
      return { ok: false, error: "Missing Permit2 authorization payload (payload.permit2Authorization)" };
    }
    const to = String(p2.witness?.to || p2.to || "").toLowerCase();
    if (to !== SHIPBASTION_PAY_TO.toLowerCase()) {
      return { ok: false, error: `Invalid Permit2 witness.to recipient: expected ${SHIPBASTION_PAY_TO}` };
    }
    const token = String(p2.permitted?.token || "").toLowerCase();
    if (token !== acceptedOffer.asset.toLowerCase()) {
      return { ok: false, error: `Permit2 permitted.token mismatch: expected ${acceptedOffer.asset}` };
    }
    let amt = 0n;
    try { amt = BigInt(String(p2.permitted?.amount || "0")); } catch { amt = 0n; }
    if (amt < requiredAmount) {
      return { ok: false, error: `Insufficient Permit2 amount: need >= ${requiredAmount.toString()}` };
    }
    if (Number(p2.deadline || 0) <= nowSec) {
      return { ok: false, error: "Permit2 authorization expired (deadline <= now)" };
    }
    const payer = String(p2.from || "").toLowerCase();
    const nonce = String(p2.nonce || "").toLowerCase();
    return {
      ok: true,
      method: "permit2",
      payer: payer || null,
      nonceKey: payer && nonce ? `permit2:${payer}:${nonce}` : null,
    };
  }

  // Standard EIP-3009 (USDT, USDC, USAT)
  const auth = paymentPayload?.payload?.authorization;
  if (!auth || typeof auth !== "object") {
    return { ok: false, error: "Missing EIP-3009 authorization payload (payload.authorization)" };
  }
  if (String(auth.to || "").toLowerCase() !== SHIPBASTION_PAY_TO.toLowerCase()) {
    return { ok: false, error: `Invalid payTo recipient: expected ${SHIPBASTION_PAY_TO}` };
  }
  let amt = 0n;
  try { amt = BigInt(String(auth.value || "0")); } catch { amt = 0n; }
  if (amt < requiredAmount) {
    return { ok: false, error: `Insufficient EIP-3009 amount: need >= ${requiredAmount.toString()}` };
  }
  if (Number(auth.validBefore || 0) <= nowSec) {
    return { ok: false, error: "EIP-3009 authorization expired (validBefore <= now)" };
  }
  const payer = String(auth.from || "").toLowerCase();
  const nonce = String(auth.nonce || "").toLowerCase();
  return {
    ok: true,
    method: "eip3009",
    payer: payer || null,
    nonceKey: payer && nonce ? `eip3009:${payer}:${nonce}` : null,
  };
}

function parsePaymentHeader(rawHeader) {
  if (!rawHeader || typeof rawHeader !== "string") return null;
  const trimmed = rawHeader.trim();
  for (const fn of [
    () => JSON.parse(Buffer.from(trimmed, "base64").toString("utf8")),
    () => JSON.parse(trimmed),
  ]) {
    try {
      const obj = fn();
      if (obj && typeof obj === "object") return obj;
    } catch {}
  }
  return null;
}

async function callOfficialCeloFacilitator(action, { paymentPayload, accepted }) {
  const apiKey = String(process.env.X402_CELO_API_KEY || process.env.CELO_X402_API_KEY || "").trim();
  const headers = { "content-type": "application/json", accept: "application/json" };
  if (apiKey) headers["X-API-Key"] = apiKey;
  const res = await fetch(`${OFFICIAL_CELO_FACILITATOR}/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: accepted }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, facilitator: OFFICIAL_CELO_FACILITATOR, json, text };
}

/**
 * Unified HTTP request handler for all `/v1/celo/corridor/*` routes.
 * Returns `{ status, headers, body }` or `null` if the path does not match.
 */
export async function handleCeloCorridorRequest({
  cleanPath = "",
  effectiveMethod = "GET",
  origin = SHIPBASTION_ORIGIN,
  qParams = new URLSearchParams(),
  webHeaders = new Headers(),
  agentId = process.env.CELO_ERC8004_AGENT_ID ? Number(process.env.CELO_ERC8004_AGENT_ID) : null,
} = {}) {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT, X-PAYMENT-SIGNATURE",
    "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };

  if (cleanPath === "/v1/celo/corridor/rates") {
    if (effectiveMethod === "OPTIONS") return { status: 204, headers: cors, body: "" };
    const rates = await getCachedLocalRates(qParams.get("refresh") === "1");
    const routePrices = {};
    for (const [path, spec] of Object.entries(CORRIDOR_PAID_ROUTES)) {
      routePrices[path] = {
        priceUsd: spec.priceUsd,
        gaslessPermit2: spec.advertiseEip2612GasSponsoring,
        accepts: spec.acceptedSymbols.map((sym) => priceUsdInAssetAtomic(spec.priceUsd, sym, rates)),
      };
    }
    return {
      status: 200,
      headers: cors,
      body: JSON.stringify({
        ok: true,
        network: CELO_CAIP2,
        payTo: SHIPBASTION_PAY_TO,
        facilitator: OFFICIAL_CELO_FACILITATOR,
        textileReactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
        erc8004IdentityRegistry: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
        rates,
        routePrices,
      }),
    };
  }

  if (cleanPath === "/v1/celo/corridor/agent.json") {
    if (effectiveMethod === "OPTIONS") return { status: 204, headers: cors, body: "" };
    return {
      status: 200,
      headers: cors,
      body: JSON.stringify(buildErc8004AgentManifest(origin, agentId), null, 2),
    };
  }

  const spec = CORRIDOR_PAID_ROUTES[cleanPath];
  if (!spec) return null;

  const method = String(effectiveMethod || "GET").toUpperCase();
  if (method === "OPTIONS") return { status: 204, headers: cors, body: "" };
  if (method !== "GET" && method !== "HEAD") {
    return { status: 405, headers: cors, body: JSON.stringify({ ok: false, error: `Use GET ${cleanPath}` }) };
  }

  const { challenge, headerBase64 } = await buildCorridor402Challenge(cleanPath, origin);
  const query = qParams && typeof qParams.entries === "function" ? Object.fromEntries(qParams.entries()) : {};
  const rawPayHeader =
    (webHeaders && typeof webHeaders.get === "function"
      ? webHeaders.get("payment-signature") || webHeaders.get("x-payment-signature") || webHeaders.get("x-payment")
      : "") || "";

  if (!rawPayHeader) {
    if (Object.keys(query).length > 0) {
      try {
        await spec.validate(query);
      } catch (e) {
        return { status: 400, headers: cors, body: JSON.stringify({ ok: false, error: String(e?.message || e) }) };
      }
    }
    const hdrs402 = { ...cors, "PAYMENT-REQUIRED": headerBase64 };
    return { status: 402, headers: hdrs402, body: method === "HEAD" ? "" : JSON.stringify(challenge) };
  }

  let validated;
  try {
    validated = await spec.validate(query);
  } catch (e) {
    return {
      status: 400,
      headers: cors,
      body: JSON.stringify({
        ok: false,
        settled: false,
        error: `Input rejected before settlement (zero charge): ${String(e?.message || e)}`,
      }),
    };
  }

  const paymentPayload = parsePaymentHeader(rawPayHeader);
  const claimedAsset = String(
    paymentPayload?.accepted?.asset ||
      paymentPayload?.payload?.permit2Authorization?.permitted?.token ||
      paymentPayload?.payload?.asset ||
      ""
  ).toLowerCase();
  const acceptedBase =
    paymentPayload && claimedAsset
      ? challenge.accepts.find((a) => a.asset.toLowerCase() === claimedAsset) || null
      : null;

  // If rates rolled over right as the client signed a local-currency quote, honor the signed quote
  // amount within a tight 2% FX drift band so valid x402 payments never fail on cache expiry.
  let accepted = acceptedBase;
  if (acceptedBase && paymentPayload?.accepted?.amount) {
    try {
      const signedAmt = BigInt(String(paymentPayload.accepted.amount));
      const spotAmt = BigInt(String(acceptedBase.amount));
      const minAllowed = (spotAmt * 98n) / 100n;
      if (signedAmt >= minAllowed && signedAmt < spotAmt) {
        accepted = {
          ...acceptedBase,
          amount: signedAmt.toString(10),
          maxAmountRequired: signedAmt.toString(10),
        };
      }
    } catch {}
  }

  if (!paymentPayload || !accepted) {
    return {
      status: 402,
      headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
      body: JSON.stringify({ ...challenge, error: "Invalid or unsupported Celo corridor x402 payment header" }),
    };
  }

  const localCheck = inspectCeloPaymentPayload(paymentPayload, accepted);
  if (!localCheck.ok) {
    return {
      status: 402,
      headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
      body: JSON.stringify({ ...challenge, error: localCheck.error }),
    };
  }
  if (localCheck.nonceKey && settledCorridorNonces.has(localCheck.nonceKey)) {
    return {
      status: 402,
      headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
      body: JSON.stringify({ ...challenge, error: "Payment authorization nonce replay detected" }),
    };
  }

  const verifyRes = await callOfficialCeloFacilitator("verify", { paymentPayload, accepted });
  if (!verifyRes.ok || !verifyRes.json?.isValid) {
    const reason = verifyRes.json?.invalidReason || verifyRes.json?.error || `HTTP ${verifyRes.status}`;
    return {
      status: 402,
      headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
      body: JSON.stringify({ ...challenge, error: `Payment verification failed: ${reason}`, invalidReason: reason }),
    };
  }

  let data;
  try {
    data = await spec.run(validated);
  } catch (e) {
    return {
      status: 500,
      headers: cors,
      body: JSON.stringify({ ok: false, settled: false, error: `Execution failed prior to settlement: ${String(e?.message || e)}` }),
    };
  }

  const settleRes = await callOfficialCeloFacilitator("settle", { paymentPayload, accepted });
  if (!settleRes.ok || settleRes.json?.success === false) {
    const reason = settleRes.json?.errorReason || settleRes.json?.error || `HTTP ${settleRes.status}`;
    return {
      status: 402,
      headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
      body: JSON.stringify({ ...challenge, error: `Settlement failed: ${reason}`, detail: reason }),
    };
  }

  if (localCheck.nonceKey) settledCorridorNonces.add(localCheck.nonceKey);
  const receiptHeader = Buffer.from(JSON.stringify(settleRes.json || { success: true }), "utf8").toString("base64");
  const paidAssetMeta = resolveCeloAsset(accepted.asset);
  return {
    status: 200,
    headers: {
      ...cors,
      "PAYMENT-RESPONSE": receiptHeader,
      "X-PAYMENT-RESPONSE": receiptHeader,
    },
    body: JSON.stringify({
      ok: true,
      network: CELO_CAIP2,
      paidAsset: paidAssetMeta.symbol,
      paidAmountHuman: fromAtomicUnits(accepted.amount, paidAssetMeta.decimals, 6),
      transferMethod: localCheck.method,
      facilitator: settleRes.facilitator,
      settlementTx: settleRes.json?.transaction || settleRes.json?.txHash || null,
      data,
    }),
  };
}
