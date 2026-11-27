/**
 * Zero-Dependency On-Chain Self Protocol Agent ID (SAID) Verifier for Celo Mainnet (eip155:42220).
 *
 * Queries the canonical SelfAgentRegistry ERC-721 soulbound proxy on Celo Mainnet
 * (`0xaC3DF9ABf80d0F5c020C06B04Cced27763355944`, name: "Self Agent ID", symbol: "SAID")
 * via plain JSON-RPC with a 5-minute TTL cache so x402 API providers can verify
 * human-backed agents and apply sybil-resistant rate limits or fee discounts without
 * adding any external npm runtime dependencies.
 */
import { CELO_CHAIN_ID, CELO_CONTRACTS, CELO_RPC_URL } from "./celo-tokens.mjs";

export const SELF_AGENT_REGISTRY = CELO_CONTRACTS.SELF_AGENT_REGISTRY;

const CACHE_TTL_MS = 300_000;
const verificationCache = new Map();

function decodeAbiString(hex) {
  if (!hex || typeof hex !== "string" || !hex.startsWith("0x") || hex.length < 130) return null;
  try {
    const raw = hex.slice(2);
    const offset = parseInt(raw.slice(0, 64), 16) * 2;
    const len = parseInt(raw.slice(offset, offset + 64), 16) * 2;
    const bytesHex = raw.slice(offset + 64, offset + 64 + len);
    return Buffer.from(bytesHex, "hex").toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Verify SelfAgentRegistry contract identity metadata on Celo Mainnet.
 */
export async function inspectSelfAgentRegistry({ rpcUrl = CELO_RPC_URL, timeoutMs = 8_000 } = {}) {
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
    { jsonrpc: "2.0", id: 2, method: "eth_call", params: [{ to: SELF_AGENT_REGISTRY, data: "0x06fdde03" }, "latest"] }, // name()
    { jsonrpc: "2.0", id: 3, method: "eth_call", params: [{ to: SELF_AGENT_REGISTRY, data: "0x95d89b41" }, "latest"] }, // symbol()
  ];
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "ShipBastion-CeloCorridor/1.1" },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Celo RPC HTTP ${res.status}`);
  const arr = await res.json();
  const byId = new Map((Array.isArray(arr) ? arr : []).map((x) => [x.id, x.result]));
  const blockHex = byId.get(1);
  return {
    ok: true,
    chainId: CELO_CHAIN_ID,
    registry: SELF_AGENT_REGISTRY,
    blockNumber: blockHex ? parseInt(blockHex, 16) : null,
    name: decodeAbiString(byId.get(2)),
    symbol: decodeAbiString(byId.get(3)),
  };
}

/**
 * Check whether an EVM address holds a soulbound Self Agent ID (SAID) NFT on Celo Mainnet.
 */
export async function checkSelfAgentId(address, { rpcUrl = CELO_RPC_URL, bypassCache = false, timeoutMs = 8_000 } = {}) {
  const clean = String(address || "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(clean)) {
    throw new Error(`Invalid EVM address for Self Agent ID lookup: '${address}'`);
  }
  const key = `${rpcUrl}:${clean.toLowerCase()}`;
  const now = Date.now();
  if (!bypassCache) {
    const hit = verificationCache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
  }

  const padded = clean.slice(2).toLowerCase().padStart(64, "0");
  const data = `0x70a08231${padded}`; // balanceOf(address)
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "ShipBastion-CeloCorridor/1.1" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to: SELF_AGENT_REGISTRY, data }, "latest"],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Celo RPC HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`Celo RPC error: ${json.error.message || JSON.stringify(json.error)}`);
  const balance = BigInt(json.result || "0x0");
  const value = {
    ok: true,
    chainId: CELO_CHAIN_ID,
    registry: SELF_AGENT_REGISTRY,
    address: clean,
    saidBalance: balance.toString(10),
    isHumanBackedAgent: balance > 0n,
    checkedAtUtc: new Date(now).toISOString(),
  };
  verificationCache.set(key, { at: now, value });
  return value;
}

/**
 * Extract payer address from either Permit2 (`permit2Authorization.from`)
 * or EIP-3009 (`authorization.from`) x402 v2 payment payloads.
 */
export function extractAgentAddressFromPayment(paymentPayload) {
  const from =
    paymentPayload?.payload?.permit2Authorization?.from ||
    paymentPayload?.payload?.authorization?.from ||
    null;
  if (!from || !/^0x[0-9a-fA-F]{40}$/.test(String(from))) return null;
  return String(from);
}
