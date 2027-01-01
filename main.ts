import * as sdk from "@ammora-protocol/sdk";
import { createPublicClient, createWalletClient, custom, defineChain, encodeFunctionData, erc20Abi, formatEther, formatUnits, getAddress, http, parseAbi, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import prefs from "./preferences.json";

const dep = sdk.giwaSepoliaAutoRouteDeployment;
const L = dep.contracts.launch;
if (dep.chain.id !== 91342 || L.protocolVersion !== 4) throw new Error("Unexpected SDK deployment catalog");
const core = { configRegistry: L.configRegistry, launchFactory: L.factory, graduationAdapter: L.graduationAdapter, feePolicy: L.feePolicy };
const chain = defineChain({ id: dep.chain.id, name: dep.chain.name, nativeCurrency: dep.chain.nativeCurrency, rpcUrls: { default: { http: [...dep.chain.rpcUrls] } } });
const client = createPublicClient({ chain, transport: http() });

const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => $(id).value.trim();
const show = (id: string, v: unknown) => { $(id).textContent = typeof v === "string" ? v : JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x, 2); };
document.title = prefs.name; $("brand").textContent = prefs.name;

type Tx = { to: Address; data: Hex; value?: bigint };
type Plan = { tx: Tx; account: Address; made: number; after?: (r: any) => Promise<unknown> };
let account: Address | undefined, plan: Plan | undefined, busy = false;

const clear = (why = "Nothing to sign.") => { plan = undefined; $("ok").checked = false; $<HTMLButtonElement>("send").disabled = true; show("plan", why); };
const run = (fn: () => Promise<void>) => async () => {
  if (busy) return; busy = true;
  try { await fn(); } catch (e: any) { show("log", `Stopped: ${e.shortMessage ?? e.message}`); } finally { busy = false; }
};
const on = (id: string, fn: () => Promise<void>) => $(id).addEventListener("click", run(fn));
const me = () => { if (!account) throw new Error("Connect your wallet first"); return account; };

// Confirmed snapshot, then authenticate the core contracts at that block.
async function snapshot() {
  const block = await sdk.resolveAmmoraFinalizedHead([client], sdk.giwaSepoliaAutoRoute.finality);
  await sdk.verifyAmmoraV4CoreAtBlock(client, core, block);
  return block;
}

async function preview(summary: object, tx: Tx, after?: Plan["after"]) {
  clear("Simulating…");
  const from = me();
  await client.call({ account: from, ...tx });
  const [gas, price] = await Promise.all([client.estimateGas({ account: from, ...tx }), client.getGasPrice()]);
  plan = { tx, account: from, made: Date.now(), after };
  show("plan", { ...summary, network: "GIWA Sepolia (91342)", signer: from, to: tx.to, nativeValueETH: formatEther(tx.value ?? 0n),
    estimatedL2GasETH: formatEther(gas * price), gasNote: "Excludes any L1 data fee. Your wallet shows the final amount.", calldata: tx.data, expires: "60 seconds" });
}

/* Configs and fees */
type Approved = { id: bigint; cfg: any; hash: Hex; totalPct?: number; ownerPct?: number; fields: Record<string, string> };
const configs = new Map<string, Approved>();
const leaves = (o: any, path = ""): [string, unknown][] => Object.entries(o).flatMap(([k, v]) => v && typeof v === "object" ? leaves(v, `${path}${k}.`) : [[path + k, v]]);

async function addConfig(text: string) {
  if (!/^\d+$/.test(text)) throw new Error("Config ID must be a whole number");
  const s = await sdk.getAmmoraV4ConfigAtBlock(client, L.configRegistry, BigInt(text), await snapshot());
  if (!s.enabled) throw new Error(`Config ${text} is disabled`);
  const all = leaves(s.config);
  const cliff = all.filter(([k]) => /(^|\.)cliffFeeBps$/i.test(k) && !/postMigration/i.test(k));
  const split = sdk.previewAmmoraLaunchFeeDistribution(10_000n, s.config.creatorShareOfNonProtocolBps, false) as object;
  const partner = Object.entries(split).find(([k]) => /partner/i.test(k))?.[1];
  const totalPct = cliff.length === 1 ? Number(cliff[0]![1]) / 100 : undefined;
  const ownerPct = totalPct !== undefined && partner !== undefined ? totalPct * Number(partner) / 10_000 : undefined;
  configs.set(text, { id: BigInt(text), cfg: s.config, hash: s.configHash, totalPct, ownerPct,
    fields: Object.fromEntries(all.filter(([k]) => /fee|bps|recipient/i.test(k)).map(([k, v]) => [k, String(v)])) });
  renderConfigs();
}

