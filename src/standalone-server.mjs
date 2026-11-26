#!/usr/bin/env node
/**
 * Standalone Zero-Dependency HTTP Server for ShipBastion Celo Local-Currency x402 Corridor.
 *
 * Allows hackathon reviewers, grant committees, and automated tests to boot the entire
 * Celo Track 1 local-currency x402 API locally in 1 second:
 *   npm run server
 *
 * Routes:
 *   GET /health
 *   GET /terms
 *   GET /v1/celo/corridor/rates                 (FREE live Textile FX rates + route prices)
 *   GET /v1/celo/corridor/agent.json            (FREE ERC-8004 registration-v1 manifest)
 *   GET /v1/celo/corridor/quote                 (PAID x402 v2: wBRL / wARS Permit2 gasless + USDT / USDC / USAT)
 *   GET /v1/celo/corridor/security-audit-local  (PAID x402 v2: EVM control-plane audit in wBRL / wARS / USDT)
 *   GET /v1/celo/corridor/cngn-quote            (PAID x402 v2: cNGN Permit2 no-eip2612 + USDT)
 */
import http from "node:http";
import { CELO_CAIP2, CELO_CONTRACTS, SHIPBASTION_PAY_TO } from "./celo-tokens.mjs";
import { handleCeloCorridorRequest } from "./corridor-x402-routes.mjs";

export function createCorridorServer({ originOverride = null } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || "localhost:42220";
      const proto = req.headers["x-forwarded-proto"] || "http";
      const origin = originOverride || `${proto}://${host}`;
      const url = new URL(req.url || "/", origin);
      const cleanPath = url.pathname.replace(/\/+$/, "") || "/";

      if (cleanPath === "/" || cleanPath === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
        res.end(
          JSON.stringify({
            ok: true,
            service: "shipbastion-celo-corridor",
            network: CELO_CAIP2,
            payTo: SHIPBASTION_PAY_TO,
            textileReactor: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
            erc8004IdentityRegistry: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
            routes: [
              "GET /v1/celo/corridor/rates",
              "GET /v1/celo/corridor/agent.json",
              "GET /v1/celo/corridor/quote",
              "GET /v1/celo/corridor/security-audit-local",
              "GET /v1/celo/corridor/cngn-quote",
            ],
          })
        );
        return;
      }

      if (cleanPath === "/terms") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
        res.end(
          JSON.stringify({
            ok: true,
            service: "ShipBastion Celo Local-Currency x402 Corridor API",
            network: CELO_CAIP2,
            pricingModel: "Pay-per-request via x402 v2 (wBRL/wARS gasless Permit2, cNGN Permit2, USDT/USDC/USAT EIP-3009)",
            inputValidationPolicy: "Invalid query parameters are rejected with HTTP 400 BEFORE payment settlement (zero charge).",
            refundPolicy: "Failed upstream computation aborts prior to facilitator settlement (zero charge).",
          })
        );
        return;
      }

      const webHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) webHeaders.set(k, v.join(", "));
        else if (v !== undefined) webHeaders.set(k, String(v));
      }

      const handled = await handleCeloCorridorRequest({
        cleanPath,
        effectiveMethod: req.method || "GET",
        origin,
        qParams: url.searchParams,
        webHeaders,
      });

      if (handled) {
        res.writeHead(handled.status, handled.headers);
        res.end(handled.body);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: `Route not found: ${cleanPath}` }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 42220);
  const server = createCorridorServer();
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(
      `${JSON.stringify({ ok: true, listening: `http://127.0.0.1:${port}`, routes: "/v1/celo/corridor/*" })}\n`
    );
  });
}
