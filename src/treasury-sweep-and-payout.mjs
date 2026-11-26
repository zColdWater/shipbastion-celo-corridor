#!/usr/bin/env node
/**
 * ShipBastion Celo Corridor — Treasury Sweep, ERC-8004 Registration & Attributed Local Payout CLI
 *
 * Uses official `viem` (Celo Mainnet 42220) + `@celo/attribution-tags` (ERC-8021 Schema 0)
 * + Textile FX v2 LimitOrderReactor (0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3).
 *
 * SAFETY:
 *   - Defaults to DRY-RUN (simulation / read-only). Pass `--broadcast` explicitly to send on-chain txs.
 *   - Reads signer private key strictly from `process.env.CELO_PRIVATE_KEY` (never logged or written).
 *   - Every on-chain write uses `walletClient.extend(withAttribution(tag))` and verifies via `verifyTx()`.
 *
 * Usage examples:
 *   node src/treasury-sweep-and-payout.mjs --mode check-balances
 *   node src/treasury-sweep-and-payout.mjs --mode rates
 *   node src/treasury-sweep-and-payout.mjs --mode preview --sell USDT --buy wBRL --amount 1.05
 *   node src/treasury-sweep-and-payout.mjs --mode register-8004 --tag celo_xxxxxxxx [--broadcast]
 *   node src/treasury-sweep-and-payout.mjs --mode sweep-fx --sell USDT --buy wBRL --amount 1.05 --tag celo_xxxxxxxx [--broadcast]
 *   node src/treasury-sweep-and-payout.mjs --mode local-payout --token wBRL --to 0x... --amount 1.0 --tag celo_xxxxxxxx [--broadcast]
 *   node src/treasury-sweep-and-payout.mjs --mode verify-tx --hash 0x...
 */
import {
  codeFromHostname,
  codeFromRepo,
  fromDataSuffix,
  toDataSuffix,
  verifyTx,
  withAttribution,
} from "@celo/attribution-tags";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  formatEther,
  http,
  isAddress,
  parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";
import {
  CELO_ASSETS,
  CELO_CHAIN_ID,
  CELO_CONTRACTS,
  CELO_RPC_URL,
  SHIPBASTION_ORIGIN,
  SHIPBASTION_PAY_TO,
  fromAtomicUnits,
  resolveCeloAsset,
  toAtomicUnits,
} from "./celo-tokens.mjs";
import {
  ERC20_MIN_ABI,
  buildTakerControlProof,
  executeFirmQuoteOnCelo,
  fetchLocalCurrencyUsdRates,
  previewCorridorSwap,
  requestFirmQuote,
} from "./textile-fx-client.mjs";

export const ERC8004_IDENTITY_ABI = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

export const REACTOR_MIN_ABI = parseAbi([
  "function permit2() view returns (address)",
  "function feeController() view returns (address)",
]);

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

export function createCeloPublicClient(rpcUrl = CELO_RPC_URL) {
  return createPublicClient({
    chain: celo,
    transport: http(rpcUrl, {
      timeout: 15_000,
      fetchOptions: { headers: { "user-agent": "ShipBastion-CeloCorridor/1.0" } },
    }),
  });
}

export function createAttributedWalletClient({ privateKey, attributionTag, rpcUrl = CELO_RPC_URL }) {
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("Missing or invalid CELO_PRIVATE_KEY (expected 0x-prefixed 32-byte hex)");
  }
  if (!attributionTag || typeof attributionTag !== "string") {
    throw new Error("Missing --tag (ERC-8021 attribution tag from loops.house, e.g. celo_xxxxxxxx)");
  }
  const account = privateKeyToAccount(privateKey);
  const baseWallet = createWalletClient({
    account,
    chain: celo,
    transport: http(rpcUrl, {
      timeout: 20_000,
      fetchOptions: { headers: { "user-agent": "ShipBastion-CeloCorridor/1.0" } },
    }),
  });
  return {
    account,
    baseWallet,
    attributedWallet: baseWallet.extend(withAttribution(attributionTag)),
  };
}