function renderConfigs() {
  const match = [...configs.values()].find(c => c.ownerPct !== undefined && Math.abs(c.ownerPct - prefs.preferredOwnerFeePercent) < 1e-6);
  const select = $<HTMLSelectElement>("cfg"), keep = select.value;
  select.replaceChildren(new Option("Choose an approved fee preset", ""), ...[...configs].map(([id, c]) =>
    new Option(`Config ${id}: owner ${c.ownerPct ?? "?"}%, total ${c.totalPct ?? "?"}%`, id)));
  select.value = keep || (match ? String(match.id) : "");
  describe(match ? "" : `No loaded Config gives the preferred ${prefs.preferredOwnerFeePercent}% owner fee. Choose one of the presets above.`);
}
function describe(note = "") {
  const c = configs.get(val("cfg"));
  show("cfgInfo", !c ? note || "Choose a preset." : { note, ownerStartingFeePercent: c.ownerPct ?? "unavailable", totalStartingFeePercent: c.totalPct ?? "unavailable",
    warning: "Starting (cliff) rate. Schedules or dynamic fees can change the rate charged.", configHash: c.hash, onChainFields: c.fields });
}
on("addCfg", () => addConfig(val("cfgId")));
$("cfg").addEventListener("change", () => { describe(); clear(); });

/* Create */
on("create", async () => {
  const c = configs.get(val("cfg"));
  if (!c) throw new Error("Choose an approved Config first");
  const name = val("name"), symbol = val("symbol"), uri = val("uri");
  if (!name || !symbol || !uri) throw new Error("Name, symbol and metadata URI are required");
  await addConfig(String(c.id)); // re-check enabled state
  const t = sdk.buildCreateAmmoraV4Launch({ name, symbol, metadataURI: uri, creatorMetadataURI: uri, tokenDecimals: c.cfg.tokenDecimals }, c.id, c.cfg.poolCreationFee);
  await preview({ action: "Create token and bonding curve", name, symbol, configId: c.id, creationFeeETH: formatEther(t.value), tradingFees: c.fields },
    { to: L.factory, data: t.data, value: t.value },
    async r => {
      const made = sdk.parseAmmoraV4LaunchCreatedReceipt(r, L.factory);
      if (made.configHash !== c.hash) throw new Error("Receipt Config does not match the reviewed Config");
      $("curve").value = made.curve;
      return { token: made.token, curve: made.curve, next: "Quotes use a confirmed snapshot. Wait for 12+ confirmations before trading." };
    });
});

/* Curve state */
async function load() {
  const curve = getAddress(val("curve")), block = await snapshot();
  const curveSdk = new sdk.AmmoraV4LaunchCurveClient(client, curve, core);
  const state = await curveSdk.getStateAtBlock(block);
  const token = await client.readContract({ address: L.factory, abi: sdk.ammoraLaunchFactoryV4Abi, functionName: "tokenForCurve", args: [curve], blockNumber: block });
  if (token === zeroAddress || token.toLowerCase() !== state.baseToken.toLowerCase() || state.feePolicy.toLowerCase() !== L.feePolicy.toLowerCase()
    || state.feePolicyVersion !== sdk.AMMORA_FEE_POLICY_VERSION) throw new Error("This curve is not from the reviewed factory and fee policy");
  return { curve, block, curveSdk, state };
}
const decimals = (a: Address) => client.readContract({ address: a, abi: erc20Abi, functionName: "decimals" });

/* Trade */
on("trade", async () => {
  clear("Quoting…");
  const from = me(), { curve, block, curveSdk, state } = await load();
  if (state.status !== 1) throw new Error("Curve is not active. See the graduation view.");
  const sell = val("side") === "sell";
  const tokenIn = sell ? state.baseToken : state.quoteToken, tokenOut = sell ? state.quoteToken : state.baseToken;
  const [dIn, dOut] = await Promise.all([decimals(tokenIn), decimals(tokenOut)]);
  const amountIn = parseUnits(val("amount"), dIn), bps = Math.round(Number(val("slip")) * 100);
  if (amountIn <= 0n || !(bps >= 0 && bps <= 1000)) throw new Error("Enter a positive amount and slippage from 0 to 10%");
    const quote = await curveSdk.quoteExactInputAtBlock(amountIn, sell, block); if (quote.amountLeft > 0n) throw new Error("Order too large for the curve. Try a smaller amount."); const fill = { kind: "full" as string, allowPartialFill: false }, wouldLeaveTerminalDust = false;
  if (fill.kind === "terminal-dust" || wouldLeaveTerminalDust) throw new Error("This order hits or would leave terminal dust. Do not approve. Try a different amount or ask the operator.");
  if (fill.kind !== "full" && (sell || fill.kind !== "graduation-boundary")) throw new Error(`Partial fill (${fill.kind}) is not allowed. Try a smaller amount.`);
  const minOut = quote.amountOut * BigInt(10_000 - bps) / 10_000n || 1n;
  const summary = { action: sell ? "Sell" : "Buy", market: curve, quotedAtBlock: block, fill: fill.kind,
    pay: formatUnits(quote.amountIn, dIn), unusedInput: formatUnits(quote.amountLeft, dIn),
    expected: formatUnits(quote.amountOut, dOut), minimum: formatUnits(minOut, dOut), curveFeeRawUnits: quote.fee };
  const [balance, allowance] = await Promise.all([
    client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [from] }),
    client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "allowance", args: [from, curve] })]);
  if (balance < quote.amountIn) throw new Error(`Insufficient balance. You have ${formatUnits(balance, dIn)}.`);
  if (allowance < quote.amountIn) return preview({ ...summary, step: "1 of 2: exact token approval. After it confirms, quote again to preview the swap and its gas." },
    { to: tokenIn, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [curve, quote.amountIn] }) });
  const deadline = (await client.getBlock()).timestamp + 1200n;
  await preview({ ...summary, step: "Swap", deadline }, { to: curve, data: encodeFunctionData({ abi: sdk.ammoraLaunchPoolV4Abi, functionName: "swapExactInput",
    args: [amountIn, minOut, sell, fill.allowPartialFill, from, deadline] }) });
});

