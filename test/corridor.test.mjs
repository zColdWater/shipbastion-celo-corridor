import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERC_8021_MARKER,
  codeFromRepo,
  fromDataSuffix,
  toDataSuffix,
  withAttribution,
} from "@celo/attribution-tags";
import { createWalletClient, http, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";
import {
  CELO_ASSETS,
  CELO_CAIP2,
  CELO_CHAIN_ID,
  CELO_CONTRACTS,
  FORBIDDEN_FEE_ADAPTERS,
  SHIPBASTION_PAY_TO,
  fromAtomicUnits,
  resolveCeloAsset,
  toAtomicUnits,
} from "../src/celo-tokens.mjs";
import {
  CORRIDOR_PAID_ROUTES,
  buildCorridor402Challenge,
  buildErc8004AgentManifest,
  handleCeloCorridorRequest,
  inspectCeloPaymentPayload,
  priceUsdInAssetAtomic,
} from "../src/corridor-x402-routes.mjs";
import { createCorridorServer } from "../src/standalone-server.mjs";
import {
  TAKER_CONTROL_EIP712_TYPES,
  buildTakerControlProof,
  fetchLiveCorridorLevels,
  fetchLocalCurrencyUsdRates,
  getTakerControlDomain,
  previewCorridorSwap,
} from "../src/textile-fx-client.mjs";
import { checkCeloBalances, runRegisterErc8004 } from "../src/treasury-sweep-and-payout.mjs";
import { checkSelfAgentId, extractAgentAddressFromPayment, inspectSelfAgentRegistry } from "../src/self-agent-verifier.mjs";
import { createCeloCorridorMiddleware } from "../src/corridor-middleware.mjs";
import { auditCeloX402Url } from "../src/corridor-audit-cli.mjs";

describe("1. Celo Mainnet Asset Registry & BigInt Math", () => {
  it("rejects forbidden 18-decimal USDT/USAT fee-currency adapter traps", () => {
    for (const trap of FORBIDDEN_FEE_ADAPTERS) {
      assert.throws(() => resolveCeloAsset(trap), /Refusing 18-decimal Celo fee-currency adapter/);
    }
  });

  it("matches exact Celo x402 EIP-712 domain names, decimals, and Permit2 / EIP-2612 rules", () => {
    assert.equal(CELO_ASSETS.USDT.decimals, 6);
    assert.equal(CELO_ASSETS.USDT.extra.name, "Tether USD");
    assert.equal(CELO_ASSETS.USDT.assetTransferMethod, "eip3009");

    assert.equal(CELO_ASSETS.wBRL.decimals, 18);
    assert.equal(CELO_ASSETS.wBRL.extra.name, "Real Brasileño");
    assert.equal(CELO_ASSETS.wBRL.assetTransferMethod, "permit2");
    assert.equal(CELO_ASSETS.wBRL.eip2612GasSponsoring, true);

    assert.equal(CELO_ASSETS.wARS.decimals, 18);
    assert.equal(CELO_ASSETS.wARS.extra.name, "Peso Argentino");
    assert.equal(CELO_ASSETS.wARS.assetTransferMethod, "permit2");
    assert.equal(CELO_ASSETS.wARS.eip2612GasSponsoring, true);

    assert.equal(CELO_ASSETS.cNGN.decimals, 6);
    assert.equal(CELO_ASSETS.cNGN.assetTransferMethod, "permit2");
    assert.equal(CELO_ASSETS.cNGN.eip2612GasSponsoring, false);
  });

  it("converts 18-decimal & 6-decimal amounts losslessly via BigInt", () => {
    assert.equal(toAtomicUnits("0.0567", 18), "56700000000000000");
    assert.equal(toAtomicUnits("17.5", 18), "17500000000000000000");
    assert.equal(toAtomicUnits("0.01", 6), "10000");
    assert.equal(fromAtomicUnits("56700000000000000", 18, 6), "0.0567");
    assert.equal(fromAtomicUnits("10000", 6, 6), "0.01");
  });
});

describe("2. ERC-8021 Attribution Tags (@celo/attribution-tags) & Keyless Textile TakerControl EIP-712", () => {
  it("encodes and decodes Schema 0 ERC-8021 suffix and merges cleanly via withAttribution", async () => {
    const repoTag = codeFromRepo("zColdWater/shipbastion-celo-corridor");
    assert.match(repoTag, /^celo_[a-z0-9]+$/);
    const suffix = toDataSuffix(repoTag);
    assert.ok(suffix.endsWith(ERC_8021_MARKER.slice(2)));
    const decoded = fromDataSuffix(suffix);
    assert.deepEqual(decoded.codes, [repoTag]);
    assert.equal(decoded.schemaId, 0);

    // Verify withAttribution merges an existing Schema 0 Textile builder suffix without double-tagging
    const textileExistingSuffix = toDataSuffix("textile_fx");
    const mockSwapCalldata = `0xdeadbeef${textileExistingSuffix.slice(2)}`;
    let capturedData = null;
    const mockWallet = {
      sendTransaction: async (args) => {
        capturedData = args.data;
        return "0x" + "1".repeat(64);
      },
    };
    const wrapped = withAttribution(repoTag)(mockWallet);
    await wrapped.sendTransaction({ to: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR, data: mockSwapCalldata });
    const merged = fromDataSuffix(capturedData);
    assert.ok(merged.codes.includes("textile_fx"));
    assert.ok(merged.codes.includes(repoTag));
    assert.equal(merged.schemaId, 0);
  });

  it("signs and verifies a keyless Textile FX TakerControl v1 EIP-712 proof with an ephemeral key", async () => {
    const ephemeralKey = generatePrivateKey();
    const account = privateKeyToAccount(ephemeralKey);
    const walletClient = createWalletClient({
      account,
      chain: celo,
      transport: http("https://forno.celo.org"),
    });

    const proof = await buildTakerControlProof({ walletClient, taker: account.address, chainId: CELO_CHAIN_ID });
    assert.match(proof.nonce, /^0x[0-9a-f]{64}$/);
    assert.match(proof.signature, /^0x[0-9a-f]{130}$/);

    const valid = await verifyTypedData({
      address: account.address,
      domain: getTakerControlDomain(CELO_CHAIN_ID),
      types: TAKER_CONTROL_EIP712_TYPES,
      primaryType: "TakerControl",
      message: {
        taker: account.address,
        chainId: BigInt(CELO_CHAIN_ID),
        nonce: proof.nonce,
        issuedAt: BigInt(proof.issuedAt),
      },
      signature: proof.signature,
    });
    assert.equal(valid, true);
  });
});

describe("3. Live Textile FX v2 RFQ & Live Celo Mainnet RPC Verification", () => {
  it("fetches live Celo Mainnet Textile FX orderbook corridors (wBRL, wARS, cNGN, USDC)", async () => {
    const levels = await fetchLiveCorridorLevels(CELO_CHAIN_ID);
    assert.equal(levels.chainId, 42220);
    assert.ok(levels.pairCount >= 6, `Expected >= 6 active pairs, got ${levels.pairCount}`);

    const pairNames = new Set(levels.pairs.map((p) => p.pair));
    assert.ok(pairNames.has("USDT/wBRL"), "Missing live USDT/wBRL corridor");
    assert.ok(pairNames.has("wBRL/USDT"), "Missing live wBRL/USDT corridor");
    assert.ok(pairNames.has("wARS/USDT"), "Missing live wARS/USDT corridor");
    assert.ok(pairNames.has("USDT/cNGN"), "Missing live USDT/cNGN corridor");
  });

  it("previews live USDT -> wBRL, wBRL -> USDT, wARS -> USDT, and USDT -> cNGN swaps with positive outputs", async () => {
    const [usdtToBrl, brlToUsdt, arsToUsdt, usdtToNgn] = await Promise.all([
      previewCorridorSwap({ sellSymbol: "USDT", buySymbol: "wBRL", sellAmountHuman: "1.05" }),
      previewCorridorSwap({ sellSymbol: "wBRL", buySymbol: "USDT", sellAmountHuman: "6.5" }),
      previewCorridorSwap({ sellSymbol: "wARS", buySymbol: "USDT", sellAmountHuman: "2000" }),
      previewCorridorSwap({ sellSymbol: "USDT", buySymbol: "cNGN", sellAmountHuman: "1.05" }),
    ]);
    assert.equal(usdtToBrl.status, "preview");
    assert.ok(Number(usdtToBrl.buyAmountHuman) > 3, `Unexpected wBRL output: ${usdtToBrl.buyAmountHuman}`);
    assert.equal(brlToUsdt.status, "preview");
    assert.ok(Number(brlToUsdt.buyAmountHuman) > 0.5, `Unexpected USDT output: ${brlToUsdt.buyAmountHuman}`);
    assert.equal(arsToUsdt.status, "preview");
    assert.ok(Number(arsToUsdt.buyAmountHuman) > 0.5, `Unexpected USDT output for wARS: ${arsToUsdt.buyAmountHuman}`);
    assert.equal(usdtToNgn.status, "preview");
    assert.ok(Number(usdtToNgn.buyAmountHuman) > 500, `Unexpected cNGN output: ${usdtToNgn.buyAmountHuman}`);
  });

  it("reads live Celo Mainnet balances, verifies LimitOrderReactor.permit2(), and simulates ERC-8004 register()", async () => {
    const bal = await checkCeloBalances(SHIPBASTION_PAY_TO);
    assert.equal(bal.ok, true);
    assert.equal(bal.chainId, 42220);
    assert.ok(bal.blockNumber > 30_000_000, `Unexpected Celo block ${bal.blockNumber}`);
    assert.equal(bal.textileReactor.permit2MatchesCanonical, true);

    const regSim = await runRegisterErc8004({
      attributionTag: codeFromRepo("zColdWater/shipbastion-celo-corridor"),
      broadcast: false,
    });
    assert.equal(regSim.ok, true);
    assert.equal(regSim.dryRun, true);
    assert.ok(BigInt(regSim.simulatedAgentId) > 0n);
  });
});

describe("4. x402 v2 Local-Currency Payment Validation & Live Standalone HTTP Server", () => {
  it("validates Permit2 (wBRL/wARS/cNGN) & EIP-3009 (USDT) payment payloads and rejects tampering", async () => {
    const { challenge } = await buildCorridor402Challenge("/v1/celo/corridor/quote");
    const wBrlOffer = challenge.accepts.find((a) => a.asset.toLowerCase() === CELO_ASSETS.wBRL.asset.toLowerCase());
    const usdtOffer = challenge.accepts.find((a) => a.asset.toLowerCase() === CELO_ASSETS.USDT.asset.toLowerCase());
    assert.ok(wBrlOffer && usdtOffer);

    const future = Math.floor(Date.now() / 1000) + 300;
    const validPermit2 = {
      payload: {
        permit2Authorization: {
          from: "0x1111111111111111111111111111111111111111",
          permitted: { token: wBrlOffer.asset, amount: wBrlOffer.amount },
          nonce: "123456",
          deadline: future,
          witness: { to: SHIPBASTION_PAY_TO },
        },
      },
    };
    const p2Ok = inspectCeloPaymentPayload(validPermit2, wBrlOffer);
    assert.equal(p2Ok.ok, true);
    assert.equal(p2Ok.method, "permit2");

    // Reject wrong recipient
    const wrongRecipient = structuredClone(validPermit2);
    wrongRecipient.payload.permit2Authorization.witness.to = "0x2222222222222222222222222222222222222222";
    assert.equal(inspectCeloPaymentPayload(wrongRecipient, wBrlOffer).ok, false);

    // Reject underpayment
    const underpay = structuredClone(validPermit2);
    underpay.payload.permit2Authorization.permitted.amount = "1";
    assert.equal(inspectCeloPaymentPayload(underpay, wBrlOffer).ok, false);

    // Reject expired deadline
    const expired = structuredClone(validPermit2);
    expired.payload.permit2Authorization.deadline = Math.floor(Date.now() / 1000) - 10;
    assert.equal(inspectCeloPaymentPayload(expired, wBrlOffer).ok, false);

    // Accept valid EIP-3009
    const validEip3009 = {
      payload: {
        authorization: {
          from: "0x1111111111111111111111111111111111111111",
          to: SHIPBASTION_PAY_TO,
          value: usdtOffer.amount,
          validBefore: future,
          nonce: "0x" + "ab".repeat(32),
        },
      },
    };
    const e3009Ok = inspectCeloPaymentPayload(validEip3009, usdtOffer);
    assert.equal(e3009Ok.ok, true);
    assert.equal(e3009Ok.method, "eip3009");
  });

  it("runs live read-only control-plane audit against Textile LimitOrderReactor on Celo Mainnet", async () => {
    const audit = await CORRIDOR_PAID_ROUTES["/v1/celo/corridor/security-audit-local"].run({
      chain: "celo",
      address: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
    });
    assert.equal(audit.ok, true);
    assert.equal(audit.isContract, true);
    assert.ok(audit.bytecodeBytes > 1000);
    assert.ok(audit.blockNumber > 30_000_000);
  });

  it("serves full HTTP x402 v2 contract over live local TCP socket", async () => {
    const server = createCorridorServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Free /rates
      const ratesRes = await fetch(`${base}/v1/celo/corridor/rates`);
      assert.equal(ratesRes.status, 200);
      const ratesJson = await ratesRes.json();
      assert.equal(ratesJson.ok, true);
      assert.equal(ratesJson.network, CELO_CAIP2);
      assert.ok(ratesJson.rates.perUsd.wBRL > 1);
      assert.ok(ratesJson.rates.perUsd.wARS > 100);

      // 2. Free /agent.json (ERC-8004 registration-v1)
      const agentRes = await fetch(`${base}/v1/celo/corridor/agent.json`);
      assert.equal(agentRes.status, 200);
      const agentJson = await agentRes.json();
      assert.equal(agentJson.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
      assert.equal(agentJson.x402Support, true);
      assert.equal(agentJson.payment.payTo, SHIPBASTION_PAY_TO);

      // 3. Paid /quote -> 402 with wBRL/wARS Permit2 + extensions.eip2612GasSponsoring PRESENT
      const quote402 = await fetch(`${base}/v1/celo/corridor/quote`);
      assert.equal(quote402.status, 402);
      const payReqB64 = quote402.headers.get("payment-required");
      assert.ok(payReqB64, "Missing PAYMENT-REQUIRED header");
      const decoded402 = JSON.parse(Buffer.from(payReqB64, "base64").toString("utf8"));
      assert.equal(decoded402.x402Version, 2);
      assert.ok(decoded402.extensions?.eip2612GasSponsoring, "wBRL/wARS route MUST advertise eip2612GasSponsoring");
      assert.equal(decoded402.accepts.length, 5);
      const wBrlEntry = decoded402.accepts.find((a) => a.asset === CELO_ASSETS.wBRL.asset);
      assert.equal(wBrlEntry.extra.name, "Real Brasileño");
      assert.equal(wBrlEntry.extra.assetTransferMethod, "permit2");

      // 4. Paid /cngn-quote -> 402 with cNGN Permit2 and extensions.eip2612GasSponsoring ABSENT
      const cngn402 = await fetch(`${base}/v1/celo/corridor/cngn-quote`);
      assert.equal(cngn402.status, 402);
      const cngnDecoded = JSON.parse(
        Buffer.from(cngn402.headers.get("payment-required"), "base64").toString("utf8")
      );
      assert.equal(cngnDecoded.extensions?.eip2612GasSponsoring, undefined);
      assert.ok(cngnDecoded.accepts.some((a) => a.asset === CELO_ASSETS.cNGN.asset));

      // 5. Pre-settlement 400 validation guard (zero charge for invalid inputs)
      const badAudit = await fetch(`${base}/v1/celo/corridor/security-audit-local?address=not-an-address`);
      assert.equal(badAudit.status, 400);
      const badQuote = await fetch(`${base}/v1/celo/corridor/quote?sell=USDT&buy=USDT`);
      assert.equal(badQuote.status, 400);

      // 6. Direct handler test for rates pricing math
      const localRates = await fetchLocalCurrencyUsdRates();
      const pricedWbrl = priceUsdInAssetAtomic(0.01, "wBRL", localRates);
      assert.ok(BigInt(pricedWbrl.atomicAmount) > 10n ** 16n);

      // 7. Unknown route returns null from drop-in handler
      const miss = await handleCeloCorridorRequest({ cleanPath: "/v1/other/route" });
      assert.equal(miss, null);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("5. Reusable Middleware SDK, Live Self Agent ID Verifier & Production Compliance Auditor", () => {
  it("verifies canonical SelfAgentRegistry (SAID) live on Celo Mainnet and extracts payer addresses", async () => {
    const reg = await inspectSelfAgentRegistry();
    assert.equal(reg.ok, true);
    assert.equal(reg.name, "Self Agent ID");
    assert.equal(reg.symbol, "SAID");
    assert.ok(reg.blockNumber > 30_000_000);

    const status = await checkSelfAgentId(SHIPBASTION_PAY_TO);
    assert.equal(status.ok, true);
    assert.equal(typeof status.isHumanBackedAgent, "boolean");

    assert.equal(
      extractAgentAddressFromPayment({ payload: { permit2Authorization: { from: SHIPBASTION_PAY_TO } } }),
      SHIPBASTION_PAY_TO
    );
    assert.equal(
      extractAgentAddressFromPayment({ payload: { authorization: { from: SHIPBASTION_PAY_TO } } }),
      SHIPBASTION_PAY_TO
    );
  });

  it("enforces cNGN EIP-2612 isolation and serves Fetch + Express adapters via createCeloCorridorMiddleware", async () => {
    assert.throws(
      () =>
        createCeloCorridorMiddleware({
          payTo: SHIPBASTION_PAY_TO,
          routes: {
            "/v1/bad-mix": { acceptedSymbols: ["wBRL", "cNGN"], handler: async () => ({}) },
          },
        }),
      /isolate cNGN/
    );

    const mw = createCeloCorridorMiddleware({
      payTo: SHIPBASTION_PAY_TO,
      origin: "https://example.org",
      routes: {
        "/v1/fx-ping": {
          priceUsd: 0.01,
          acceptedSymbols: ["wBRL", "USDT"],
          validate: async (q) => {
            if (q.fail === "1") throw new Error("bad query");
            return q;
          },
          handler: async () => ({ pong: true }),
        },
      },
    });

    const res402 = await mw.fetch(new Request("https://example.org/v1/fx-ping"));
    assert.equal(res402.status, 402);
    const decoded = JSON.parse(Buffer.from(res402.headers.get("payment-required"), "base64").toString("utf8"));
    assert.ok(decoded.extensions?.eip2612GasSponsoring);
    assert.equal(decoded.accepts.length, 2);

    const res400 = await mw.fetch(new Request("https://example.org/v1/fx-ping?fail=1"));
    assert.equal(res400.status, 400);

    const miss = await mw.fetch(new Request("https://example.org/v1/unmatched"));
    assert.equal(miss, null);

    // Express middleware next() passthrough
    let nextCalled = false;
    await mw.express()({ headers: { host: "example.org" }, url: "/other", method: "GET" }, {}, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  });

  it("audits all 3 live production ShipBastion Celo corridor routes via corridor-audit-cli (9/9 invariants each)", async () => {
    const urls = [
      "https://api.shipbastion.com/v1/celo/corridor/quote",
      "https://api.shipbastion.com/v1/celo/corridor/security-audit-local",
      "https://api.shipbastion.com/v1/celo/corridor/cngn-quote",
    ];
    const reports = await Promise.all(urls.map((u) => auditCeloX402Url(u)));
    for (const r of reports) {
      assert.equal(r.ok, true, `Compliance audit failed for ${r.url}: ${JSON.stringify(r.checks)}`);
      assert.equal(r.passed, r.total);
    }
  });
});