export async function checkCeloBalances(address = SHIPBASTION_PAY_TO, rpcUrl = CELO_RPC_URL) {
  if (!isAddress(address)) throw new Error(`Invalid address: ${address}`);
  const publicClient = createCeloPublicClient(rpcUrl);

  const [blockNumber, celoWei, erc8004Balance, reactorPermit2] = await Promise.all([
    publicClient.getBlockNumber(),
    publicClient.getBalance({ address }),
    publicClient.readContract({
      address: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
      abi: ERC8004_IDENTITY_ABI,
      functionName: "balanceOf",
      args: [address],
    }),
    publicClient.readContract({
      address: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
      abi: REACTOR_MIN_ABI,
      functionName: "permit2",
    }),
  ]);

  const tokenSymbols = ["USDT", "USDC", "USAT", "wBRL", "wARS", "cNGN"];
  const rawBalances = await Promise.all(
    tokenSymbols.map((sym) =>
      publicClient.readContract({
        address: CELO_ASSETS[sym].asset,
        abi: ERC20_MIN_ABI,
        functionName: "balanceOf",
        args: [address],
      })
    )
  );

  const tokens = {};
  for (let i = 0; i < tokenSymbols.length; i++) {
    const sym = tokenSymbols[i];
    const meta = CELO_ASSETS[sym];
    const raw = rawBalances[i];
    tokens[sym] = {
      contract: meta.asset,
      decimals: meta.decimals,
      atomic: raw.toString(10),
      human: fromAtomicUnits(raw.toString(10), meta.decimals, 6),
    };
  }

  return {
    ok: true,
    chainId: CELO_CHAIN_ID,
    blockNumber: Number(blockNumber),
    address,
    nativeCelo: {
      wei: celoWei.toString(10),
      human: formatEther(celoWei),
    },
    erc8004: {
      registry: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
      registeredAgentNfts: Number(erc8004Balance),
    },
    textileReactor: {
      address: CELO_CONTRACTS.TEXTILE_LIMIT_ORDER_REACTOR,
      permit2: reactorPermit2,
      permit2MatchesCanonical:
        String(reactorPermit2).toLowerCase() === CELO_CONTRACTS.PERMIT2.toLowerCase(),
    },
    tokens,
  };
}

export async function runRegisterErc8004({
  attributionTag,
  agentUri = `${SHIPBASTION_ORIGIN}/v1/celo/corridor/agent.json`,
  broadcast = false,
  privateKey = process.env.CELO_PRIVATE_KEY,
  address = SHIPBASTION_PAY_TO,
}) {
  const publicClient = createCeloPublicClient();
  const suffix = toDataSuffix(attributionTag);
  const decodedSuffix = fromDataSuffix(suffix);

  if (!broadcast) {
    const sim = await publicClient.simulateContract({
      account: address,
      address: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
      abi: ERC8004_IDENTITY_ABI,
      functionName: "register",
      args: [agentUri],
    });
    return {
      ok: true,
      dryRun: true,
      registry: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
      account: address,
      agentUri,
      simulatedAgentId: sim.result.toString(10),
      attributionTag,
      erc8021Suffix: suffix,
      decodedCodes: decodedSuffix?.codes || [],
    };
  }

  const { account, attributedWallet } = createAttributedWalletClient({ privateKey, attributionTag });
  const txHash = await attributedWallet.writeContract({
    address: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
    abi: ERC8004_IDENTITY_ABI,
    functionName: "register",
    args: [agentUri],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });

  let agentId = null;
  for (const log of receipt.logs || []) {
    if (log.address.toLowerCase() !== CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY.toLowerCase()) continue;
    try {
      const parsed = decodeEventLog({ abi: ERC8004_IDENTITY_ABI, data: log.data, topics: log.topics });
      if (parsed.eventName === "Registered") {
        agentId = parsed.args.agentId.toString(10);
      }
    } catch {}
  }

  const verified = await verifyTx({ client: publicClient, hash: txHash });
  return {
    ok: receipt.status === "success",
    dryRun: false,
    owner: account.address,
    registry: CELO_CONTRACTS.ERC8004_IDENTITY_REGISTRY,
    agentId,
    agentUri,
    txHash,
    blockNumber: Number(receipt.blockNumber),
    status: receipt.status,
    attributionVerified: verified,
  };
}

export async function runSweepFx({
  sellSymbol = "USDT",
  buySymbol = "wBRL",
  amountHuman = "1.05",
  attributionTag,
  broadcast = false,
  privateKey = process.env.CELO_PRIVATE_KEY,
  apiKey = process.env.TEXTILE_API_KEY || null,
}) {
  const publicClient = createCeloPublicClient();
  const preview = await previewCorridorSwap({
    sellSymbol,
    buySymbol,
    sellAmountHuman: amountHuman,
  });

  if (!broadcast) {
    return {
      ok: true,
      dryRun: true,
      mode: "sweep-fx",
      attributionTag: attributionTag || null,
      erc8021Suffix: attributionTag ? toDataSuffix(attributionTag) : null,
      preview,
      note: "Pass --broadcast with CELO_PRIVATE_KEY and --tag <celo_tag> to request firm quote & execute on LimitOrderReactor.",
    };
  }

  const { account, baseWallet, attributedWallet } = createAttributedWalletClient({
    privateKey,
    attributionTag,
  });
  const takerProof = apiKey
    ? null
    : await buildTakerControlProof({ walletClient: baseWallet, taker: account.address, chainId: CELO_CHAIN_ID });

  const quoteResponse = await requestFirmQuote({
    sellSymbol,
    buySymbol,
    sellAmountHuman: amountHuman,
    taker: account.address,
    takerProof,
    apiKey,
    builderCodes: apiKey ? [attributionTag] : null,
    chainId: CELO_CHAIN_ID,
  });

  const exec = await executeFirmQuoteOnCelo({
    attributedWalletClient: attributedWallet,
    publicClient,
    quoteResponse,
    attributionTag,
    apiKey,
    dryRun: false,
  });

  const verified = exec.swapHash ? await verifyTx({ client: publicClient, hash: exec.swapHash }) : null;
  return {
    ok: exec.status === "success",
    dryRun: false,
    taker: account.address,
    sellSymbol,
    buySymbol,
    amountHuman,
    preview,
    execution: exec,
    attributionVerified: verified,
  };
}

