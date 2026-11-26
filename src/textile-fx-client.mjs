/**
 * Textile FX v2 RFQ Client & ERC-8021-Attributed Celo Mainnet Executor
 *
 * Implements the complete official Textile FX v2 RFQ lifecycle on Celo Mainnet (42220):
 *   1. GET  /v2/rfq/levels?chainId=42220        (free, keyless live orderbook ladder)
 *   2. POST /v2/rfq/preview                     (free, keyless indicative quote)
 *   3. EIP-712 Textile Taker Control v1 proof   (keyless wallet auth, 12h validity)
 *   4. POST /v2/rfq/request                     (firm quote + signed LimitOrderReactor calldata, 75s timeout)
 *   5. Standing allowance check + attributed    (wraps viem wallet with @celo/attribution-tags withAttribution)
 *      LimitOrderReactor execution              (0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3)
 *   6. POST /v2/rfq/{rfqId}/submit              (report txHash via X-Rfq-Claim or Bearer key)
 *   7. On-chain ERC-8021 tag verification       (verifyTx from @celo/attribution-tags)
 */
import crypto from "node:crypto";
import {
  CELO_ASSETS,
  CELO_CHAIN_ID,
  CELO_CONTRACTS,
  TEXTILE_FX_API_BASE,
  fromAtomicUnits,
  resolveCeloAsset,
  toAtomicUnits,
} from "./celo-tokens.mjs";

export const ERC20_MIN_ABI = Object.freeze([
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
]);

export const TAKER_CONTROL_EIP712_TYPES = {
  TakerControl: [
    { name: "taker", type: "address" },
    { name: "chainId", type: "uint256" },
    { name: "nonce", type: "bytes32" },
    { name: "issuedAt", type: "uint256" },
  ],
};

export function getTakerControlDomain(chainId = CELO_CHAIN_ID) {
  return {
    name: "Textile Taker Control",
    version: "1",
    chainId: Number(chainId),
  };
}

/**
 * Decode Textile FX RAY-scaled (1e27) rate string into a floating-point rate.
 */
export function decodeRateRay(rateRayStr) {
  if (!rateRayStr) return null;
  try {
    const ray = BigInt(String(rateRayStr));
    // Keep 9 digits of precision: (ray * 1e9 / 1e27) / 1e9
    return Number((ray * 1_000_000_000n) / 10n ** 27n) / 1e9;
  } catch {
    return null;
  }
}

/**
 * Fetch live Textile FX v2 RFQ orderbook levels on Celo Mainnet (free, no auth).
 */