on("wrap", async () => {
  clear();
  const value = parseUnits(val("amount"), 18);
  const { state } = await load();
  const weth = dep.contracts.tokens.wrappedNative;
  if (state.quoteToken.toLowerCase() !== weth.toLowerCase()) throw new Error("This curve's quote token is not WETH");
  await preview({ action: "Wrap ETH to WETH" }, { to: weth, value, data: encodeFunctionData({ abi: parseAbi(["function deposit() payable"]), functionName: "deposit" }) });
});

/* Graduation */
on("grad", async () => {
  const { curve, block, state } = await load();
  // The registry has no documented curve->config lookup here, so the target comes from the selected Config.
  const c = configs.get(val("cfg"));
  const reserveKey = Object.keys(state).find(k => /^(real)?quoteReserve$/i.test(k));
  const target = c?.cfg.migrationQuoteThreshold as bigint | undefined;
  const pct = reserveKey && target ? Math.min(100, Number((state as any)[reserveKey] * 10_000n / target) / 100) : undefined;
  $<HTMLProgressElement>("bar").value = state.status >= 2 ? 100 : pct ?? 0;
  show("gradInfo", { curve, asOfBlock: block, stage: ["Not started", "Active on the curve", "Ready to migrate", "Migrated"][state.status],
    progressPercent: pct ?? "unavailable (select this token's Config; see raw state)", configUsedForTarget: c?.id, quoteTargetRaw: target,
    canonicalPool: state.status === 3 ? state.canonicalPool : undefined, rawState: state });
});

on("migrate", async () => {
  clear();
  const { curve, block, curveSdk, state } = await load();
  if (state.status !== 2) throw new Error("Migration is only available when the curve is ready to migrate");
  const p = await curveSdk.planMigrateAtBlock(block);
  await preview({ action: "Migrate liquidity to the pool (no buy)" }, p.transaction as Tx,
    async r => sdk.parseAmmoraV4MigratedReceipt(r, curve));
});

/* Wallet and signing */
const eth = (window as any).ethereum;
on("connect", async () => {
  if (!eth) throw new Error("No injected wallet found");
  const [a] = await eth.request({ method: "eth_requestAccounts" });
  const wallet = createWalletClient({ chain, transport: custom(eth) });
  try { await wallet.switchChain({ id: chain.id }); } catch { await wallet.addChain({ chain }); await wallet.switchChain({ id: chain.id }); }
  account = getAddress(a); show("who", account); clear();
});
eth?.on?.("accountsChanged", () => { account = undefined; show("who", "Account changed. Reconnect."); clear(); });
eth?.on?.("chainChanged", () => clear("Network changed. Preview again."));
for (const id of ["name", "symbol", "uri", "curve", "side", "amount", "slip"]) $(id).addEventListener("input", () => clear());
$("ok").addEventListener("change", () => { $<HTMLButtonElement>("send").disabled = !(plan && $("ok").checked); });

on("send", async () => {
  const p = plan;
  if (!p || !$("ok").checked) return;
  clear("Waiting for wallet…");
  if (Date.now() - p.made > 60_000) throw new Error("Preview expired. Preview again.");
  const wallet = createWalletClient({ account: p.account, chain, transport: custom(eth) });
  if (await wallet.getChainId() !== chain.id || !(await wallet.getAddresses()).includes(p.account)) throw new Error("Wallet account or network changed");
  await client.call({ account: p.account, ...p.tx });
  const hash = await wallet.sendTransaction(p.tx);
  show("plan", "Submitted. Do not resend while it is pending."); show("log", { submitted: hash });
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`Reverted: ${hash}`);
  show("log", { confirmed: hash, block: receipt.blockNumber, result: await p.after?.(receipt) });
  show("plan", "Nothing to sign.");
});

for (const id of (import.meta.env.VITE_APPROVED_CONFIG_IDS ?? "").split(",").map((s: string) => s.trim()).filter(Boolean))
  void addConfig(id).catch(e => show("log", `Config ${id}: ${e.shortMessage ?? e.message}`));