export async function runLocalPayout({
  tokenSymbol = "wBRL",
  to,
  amountHuman,
  attributionTag,
  broadcast = false,
  privateKey = process.env.CELO_PRIVATE_KEY,
  fromAddress = SHIPBASTION_PAY_TO,
}) {
  if (!isAddress(to)) throw new Error(`Invalid recipient --to address: ${to}`);
  if (to.toLowerCase() === fromAddress.toLowerCase()) {
    throw new Error("Refusing self-transfer: --to must be a distinct external address (Track 1 non-team payout rule)");
  }
  const asset = resolveCeloAsset(tokenSymbol);
  const atomic = BigInt(toAtomicUnits(amountHuman, asset.decimals));
  const publicClient = createCeloPublicClient();
  const suffix = toDataSuffix(attributionTag);

  if (!broadcast) {
    return {
      ok: true,
      dryRun: true,
      mode: "local-payout",
      token: asset.symbol,
      contract: asset.asset,
      from: fromAddress,
      to,
      amountHuman: String(amountHuman),
      amountAtomic: atomic.toString(10),
      attributionTag,
      erc8021Suffix: suffix,
      decodedCodes: fromDataSuffix(suffix)?.codes || [],
    };
  }

  const { account, attributedWallet } = createAttributedWalletClient({ privateKey, attributionTag });
  if (to.toLowerCase() === account.address.toLowerCase()) {
    throw new Error("Refusing self-transfer: --to equals signer address");
  }
  const txHash = await attributedWallet.writeContract({
    address: asset.asset,
    abi: ERC20_MIN_ABI,
    functionName: "transfer",
    args: [to, atomic],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  const verified = await verifyTx({ client: publicClient, hash: txHash });
  return {
    ok: receipt.status === "success",
    dryRun: false,
    from: account.address,
    to,
    token: asset.symbol,
    contract: asset.asset,
    amountHuman: String(amountHuman),
    amountAtomic: atomic.toString(10),
    txHash,
    blockNumber: Number(receipt.blockNumber),
    status: receipt.status,
    attributionVerified: verified,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const mode = String(args.mode || "check-balances");
  const broadcast = Boolean(args.broadcast);

  let result;
  if (mode === "check-balances") {
    result = await checkCeloBalances(args.address || SHIPBASTION_PAY_TO);
  } else if (mode === "rates") {
    result = await fetchLocalCurrencyUsdRates();
  } else if (mode === "preview") {
    result = await previewCorridorSwap({
      sellSymbol: args.sell || "USDT",
      buySymbol: args.buy || "wBRL",
      sellAmountHuman: args.amount || "1.05",
    });
  } else if (mode === "tag-preview") {
    const tag = String(args.tag || codeFromRepo(args.repo || "zColdWater/shipbastion-celo-corridor"));
    const suffix = toDataSuffix(tag);
    result = {
      ok: true,
      tag,
      derivedFromRepo: codeFromRepo(args.repo || "zColdWater/shipbastion-celo-corridor"),
      derivedFromHostname: codeFromHostname(args.host || "api.shipbastion.com"),
      erc8021Suffix: suffix,
      decoded: fromDataSuffix(suffix),
    };
  } else if (mode === "register-8004") {
    result = await runRegisterErc8004({
      attributionTag: String(args.tag || process.env.CELO_ATTRIBUTION_TAG || ""),
      agentUri: args["agent-uri"] || `${SHIPBASTION_ORIGIN}/v1/celo/corridor/agent.json`,
      broadcast,
      address: args.address || SHIPBASTION_PAY_TO,
    });
  } else if (mode === "sweep-fx") {
    result = await runSweepFx({
      sellSymbol: args.sell || "USDT",
      buySymbol: args.buy || "wBRL",
      amountHuman: args.amount || "1.05",
      attributionTag: String(args.tag || process.env.CELO_ATTRIBUTION_TAG || ""),
      broadcast,
    });
  } else if (mode === "local-payout") {
    result = await runLocalPayout({
      tokenSymbol: args.token || "wBRL",
      to: String(args.to || ""),
      amountHuman: String(args.amount || "1"),
      attributionTag: String(args.tag || process.env.CELO_ATTRIBUTION_TAG || ""),
      broadcast,
    });
  } else if (mode === "verify-tx") {
    const hash = String(args.hash || "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("Provide --hash 0x<64-hex>");
    const publicClient = createCeloPublicClient();
    const verified = await verifyTx({ client: publicClient, hash });
    result = { ok: Boolean(verified), hash, verified };
  } else {
    throw new Error(
      `Unknown --mode '${mode}'. Expected: check-balances | rates | preview | tag-preview | register-8004 | sweep-fx | local-payout | verify-tx`
    );
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: String(err?.message || err) })}\n`);
    process.exit(1);
  });
}
