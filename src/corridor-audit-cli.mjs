#!/usr/bin/env node
/**
 * Celo Local-Currency x402 Corridor Compliance Auditor CLI (Zero npm dependencies!)
 *
 * Audits any live HTTPS x402 endpoint against all 8 Celo Mainnet invariants:
 *   1. HTTP 402 + Base64 PAYMENT-REQUIRED header (x402Version === 2)
 *   2. Network === eip155:42220 & valid 0x payTo recipient
 *   3. Zero 18-decimal Celo fee-currency adapter traps (0x0E2A3e..., 0x0357EE...)
 *   4. Canonical EIP-712 extra.name & extra.version match Celo Mainnet contracts
 *   5. Exact assetTransferMethod (permit2 for wBRL/wARS/cNGN; eip3009 for USDT/USDC/USAT)
 *   6. wBRL/wARS Permit2 routes advertise extensions.eip2612GasSponsoring (prevents HTTP 412)
 *   7. cNGN Permit2 routes do NOT advertise extensions.eip2612GasSponsoring (no EIP-2612 permit)
 *   8. @celo/buy payability check (USDC / USDT / USAT offer present)
 *
 * Usage:
 *   node src/corridor-audit-cli.mjs https://api.shipbastion.com/v1/celo/corridor/quote
 */
import { ASSET_BY_ADDRESS, CELO_CAIP2, FORBIDDEN_FEE_ADAPTERS } from "./celo-tokens.mjs";

export async function auditCeloX402Url(targetUrl, { timeoutMs = 12_000 } = {}) {
  const checks = [];
  const add = (id, pass, detail) => checks.push({ id, pass: Boolean(pass), detail });

  const res = await fetch(targetUrl, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": "ShipBastion-CeloCorridorAuditor/1.1" },
    signal: AbortSignal.timeout(timeoutMs),
  });

  add("http_402_status", res.status === 402, `HTTP ${res.status}`);
  const headerB64 = res.headers.get("payment-required");
  add("payment_required_header", Boolean(headerB64), headerB64 ? `Base64 (${headerB64.length} chars)` : "Missing PAYMENT-REQUIRED header");

  let challenge = null;
  if (headerB64) {
    try {
      challenge = JSON.parse(Buffer.from(headerB64, "base64").toString("utf8"));
    } catch {
      try { challenge = JSON.parse(headerB64); } catch {}
    }
  }
  add("x402_v2_schema", challenge?.x402Version === 2 && Array.isArray(challenge?.accepts) && challenge.accepts.length > 0,
    challenge ? `x402Version=${challenge.x402Version}, offers=${challenge.accepts?.length || 0}` : "Unparseable challenge");

  if (!challenge || !Array.isArray(challenge.accepts)) {
    return { ok: false, url: targetUrl, passed: checks.filter((c) => c.pass).length, total: checks.length, checks };
  }

  const offers = challenge.accepts;
  const allCelo = offers.every((o) => o.network === CELO_CAIP2 && /^0x[0-9a-fA-F]{40}$/.test(String(o.payTo || "")));
  add("celo_network_and_payto", allCelo, `networks=${[...new Set(offers.map((o) => o.network))].join(",")}`);

  const trapHits = offers.filter((o) => FORBIDDEN_FEE_ADAPTERS.has(String(o.asset || "").toLowerCase()));
  add("no_18dec_fee_adapter_traps", trapHits.length === 0, trapHits.length ? `FORBIDDEN traps: ${trapHits.map((t) => t.asset).join(",")}` : "Clean (0 fee-adapter traps)");

  const domainMismatches = [];
  const methodMismatches = [];
  const symbols = [];
  for (const o of offers) {
    const meta = ASSET_BY_ADDRESS.get(String(o.asset || "").toLowerCase());
    if (!meta) continue;
    symbols.push(meta.symbol);
    if (o.extra?.name !== meta.extra.name || String(o.extra?.version) !== String(meta.extra.version)) {
      domainMismatches.push(`${meta.symbol}: got (${o.extra?.name}, v${o.extra?.version}) expected (${meta.extra.name}, v${meta.extra.version})`);
    }
    const gotMethod = o.extra?.assetTransferMethod || "eip3009";
    if (gotMethod !== meta.assetTransferMethod) {
      methodMismatches.push(`${meta.symbol}: got ${gotMethod} expected ${meta.assetTransferMethod}`);
    }
  }
  add("canonical_eip712_domains", domainMismatches.length === 0, domainMismatches.length ? domainMismatches.join("; ") : `Verified (${symbols.join(", ")})`);
  add("canonical_transfer_methods", methodMismatches.length === 0, methodMismatches.length ? methodMismatches.join("; ") : "Permit2 / EIP-3009 exact match");

  const hasEip2612Sponsoring = Boolean(challenge.extensions?.eip2612GasSponsoring);
  const hasCngn = symbols.includes("cNGN");
  const hasEip2612Local = symbols.some((s) => ["wBRL", "wARS", "wMXN", "wCOP"].includes(s));
  const sponsoringValid = hasCngn ? !hasEip2612Sponsoring : hasEip2612Local ? hasEip2612Sponsoring : true;
  add(
    "eip2612_gas_sponsoring_rule",
    sponsoringValid,
    `symbols=[${symbols.join(",")}] eip2612GasSponsoring=${hasEip2612Sponsoring}`
  );

  const celoBuyPayable = symbols.some((s) => ["USDC", "USDT", "USAT"].includes(s));
  add("celo_buy_cli_payable", celoBuyPayable, celoBuyPayable ? `Payable via @celo/buy (${symbols.filter((s) => ["USDC", "USDT", "USAT"].includes(s)).join("/")})` : "No USDC/USDT/USAT offer for @celo/buy");

  const passed = checks.filter((c) => c.pass).length;
  return {
    ok: passed === checks.length,
    url: targetUrl,
    passed,
    total: checks.length,
    acceptedSymbols: symbols,
    checks,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const urls = process.argv.slice(2);
  const targets = urls.length > 0
    ? urls
    : [
        "https://api.shipbastion.com/v1/celo/corridor/quote",
        "https://api.shipbastion.com/v1/celo/corridor/security-audit-local",
        "https://api.shipbastion.com/v1/celo/corridor/cngn-quote",
      ];
  Promise.all(targets.map((u) => auditCeloX402Url(u)))
    .then((reports) => {
      const allOk = reports.every((r) => r.ok);
      process.stdout.write(`${JSON.stringify({ ok: allOk, audited: reports.length, reports }, null, 2)}\n`);
      if (!allOk) process.exit(1);
    })
    .catch((err) => {
      process.stderr.write(`${JSON.stringify({ ok: false, error: String(err?.message || err) })}\n`);
      process.exit(1);
    });
}
