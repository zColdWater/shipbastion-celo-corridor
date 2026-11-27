/**
 * Reusable Zero-Dependency Celo Local-Currency x402 v2 Middleware (`@shipbastion/celo-x402-corridor`)
 *
 * Lets any Celo developer monetize Node HTTP, Express, Fastify, or Web Fetch / Hono routes
 * in local stablecoins (`wBRL`, `wARS`, `cNGN`) and USD stablecoins (`USDT`, `USDC`, `USAT`)
 * with real-time Textile FX orderbook pricing, automatic Permit2 + EIP-2612 gas sponsoring
 * isolation (auto-disabling `eip2612GasSponsoring` when a route lists `cNGN`), dual Permit2 /
 * EIP-3009 pre-validation, and optional Self Protocol Agent ID (`SAID`) sybil verification.
 *
 * Example (5 lines):
 *   import { createCeloCorridorMiddleware } from "shipbastion-celo-corridor";
 *   const corridor = createCeloCorridorMiddleware({
 *     payTo: "0xYourWallet",
 *     origin: "https://api.example.com",
 *     routes: { "/v1/hello": { priceUsd: 0.01, acceptedSymbols: ["wBRL", "wARS", "USDT", "USDC"], handler: async () => ({ hello: "celo" }) } },
 *   });
 *   app.use(corridor.express());
 */
import {
  CELO_CAIP2,
  CELO_CONTRACTS,
  OFFICIAL_CELO_FACILITATOR,
  SHIPBASTION_ORIGIN,
  SHIPBASTION_PAY_TO,
  fromAtomicUnits,
  resolveCeloAsset,
} from "./celo-tokens.mjs";
import { getCachedLocalRates, inspectCeloPaymentPayload, priceUsdInAssetAtomic } from "./corridor-x402-routes.mjs";
import { checkSelfAgentId, extractAgentAddressFromPayment } from "./self-agent-verifier.mjs";

