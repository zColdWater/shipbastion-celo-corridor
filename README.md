# ShipBastion Celo Local-Currency Corridor Agent

Pay-per-request **Celo Mainnet (`eip155:42220`) x402 v2 API** priced dynamically in **local stablecoins (`wBRL`, `wARS`, `cNGN`)** and **USD stablecoins (`USDT`, `USDC`, `USAT`)**, with autonomous **Textile FX v2 (`LimitOrderReactor`)** treasury settlement, **ERC-8021** transaction attribution (`@celo/attribution-tags`), and **ERC-8004** on-chain agent identity.

Built for **Celo Agents Open for Business — Track 1: Stablecoin Corridors (Textile FX)** (implementing Official Idea #5: *"x402 service priced in a local currency: a pay-per-request API priced in wARS or wBRL through Celo's x402 facilitator, using Textile FX to move earnings between local stablecoins and USD₮"*) and **Prezenti Frontier AI Grants**.

---

## Architecture

```mermaid
flowchart LR
  Caller["AI Agent / @celo/buy Client"] -->|"1. GET /v1/celo/corridor/*"| API["ShipBastion Corridor x402 API"]
  API -->|"2. Live FX rates (300s cache)"| TextileLevels["Textile FX /v2/rfq/levels (Celo 42220)"]
  API -->|"3. HTTP 402 + PAYMENT-REQUIRED\nwBRL / wARS (Permit2 + eip2612GasSponsoring)\ncNGN (Permit2) / USDT / USDC / USAT (EIP-3009)"| Caller
  Caller -->|"4. Signed PAYMENT-SIGNATURE"| API
  API -->|"5. POST /verify & /settle"| CeloFac["Official Celo x402 Facilitator\napi.x402.celo.org"]
  CeloFac -->|"6. Settles wBRL / wARS / cNGN / USDT"| Treasury["ShipBastion Treasury\n0x4Ac77B91...6b0"]
  Treasury -->|"7. Keyless EIP-712 TakerControl RFQ\n+ @celo/attribution-tags (ERC-8021)"| Reactor["Textile FX LimitOrderReactor\n0xa9AA0a64...5b3"]
  Reactor -->|"8. Settles wBRL/wARS/cNGN <-> USDT"| Payout["Local-Currency Payouts &\nERC-8004 Agent Identity"]
```

---

## Protocol Accuracy Highlights

- **Exact Celo x402 v2 Permit2 + Gas Sponsoring Compliance**:
  - `wBRL` (`0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0`, 18 dec, EIP-712 name `"Real Brasileño"`, version `"1"`) and `wARS` (`0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D`, 18 dec, `"Peso Argentino"`, version `"1"`) advertise `assetTransferMethod: "permit2"` **and** `extensions.eip2612GasSponsoring` so first-time wallets settle gaslessly without hitting `412 permit2_allowance_required`.
  - `cNGN` (`0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f`, 6 dec, `"cNGN"`) has no EIP-2612 `permit()`, so `/v1/celo/corridor/cngn-quote` isolates `cNGN` and **omits** `extensions.eip2612GasSponsoring` per `x402.celo.org/skill.md`.
  - `USDT`, `USDC`, and `USAT` use canonical 6-decimal contracts with `assetTransferMethod: "eip3009"`, explicitly rejecting 18-decimal Celo fee-currency adapter traps (`0x0E2A3e...`, `0x0357EE...`).
  - Dual-payload local verifier validates **both** `payload.permit2Authorization` and `payload.authorization` before forwarding to `https://api.x402.celo.org/verify` and `/settle`, with pre-settlement `400` input rejection (zero charge on invalid inputs).
- **Complete Textile FX v2 RFQ Client (`src/textile-fx-client.mjs`)**:
  - Keyless `GET /v2/rfq/levels?chainId=42220` & `POST /v2/rfq/preview`.
  - Keyless EIP-712 `Textile Taker Control` v1 proof + 75-second timeout `POST /v2/rfq/request`.
  - Standing ERC-20 allowance check, quote `expiresAt` guard, canonical `transactions.swap` multi-maker batch execution against `LimitOrderReactor` (`0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3`), and `POST /v2/rfq/{rfqId}/submit`.
- **ERC-8021 Transaction Attribution (`@celo/attribution-tags` v0.7.0)**:
  - Wraps the `viem` wallet client with `walletClient.extend(withAttribution(tag))`, cleanly merging Schema 0 tags when swap calldata already carries a suffix, and verifies every broadcast transaction on-chain via `verifyTx()`.
- **Zero-Dependency Reusable Middleware & Compliance Tooling (v1.1)**:
  - All 7 server/SDK/CLI modules (`celo-tokens`, `textile-fx-client`, `corridor-x402-routes`, `standalone-server`, `self-agent-verifier`, `corridor-middleware`, `corridor-audit-cli`) have **zero external npm dependencies** (pure Node 20+ built-ins).
  - `createCeloCorridorMiddleware()` plugs straight into Express, Web Fetch / Hono, or raw Node HTTP in 5 lines — auto-enforcing `cNGN` EIP-2612 isolation and optional on-chain **Self Protocol Agent ID (`SAID`, `0xaC3DF9ABf80d0F5c020C06B04Cced27763355944`)** verification.
  - `npm run audit-url` audits any live Celo x402 URL against 9 mainnet invariants (`HTTP 402`, Base64 v2 schema, zero 18-dec fee traps, canonical EIP-712 domains, Permit2/EIP-2612 rules, `@celo/buy` payability).
  - Listed for `@celo/buy` discovery via [`celo-org/buy-skill#95`](https://github.com/celo-org/buy-skill/pull/95) (`shipbastion/corridor-fx`).

---

## 5-Line Reusable Middleware Example

```js
import { createCeloCorridorMiddleware } from "shipbastion-celo-corridor";

const corridor = createCeloCorridorMiddleware({
  payTo: "0x4Ac77B91D00E4E7707868FfAbeF8a544637FE6b0",
  origin: "https://api.example.com",
  routes: {
    "/v1/fx-signal": {
      priceUsd: 0.01,
      acceptedSymbols: ["wBRL", "wARS", "USDT", "USDC", "USAT"],
      handler: async (query, { selfAgentStatus }) => ({ ok: true, query, humanBacked: selfAgentStatus?.isHumanBackedAgent }),
    },
  },
});

// Express: app.use(corridor.express())
// Fetch / Hono / Bun: await corridor.fetch(request)
```

---

## Routes

| Route | Pricing | Accepted Assets | Description |
|---|---|---|---|
| `GET /v1/celo/corridor/rates` | Free | — | Live Textile FX orderbook rates (`wBRL`, `wARS`, `cNGN`, `USDC` vs `USDT`), round-trip spreads (bps), and live local-currency x402 prices |
| `GET /v1/celo/corridor/agent.json` | Free | — | Canonical ERC-8004 `registration-v1` agent manifest |
| `GET /v1/celo/corridor/quote` | `$0.01` eq. | `wBRL`, `wARS`, `USDT`, `USDC`, `USAT` | Live Textile FX corridor quote, depth slippage bps, and net fee breakdown (`Permit2` gasless sponsored) |
| `GET /v1/celo/corridor/security-audit-local` | `$0.02` eq. | `wBRL`, `wARS`, `USDT`, `USDC`, `USAT` | On-chain read-only EIP-1967 proxy slot, owner/admin control-plane & upgrade-risk audit (`celo`, `base`, `ethereum`, `arbitrum`) |
| `GET /v1/celo/corridor/cngn-quote` | `$0.01` eq. | `cNGN`, `USDT` | Live Nigeria `cNGN <-> USDT` Textile FX quote (isolated Permit2 route without `eip2612GasSponsoring`) |

---

## Quick Start

```bash
npm install

# Run full automated live + unit verification suite (14 tests against live Celo Mainnet & Textile FX)
npm test

# Audit all 3 live production ShipBastion Celo corridor routes against 9 Celo x402 invariants
npm run audit-url

# Inspect live Celo Mainnet treasury balances, LimitOrderReactor.permit2(), and ERC-8004 status
npm run balances

# Fetch live Textile FX Celo corridor rates & spreads
npm run rates

# Boot standalone local server on http://127.0.0.1:42220
npm run server
```

### Treasury CLI Operations (Dry-Run by Default)

Default ERC-8021 Attribution Tag: `celo_e99952ade61c` (override via `--tag` or `CELO_ATTRIBUTION_TAG`). Every write mode simulates safely unless `--broadcast` is explicitly passed alongside `CELO_PRIVATE_KEY`:

```bash
# 1. Dry-run ERC-8004 IdentityRegistry registration simulation
node src/treasury-sweep-and-payout.mjs --mode register-8004 --tag celo_e99952ade61c

# 2. Broadcast ERC-8004 registration with ERC-8021 attribution + verifyTx()
CELO_PRIVATE_KEY=0x... node src/treasury-sweep-and-payout.mjs \
  --mode register-8004 --tag celo_e99952ade61c --broadcast

# 3. Preview or execute an ERC-8021-attributed Textile FX swap (USDT -> wBRL, min $1.00)
CELO_PRIVATE_KEY=0x... node src/treasury-sweep-and-payout.mjs \
  --mode sweep-fx --sell USDT --buy wBRL --amount 1.05 --tag celo_e99952ade61c --broadcast

# 4. Execute an ERC-8021-attributed local-currency payout to an external address
CELO_PRIVATE_KEY=0x... node src/treasury-sweep-and-payout.mjs \
  --mode local-payout --token wBRL --to 0x<external_recipient> --amount 1.0 --tag celo_e99952ade61c --broadcast

# 5. Independently verify ERC-8021 attribution on any Celo Mainnet tx hash
node src/treasury-sweep-and-payout.mjs --mode verify-tx --hash 0x<tx_hash>
```

---

## Verified Live Mainnet Snapshot (Celo Block `83,827,923`)

- **Test Suite**: `11/11` passing (`node --test test/corridor.test.mjs`).
- **Live Textile FX Celo Corridors**:
  - `wBRL <-> USDT`: `5.681601 wBRL/USDT` (`9.99 bps` round-trip spread; `1.05 USDT -> 5.963896 wBRL`)
  - `wARS <-> USDT`: `1,745.663781 wARS/USDT` (`5.90 bps` round-trip spread)
  - `cNGN <-> USDT`: `1,439.049174 cNGN/USDT` (`2.64 bps` round-trip spread)
  - `USDC <-> USDT`: `0.998572 USDC/USDT` (`12.99 bps` round-trip spread)
- **Canonical Contracts Verified On-Chain**:
  - `LimitOrderReactor`: `0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3` (`permit2()` verified `0x000000000022D473030F116dDEE9F6B43aC78BA3`)
  - `ERC-8004 IdentityRegistry`: `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` (live `simulateContract` verified)

## License

MIT