export async function fetchLiveCorridorLevels(chainId = CELO_CHAIN_ID, { timeoutMs = 10_000 } = {}) {
  const url = `${TEXTILE_FX_API_BASE}/v2/rfq/levels?chainId=${Number(chainId)}`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "ShipBastion-CeloCorridor/1.0" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Textile FX /v2/rfq/levels HTTP ${res.status}`);
  }
  const json = await res.json();
  const pairsRaw = json?.data?.pairs || [];
  const pairs = pairsRaw
    .filter((p) => Array.isArray(p.levels) && p.levels.length > 0)
    .map((p) => {
      let sellMeta = null;
      let buyMeta = null;
      try { sellMeta = resolveCeloAsset(p.sellToken); } catch {}
      try { buyMeta = resolveCeloAsset(p.buyToken); } catch {}
      const top = p.levels[0];
      const deep = p.levels[p.levels.length - 1];
      const topSell = Number(fromAtomicUnits(top.sellAmount, p.sellDecimals, 8));
      const topBuy = Number(fromAtomicUnits(top.buyAmount, p.buyDecimals, 8));
      const deepSell = Number(fromAtomicUnits(deep.sellAmount, p.sellDecimals, 8));
      const deepBuy = Number(fromAtomicUnits(deep.buyAmount, p.buyDecimals, 8));
      const topRate = topSell > 0 ? topBuy / topSell : 0;
      const deepRate = deepSell > 0 ? deepBuy / deepSell : 0;
      const depthSlippageBps =
        topRate > 0 ? Number((((topRate - deepRate) / topRate) * 10_000).toFixed(2)) : 0;
      return {
        pair: `${sellMeta?.symbol || p.sellToken.slice(0, 10)}/${buyMeta?.symbol || p.buyToken.slice(0, 10)}`,
        sellSymbol: sellMeta?.symbol || null,
        buySymbol: buyMeta?.symbol || null,
        sellToken: p.sellToken,
        buyToken: p.buyToken,
        sellDecimals: p.sellDecimals,
        buyDecimals: p.buyDecimals,
        minSellHuman: fromAtomicUnits(p.minSellAmount, p.sellDecimals, 6),
        maxSellHuman: fromAtomicUnits(p.maxSellAmount, p.sellDecimals, 4),
        topSellHuman: fromAtomicUnits(top.sellAmount, p.sellDecimals, 6),
        topBuyHuman: fromAtomicUnits(top.buyAmount, p.buyDecimals, 6),
        topRate: Number(topRate.toFixed(8)),
        deepRate: Number(deepRate.toFixed(8)),
        depthSlippageBps,
        levelCount: p.levels.length,
        levels: p.levels,
      };
    });

  return {
    chainId: Number(json?.data?.chainId || chainId),
    asOf: json?.data?.asOf || new Date().toISOString(),
    reactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
    pairCount: pairs.length,
    pairs,
  };
}

/**
 * Derive live local-token-per-1-USD rates directly from Textile FX USDT pairs
 * so x402 API routes price dynamically in wBRL, wARS, and cNGN.
 */
export async function fetchLocalCurrencyUsdRates() {
  const book = await fetchLiveCorridorLevels(CELO_CHAIN_ID);
  const rates = {
    asOf: book.asOf,
    source: `${TEXTILE_FX_API_BASE}/v2/rfq/levels?chainId=${CELO_CHAIN_ID}`,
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
  };

  const byKey = new Map(book.pairs.map((p) => [`${p.sellSymbol}->${p.buySymbol}`, p]));
  for (const local of ["wBRL", "wARS", "cNGN", "USDC"]) {
    const buyLocal = byKey.get(`USDT->${local}`);
    const sellLocal = byKey.get(`${local}->USDT`);
    if (buyLocal && buyLocal.topRate > 0) {
      rates.perUsd[local] = buyLocal.topRate;
    }
    if (buyLocal && sellLocal && buyLocal.topRate > 0 && sellLocal.topRate > 0) {
      // Round-trip cost: 1 USDT -> local -> USDT
      const roundTrip = buyLocal.topRate * sellLocal.topRate;
      const spreadBps = Number(((1 - roundTrip) * 10_000).toFixed(2));
      rates.spreadBps[local] = spreadBps;
      rates.liveCorridors.push({
        corridor: `${local} <-> USDT`,
        localPer1Usdt: Number(buyLocal.topRate.toFixed(6)),
        usdtPer1Local: Number(sellLocal.topRate.toFixed(8)),
        roundTripSpreadBps: spreadBps,
        minLocalToUsdt: sellLocal.minSellHuman,
        maxLocalToUsdt: sellLocal.maxSellHuman,
        minUsdtToLocal: buyLocal.minSellHuman,
        maxUsdtToLocal: buyLocal.maxSellHuman,
      });
    }
  }
  return rates;
}

/**
 * Request an indicative (free, keyless) swap preview from Textile FX v2.
 */
export async function previewCorridorSwap({
  sellSymbol,
  buySymbol,
  sellAmountHuman = null,
  buyAmountHuman = null,
  chainId = CELO_CHAIN_ID,
  timeoutMs = 12_000,
}) {
  const sellAsset = resolveCeloAsset(sellSymbol);
  const buyAsset = resolveCeloAsset(buySymbol);
  if (sellAsset.asset.toLowerCase() === buyAsset.asset.toLowerCase()) {
    throw new Error("sellSymbol and buySymbol must differ");
  }
  if ((sellAmountHuman === null && buyAmountHuman === null) || (sellAmountHuman !== null && buyAmountHuman !== null)) {
    throw new Error("Provide exactly one of sellAmountHuman or buyAmountHuman");
  }

  const body = {
    chainId: Number(chainId),
    sellToken: sellAsset.asset,
    buyToken: buyAsset.asset,
    ...(sellAmountHuman !== null
      ? { sellAmount: toAtomicUnits(sellAmountHuman, sellAsset.decimals) }
      : { buyAmount: toAtomicUnits(buyAmountHuman, buyAsset.decimals) }),
  };

  const res = await fetch(`${TEXTILE_FX_API_BASE}/v2/rfq/preview`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "ShipBastion-CeloCorridor/1.0",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new Error(`Textile FX /v2/rfq/preview HTTP ${res.status}: ${json?.error?.message || text.slice(0, 200)}`);
  }
  const d = json?.data || {};
  return {
    status: d.status || "unknown",
    chainId: Number(chainId),
    reactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
    sellSymbol: sellAsset.symbol,
    buySymbol: buyAsset.symbol,
    sellToken: sellAsset.asset,
    buyToken: buyAsset.asset,
    sellDecimals: sellAsset.decimals,
    buyDecimals: buyAsset.decimals,
    sellAmountAtomic: d.sellAmount || null,
    buyAmountAtomic: d.buyAmount || null,
    feeAmountAtomic: d.feeAmount || null,
    takerPaysAtomic: d.takerPays || null,
    sellAmountHuman: d.sellAmount ? fromAtomicUnits(d.sellAmount, sellAsset.decimals, 6) : null,
    buyAmountHuman: d.buyAmount ? fromAtomicUnits(d.buyAmount, buyAsset.decimals, 6) : null,
    feeAmountHuman: d.feeAmount ? fromAtomicUnits(d.feeAmount, sellAsset.decimals, 8) : null,
    rateRay: d.rateRay || null,
    effectiveRate: decodeRateRay(d.rateRay),
    reasons: d.reasons || [],
    routing: d.routing || null,
  };
}

/**
 * Sign a keyless EIP-712 Textile Taker Control v1 proof (valid ~12h per wallet + chain).
 */
export async function buildTakerControlProof({ walletClient, taker, chainId = CELO_CHAIN_ID }) {
  const nonce = `0x${crypto.randomBytes(32).toString("hex")}`;
  const issuedAt = Date.now();
  const domain = getTakerControlDomain(chainId);
  const message = {
    taker,
    chainId: BigInt(chainId),
    nonce,
    issuedAt: BigInt(issuedAt),
  };
  const signature = await walletClient.signTypedData({
    account: walletClient.account,
    domain,
    types: TAKER_CONTROL_EIP712_TYPES,
    primaryType: "TakerControl",
    message,
  });
  return { nonce, issuedAt, signature };
}

/**
 * Request a firm executable Textile FX v2 RFQ quote (75s client timeout per Textile docs).
 * Supports both keyless `takerProof` and partner `Bearer` API key.
 */
export async function requestFirmQuote({
  sellSymbol,
  buySymbol,
  sellAmountHuman = null,
  buyAmountHuman = null,
  taker,
  takerProof = null,
  apiKey = null,
  builderCodes = null,
  chainId = CELO_CHAIN_ID,
  timeoutMs = 75_000,
}) {
  const sellAsset = resolveCeloAsset(sellSymbol);
  const buyAsset = resolveCeloAsset(buySymbol);
  const body = {
    chainId: Number(chainId),
    sellToken: sellAsset.asset,
    buyToken: buyAsset.asset,
    taker,
    ...(sellAmountHuman !== null
      ? { sellAmount: toAtomicUnits(sellAmountHuman, sellAsset.decimals) }
      : { buyAmount: toAtomicUnits(buyAmountHuman, buyAsset.decimals) }),
  };

  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "ShipBastion-CeloCorridor/1.0",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
    if (Array.isArray(builderCodes) && builderCodes.length > 0) {
      body.includeAttribution = true;
      body.builderCodes = builderCodes;
    }
  } else if (takerProof) {
    body.takerProof = takerProof;
  }

  const res = await fetch(`${TEXTILE_FX_API_BASE}/v2/rfq/request`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new Error(`Textile FX /v2/rfq/request HTTP ${res.status}: ${json?.error?.message || text.slice(0, 260)}`);
  }
  return json.data;
}

/**
 * Report a broadcast swap transaction hash back to Textile FX v2.
 */
export async function submitRfqTxHash({ rfqId, txHash, claimToken = null, apiKey = null }) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "ShipBastion-CeloCorridor/1.0",
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (claimToken) headers["X-Rfq-Claim"] = claimToken;

  const res = await fetch(`${TEXTILE_FX_API_BASE}/v2/rfq/${encodeURIComponent(rfqId)}/submit`, {
    method: "POST",
    headers,
    body: JSON.stringify({ txHash }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, data: json?.data || json || text };
}

/**
 * Execute a firm Textile FX quote on Celo Mainnet via LimitOrderReactor with
 * @celo/attribution-tags ERC-8021 suffix verification.
 *
 * IMPORTANT: Always broadcasts `quoteResponse.transactions.swap` (never single-order
 * encodedOrder directly, so multi-maker batched quotes settle in full).
 */
export async function executeFirmQuoteOnCelo({
  attributedWalletClient,
  publicClient,
  quoteResponse,
  attributionTag,
  apiKey = null,
  dryRun = true,
}) {
  if (!quoteResponse || quoteResponse.status !== "quoted") {
    throw new Error(`Cannot execute non-quoted RFQ status=${quoteResponse?.status}`);
  }
  const { rfqId, claimToken, quote, transactions } = quoteResponse;
  const swapTx = transactions?.swap;
  if (!swapTx?.to || !swapTx?.data) {
    throw new Error("Missing transactions.swap in Textile FX quote response");
  }
  if (swapTx.to.toLowerCase() !== CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR.toLowerCase()) {
    throw new Error(
      `Unexpected swap reactor target ${swapTx.to}; expected canonical ${CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR}`
    );
  }
  const expiresAtMs = Date.parse(quote?.expiresAt || "");
  if (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs - 3000) {
    throw new Error(`Quote expired or <3s remaining (expiresAt=${quote.expiresAt}); re-quote before broadcast`);
  }

  const taker = attributedWalletClient.account.address;
  const takerPays = BigInt(quote.takerPays || quote.sellAmount);
  let approvalHash = null;

  // Check standing allowance before sending redundant approve() that would burn quote TTL
  if (transactions?.approval?.to) {
    const sellTokenAddr = transactions.approval.to;
    const currentAllowance = await publicClient.readContract({
      address: sellTokenAddr,
      abi: ERC20_MIN_ABI,
      functionName: "allowance",
      args: [taker, CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR],
    });
    if (currentAllowance < takerPays) {
      if (dryRun) {
        return {
          dryRun: true,
          rfqId,
          needsApproval: true,
          currentAllowance: currentAllowance.toString(),
          requiredAllowance: takerPays.toString(),
          reactor: swapTx.to,
          attributionTag,
        };
      }
      approvalHash = await attributedWalletClient.sendTransaction({
        to: transactions.approval.to,
        data: transactions.approval.data,
        value: 0n,
      });
      await publicClient.waitForTransactionReceipt({ hash: approvalHash });
      if (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs - 2000) {
        throw new Error("Quote expired during approval confirmation; re-quote before swap broadcast");
      }
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      rfqId,
      needsApproval: false,
      reactor: swapTx.to,
      takerPays: takerPays.toString(),
      buyAmount: quote.buyAmount,
      feeAmount: quote.feeAmount,
      expiresAt: quote.expiresAt,
      attributionTag,
    };
  }

  // Broadcast via @celo/attribution-tags wrapped wallet client (auto-appends or merges Schema 0 ERC-8021 suffix!)
  const swapHash = await attributedWalletClient.sendTransaction({
    to: swapTx.to,
    data: swapTx.data,
    value: BigInt(swapTx.value || "0"),
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: swapHash });
  const submitRes = await submitRfqTxHash({ rfqId, txHash: swapHash, claimToken, apiKey }).catch(
    (e) => ({ ok: false, error: String(e?.message || e) })
  );

  return {
    dryRun: false,
    rfqId,
    approvalHash,
    swapHash,
    status: receipt.status,
    blockNumber: Number(receipt.blockNumber),
    reactor: swapTx.to,
    takerPays: takerPays.toString(),
    buyAmount: quote.buyAmount,
    submitRes,
  };
}