function parsePaymentHeader(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  for (const fn of [
    () => JSON.parse(Buffer.from(trimmed, "base64").toString("utf8")),
    () => JSON.parse(trimmed),
  ]) {
    try {
      const parsed = fn();
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return null;
}

/**
 * Create a reusable Celo local-currency x402 v2 middleware instance.
 */
export function createCeloCorridorMiddleware({
  payTo = SHIPBASTION_PAY_TO,
  origin = SHIPBASTION_ORIGIN,
  facilitatorUrl = OFFICIAL_CELO_FACILITATOR,
  facilitatorApiKey = process.env.X402_CELO_API_KEY || process.env.CELO_X402_API_KEY || "",
  routes = {},
  requireSelfAgentId = false,
  checkSelfIdStatus = false,
} = {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(payTo))) {
    throw new Error(`Invalid payTo EVM address: '${payTo}'`);
  }

  const normalizedRoutes = new Map();
  for (const [rawPath, cfg] of Object.entries(routes)) {
    const cleanPath = rawPath.replace(/\/+$/, "") || "/";
    const symbols = Array.isArray(cfg.acceptedSymbols) && cfg.acceptedSymbols.length > 0
      ? cfg.acceptedSymbols
      : ["wBRL", "wARS", "USDT", "USDC", "USAT"];
    const resolved = symbols.map((s) => resolveCeloAsset(s));
    const hasCngn = resolved.some((a) => a.symbol === "cNGN");
    const hasEip2612Permit2 = resolved.some((a) => a.assetTransferMethod === "permit2" && a.eip2612GasSponsoring);
    if (hasCngn && hasEip2612Permit2) {
      throw new Error(
        `Route '${cleanPath}' mixes cNGN (no EIP-2612 permit) with EIP-2612 Permit2 tokens; isolate cNGN on its own route per x402.celo.org spec`
      );
    }
    normalizedRoutes.set(cleanPath, {
      path: cleanPath,
      priceUsd: Number(cfg.priceUsd ?? 0.01),
      title: cfg.title || cleanPath,
      description: cfg.description || `Celo x402 route ${cleanPath}`,
      category: cfg.category || "api",
      acceptedAssets: resolved,
      advertiseEip2612GasSponsoring: hasEip2612Permit2 && !hasCngn,
      validate: typeof cfg.validate === "function" ? cfg.validate : async (q) => q,
      handler: cfg.handler,
    });
  }

  async function buildChallenge(routeSpec, reqOrigin) {
    const rates = await getCachedLocalRates();
    const base = (reqOrigin || origin).replace(/\/+$/, "");
    const accepts = routeSpec.acceptedAssets.map((meta) => {
      const priced = priceUsdInAssetAtomic(routeSpec.priceUsd, meta.symbol, rates);
      return {
        scheme: "exact",
        network: CELO_CAIP2,
        amount: priced.atomicAmount,
        maxAmountRequired: priced.atomicAmount,
        asset: meta.asset,
        payTo,
        maxTimeoutSeconds: 300,
        extra: { ...meta.extra },
      };
    });
    const extensions = {
      bazaar: {
        info: {
          title: routeSpec.title,
          description: routeSpec.description,
          category: routeSpec.category,
          fxRatesAsOf: rates.asOf,
          treasuryReactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
          selfAgentRegistry: CELO_CONTRACTS.SELF_AGENT_REGISTRY,
        },
      },
    };
    if (routeSpec.advertiseEip2612GasSponsoring) {
      extensions.eip2612GasSponsoring = {
        info: {
          description: "The facilitator sponsors the EIP-2612 permit to Permit2.",
          version: "1",
        },
      };
    }
    const challenge = {
      x402Version: 2,
      error: `Payment Required (Celo Mainnet ${routeSpec.acceptedAssets.map((a) => a.symbol).join(" / ")} via x402 v2)`,
      resource: { url: `${base}${routeSpec.path}`, description: routeSpec.description, mimeType: "application/json" },
      accepts,
      extensions,
    };
    const headerBase64 = Buffer.from(JSON.stringify(challenge), "utf8").toString("base64");
    return { challenge, headerBase64 };
  }

  async function callFacilitator(action, paymentPayload, accepted) {
    const headers = { "content-type": "application/json", accept: "application/json" };
    if (facilitatorApiKey) headers["X-API-Key"] = facilitatorApiKey;
    const res = await fetch(`${facilitatorUrl.replace(/\/+$/, "")}/${action}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: accepted }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json, text };
  }

  async function handle({ pathname, method = "GET", searchParams = new URLSearchParams(), headers = new Headers(), reqOrigin = origin }) {
    const cleanPath = String(pathname || "/").replace(/\/+$/, "") || "/";
    const routeSpec = normalizedRoutes.get(cleanPath);
    if (!routeSpec) return null;

    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT, X-PAYMENT-SIGNATURE",
      "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE",
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    };

    const verb = String(method).toUpperCase();
    if (verb === "OPTIONS") return { status: 204, headers: cors, body: "" };
    if (verb !== "GET" && verb !== "HEAD") {
      return { status: 405, headers: cors, body: JSON.stringify({ ok: false, error: `Use GET ${cleanPath}` }) };
    }

    const query = Object.fromEntries(searchParams.entries());
    const { challenge, headerBase64 } = await buildChallenge(routeSpec, reqOrigin);
    const rawPay =
      headers.get("payment-signature") || headers.get("x-payment-signature") || headers.get("x-payment") || "";

    if (!rawPay) {
      if (Object.keys(query).length > 0) {
        try { await routeSpec.validate(query); } catch (e) {
          return { status: 400, headers: cors, body: JSON.stringify({ ok: false, settled: false, error: String(e?.message || e) }) };
        }
      }
      return {
        status: 402,
        headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
        body: verb === "HEAD" ? "" : JSON.stringify(challenge),
      };
    }

    let validated;
    try {
      validated = await routeSpec.validate(query);
    } catch (e) {
      return { status: 400, headers: cors, body: JSON.stringify({ ok: false, settled: false, error: String(e?.message || e) }) };
    }

    const paymentPayload = parsePaymentHeader(rawPay);
    const claimedAsset = String(
      paymentPayload?.accepted?.asset ||
        paymentPayload?.payload?.permit2Authorization?.permitted?.token ||
        paymentPayload?.payload?.asset ||
        ""
    ).toLowerCase();
    const accepted = paymentPayload && claimedAsset
      ? challenge.accepts.find((a) => a.asset.toLowerCase() === claimedAsset) || null
      : null;

    if (!paymentPayload || !accepted) {
      return {
        status: 402,
        headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
        body: JSON.stringify({ ...challenge, error: "Unsupported or malformed x402 payment payload" }),
      };
    }

    const local = inspectCeloPaymentPayload(paymentPayload, accepted);
    if (!local.ok) {
      return {
        status: 402,
        headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
        body: JSON.stringify({ ...challenge, error: local.error }),
      };
    }

    // Optional Self Protocol Agent ID (SAID) verification before charging caller
    let selfAgentStatus = null;
    const payerAddr = extractAgentAddressFromPayment(paymentPayload);
    if ((requireSelfAgentId || checkSelfIdStatus) && payerAddr) {
      selfAgentStatus = await checkSelfAgentId(payerAddr).catch(() => null);
      if (requireSelfAgentId && !selfAgentStatus?.isHumanBackedAgent) {
        return {
          status: 403,
          headers: cors,
          body: JSON.stringify({
            ok: false,
            settled: false,
            error: "Self Protocol Agent ID (SAID) NFT required on Celo Mainnet (0xaC3DF9ABf80d0F5c020C06B04Cced27763355944)",
            payer: payerAddr,
          }),
        };
      }
    }

    const verifyRes = await callFacilitator("verify", paymentPayload, accepted);
    if (!verifyRes.ok || !verifyRes.json?.isValid) {
      return {
        status: 402,
        headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
        body: JSON.stringify({ ...challenge, error: `Verification failed: ${verifyRes.json?.invalidReason || verifyRes.status}` }),
      };
    }

    const data = await routeSpec.handler(validated, { payer: payerAddr, selfAgentStatus });
    const settleRes = await callFacilitator("settle", paymentPayload, accepted);
    if (!settleRes.ok || settleRes.json?.success === false) {
      return {
        status: 402,
        headers: { ...cors, "PAYMENT-REQUIRED": headerBase64 },
        body: JSON.stringify({ ...challenge, error: `Settlement failed: ${settleRes.json?.errorReason || settleRes.status}` }),
      };
    }

    const receiptB64 = Buffer.from(JSON.stringify(settleRes.json || { success: true }), "utf8").toString("base64");
    const assetMeta = resolveCeloAsset(accepted.asset);
    return {
      status: 200,
      headers: { ...cors, "PAYMENT-RESPONSE": receiptB64, "X-PAYMENT-RESPONSE": receiptB64 },
      body: JSON.stringify({
        ok: true,
        network: CELO_CAIP2,
        paidAsset: assetMeta.symbol,
        paidAmountHuman: fromAtomicUnits(accepted.amount, assetMeta.decimals, 6),
        transferMethod: local.method,
        selfAgentVerified: selfAgentStatus?.isHumanBackedAgent ?? null,
        data,
      }),
    };
  }

  return {
    handle,
    buildChallenge,
    /** Web Fetch API / Hono / Cloudflare / Bun adapter */
    async fetch(request) {
      const url = new URL(request.url);
      const res = await handle({
        pathname: url.pathname,
        method: request.method,
        searchParams: url.searchParams,
        headers: request.headers,
        reqOrigin: url.origin,
      });
      if (!res) return null;
      return new Response(res.body, { status: res.status, headers: res.headers });
    },
    /** Express / Connect middleware adapter */
    express() {
      return async (req, res, next) => {
        try {
          const host = req.headers.host || "localhost";
          const proto = req.headers["x-forwarded-proto"] || "http";
          const url = new URL(req.originalUrl || req.url || "/", `${proto}://${host}`);
          const webHeaders = new Headers();
          for (const [k, v] of Object.entries(req.headers || {})) {
            if (Array.isArray(v)) webHeaders.set(k, v.join(", "));
            else if (v !== undefined) webHeaders.set(k, String(v));
          }
          const out = await handle({
            pathname: url.pathname,
            method: req.method || "GET",
            searchParams: url.searchParams,
            headers: webHeaders,
            reqOrigin: url.origin,
          });
          if (!out) return next();
          res.writeHead(out.status, out.headers);
          res.end(out.body);
        } catch (err) {
          next(err);
        }
      };
    },
  };
}
