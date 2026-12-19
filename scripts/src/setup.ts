import {
  AuthClawbackEnabledFlag, AuthRequiredFlag, AuthRevocableFlag,
  Horizon, Memo, Operation, TransactionBuilder, type xdr,
} from "@stellar/stellar-sdk";
import { demoAssets, labels, network, roles, type Role } from "./testnet.js";

export const txOptions = { networkPassphrase: network.networkPassphrase, fee: "200000" };

type Accounts = Record<Role, Horizon.AccountResponse>;
type Plan = { role: Role; step: string; operations: xdr.Operation[]; memo?: string };
type SeedStage = "empty" | "offers" | "trades" | "seeded";
const marker = "tUSTRY-tUSDC-seeded";
const offerMemo = "tUSTRY-tUSDC-offers";
const tradeMemo = "tUSTRY-tUSDC-trades";

// Each DEX batch is atomic. Its memo survives a stop before the final marker.
async function confirmed(horizon: Horizon.Server, source: string, memo: string) {
  let page = await horizon.transactions().forAccount(source).order("desc").limit(200).call();
  while (page.records.length) {
    if (page.records.some(tx => tx.successful && tx.source_account === source &&
        tx.memo_type === "text" && tx.memo === memo)) return true;
    page = await page.next();
  }
  return false;
}

export async function seedStage(horizon: Horizon.Server, { marketMaker, trader }: Accounts): Promise<SeedStage> {
  if (marketMaker.data_attr[marker]) return "seeded";
  if (await confirmed(horizon, trader.id, tradeMemo)) return "trades";
  if (await confirmed(horizon, marketMaker.id, offerMemo)) return "offers";
  return "empty";
}

export function buildSetup(accounts: Accounts, stage: SeedStage) {
  const { issuer, trader } = accounts;
  const assets = demoAssets(issuer.id);
  const plan: Plan[] = [];
  const options: xdr.Operation[] = [];
  const { auth_revocable, auth_clawback_enabled, auth_required } = issuer.flags;
  if (!auth_revocable || !auth_clawback_enabled || auth_required) {
    options.push(Operation.setOptions({
      setFlags: AuthRevocableFlag | AuthClawbackEnabledFlag, clearFlags: AuthRequiredFlag,
    }));
  }
  for (const code of Object.keys(assets) as (keyof typeof assets)[]) {
    if (!issuer.data_attr[code]) {
      options.push(Operation.manageData({ name: code, value: labels[code] }));
    }
  }
  if (options.length) plan.push({ role: "issuer", step: "configure issuer", operations: options });

  const payments: xdr.Operation[] = [];
  for (const role of roles) {
    if (role === "issuer") continue;
    const account = accounts[role];
    const trusts: xdr.Operation[] = [];
    for (const asset of Object.values(assets)) {
      const line = account.balances.find(b => "asset_code" in b &&
        b.asset_code === asset.code && b.asset_issuer === issuer.id);
      if (!line) trusts.push(Operation.changeTrust({ asset, source: account.id }));
      // Creating or repairing a trustline can succeed before distribution.
      if (!line || Number(line.balance) === 0) {
        payments.push(Operation.payment({
          destination: account.id, asset, amount: role === "distributor" ? "10000" : "100",
        }));
      }
    }
    if (trusts.length) plan.push({ role, step: "trust assets for " + role, operations: trusts });
  }
  if (payments.length) plan.push({ role: "issuer", step: "distribute assets", operations: payments });

  const { tUSTRY: base, tUSDC: counter } = assets;
  if (stage === "empty") {
    const offers: xdr.Operation[] = [];
    for (const spread of [1, 2]) {
      offers.push(Operation.manageSellOffer({
        selling: base, buying: counter, amount: "5", price: { n: 100 + spread, d: 100 },
      }));
      offers.push(Operation.manageBuyOffer({
        selling: counter, buying: base, buyAmount: "5", price: { n: 100 - spread, d: 100 },
      }));
    }
    plan.push({ role: "marketMaker", step: "post offers", operations: offers, memo: offerMemo });
  }
  if (stage === "empty" || stage === "offers") {
    plan.push({ role: "trader", step: "seed trades", memo: tradeMemo, operations: seedTrades(issuer.id, trader.id) });
  }
  if (stage !== "seeded") {
    plan.push({ role: "marketMaker", step: "mark market seeded", operations: [
      Operation.manageData({ name: marker, value: "1" }),
    ] });
  }
  return plan;
}

export function seedTrades(issuer: string, trader: string) {
  const { tUSTRY: base, tUSDC: counter } = demoAssets(issuer);
  return [
    Operation.pathPaymentStrictReceive({
      destination: trader, sendAsset: counter, sendMax: "1.01", destAsset: base, destAmount: "1",
    }),
    Operation.pathPaymentStrictReceive({
      destination: trader, sendAsset: base, sendMax: "1", destAsset: counter, destAmount: "0.99",
    }),
  ];
}

// Build just before submission for fresh time bounds. build() advances this role's sequence.
export function setupTransaction(accounts: Accounts, { role, operations, memo }: Plan) {
  const builder = new TransactionBuilder(accounts[role], txOptions);
  for (const operation of operations) builder.addOperation(operation);
  if (memo) builder.addMemo(Memo.text(memo));
  return builder.setTimeout(180).build();
}
