import { Address, Asset, Horizon, Operation } from "@stellar/stellar-sdk";
import { guardReport, type GuardReportValue } from "../attack/plan.js";
import type { Run } from "../attack/record.js";
import { horizonSnapshot, PRICE_ONE, type Ctx } from "../attack/replay.js";
import { address, connect, priceArg, snapshotArg, u32, u64 } from "../attack/testnet.js";
import { loadDeployment } from "../deploy/plan.js";
import { codeHash } from "../deploy/rpc.js";
import { loadBlendKeys, loadKeys, network } from "../testnet.js";
import {
  balance, client, customContractId, readPositions, readReserve, saveDeployment, sha256, submitArgs, type WithBlend,
} from "./chain.js";
import { amount } from "./market.js";
import { underlyingB } from "./math.js";
import { compareGuards, copyCetesNav, guardConfig, guardRoles, stellarAsset } from "./navGuard.js";
import { collect, navNote, navPools, withdrawable, withoutNav, type BlendNav, type NavPool } from "./navPlan.js";
import { lenderDeposit } from "./plan.js";
import { preparePool } from "./setup.js";

export type WithNav = WithBlend & { blendNav?: BlendNav };

export async function navSetup(fresh: boolean) {
  const d: WithNav = loadDeployment();
  const { blend, contracts } = d;
  if (!contracts || !blend?.pools || blend.pending) throw new Error("Run blend -- setup first");
  const roles = loadKeys(false);
  const { blendAdmin, blendLender: lender, blendAttacker: attacker, blendBorrower: borrower } = loadBlendKeys();
  const adminId = blendAdmin.publicKey();
  if (blend.publicKeys.blendAdmin !== adminId || roles.admin.publicKey() !== d.publicKeys.admin) {
    throw new Error("Role keys differ from deployments/testnet.json");
  }
  const salt = sha256("rwa-oracle-guard guard without NAV");
  const without = customContractId(d.publicKeys.admin, salt);
  const nav = d.blendNav ??= { note: navNote, guardWithoutNav: without, setup: [] };
  if (nav.guardWithoutNav !== without) throw new Error("Unexpected address of the guard without NAV");
  const save = () => saveDeployment(d);
  const c = client(nav.setup, label => console.log(label), save);

  // The second guard: same Wasm, same roles, same settings, no NAV for tUSTRY.
  const deployed = await guardRoles(contracts.guard);
  const wasmHash = await codeHash(contracts.guard);
  if (!wasmHash || !deployed.finalized) throw new Error("The deployed guard is missing or not finalized");
  if (!await codeHash(without)) {
    await c.send("deploy guard without NAV", roles.admin, Operation.createCustomContract({
      address: Address.fromString(d.publicKeys.admin), wasmHash: Buffer.from(wasmHash, "hex"), salt,
      constructorArgs: [address(deployed.admin), address(deployed.guardian), u64(deployed.delay)],
    }));
  }
  const tUSTRY = stellarAsset(blend.collateral);
  const cetes = stellarAsset(blend.borrowable);
  for (const [name, asset, change] of [["tUSTRY", tUSTRY, withoutNav], ["CETES", cetes, undefined]] as const) {
    const original = await guardConfig(contracts.guard, asset);
    if (!original) throw new Error(`The deployed guard has no ${name} settings`);
    if (!await guardConfig(without, asset)) {
      await c.call(`guard without NAV set_asset ${name}`, roles.admin, without, "set_asset", asset, change ? change(original) : original);
    }
  }
  if (!(await guardRoles(without)).finalized) {
    await c.call("guard without NAV finalize_setup", roles.admin, without, "finalize_setup");
  }
  const { differences } = await compareGuards(contracts.guard, without, { tUSTRY: blend.collateral, CETES: blend.borrowable });
  console.log("The guards differ in", differences);

  // A first round in each guard. The pools can only be read once their oracle has prices.
  const chain = connect({ asset: blend.collateral, transactions: [] } as unknown as Run, d);
  const now = async () => BigInt(await chain.now());
  for (const feed of ["sdexFeed", "secondaryFeed"] as const) {
    await c.call(`${feed} set_sep`, roles.marketMaker, contracts[feed], "set_sep", tUSTRY,
      priceArg({ price: PRICE_ONE, timestamp: await now() }), u32(14));
  }
  await copyCetesNav(c, roles.navPublisher, { from: contracts.guard, to: without, cetes, ts: await now() });
  const snapshot = await horizonSnapshot({ c: chain } as Ctx);
  for (const [name, guard] of [["without NAV", without], ["with NAV", contracts.guard]]) {
    await c.call(`guard ${name} post_snapshot`, roles.attester, guard, "post_snapshot",
      tUSTRY, address(d.publicKeys.attester), snapshotArg(snapshot));
    for (const [code, asset] of [["tUSTRY", tUSTRY], ["CETES", cetes]] as const) {
      const report = guardReport(await c.call(`guard ${name} refresh ${code}`, roles.agent, guard, "refresh", asset) as GuardReportValue);
      console.log(`guard ${name}`, code, report.state, report.reasonNames, String(report.price));
    }
  }

  if (fresh || !nav.pools) nav.pending ??= { salt: "nav " + Date.now(), pools: {} };
  const pools = nav.pending?.pools ?? nav.pools!;
  const oracles: Record<NavPool, string> = { oneFeed: contracts.sdexFeed, severalFeeds: without, withNav: contracts.guard };
  for (const name of navPools) {
    pools[name] = await preparePool({ c, admin: blendAdmin, blend, save }, name, oracles[name],
      pools[name], nav.pending && { salt: `${nav.pending.salt} ${name}`, store: id => { pools[name] = id; } });
  }

  const supplied = await Promise.all(navPools.map(name => readPositions(adminId, pools[name]!, lender.publicKey())));
  const missing = navPools.filter((_, i) => !Object.keys(supplied[i].supply).length);
  await fundLender(lenderDeposit * BigInt(missing.length) - await balance(adminId, blend.borrowable, lender.publicKey()));
  for (const name of missing) {
    await c.call(`lender supplies CETES ${name}`, lender, pools[name]!, "submit",
      ...submitArgs(lender.publicKey(), [{ type: "supply", asset: blend.borrowable, amount: lenderDeposit }]));
  }
  if (nav.pending && nav.pools) (nav.earlierPools ??= []).push(nav.pools);
  nav.pools = { oneFeed: pools.oneFeed!, severalFeeds: pools.severalFeeds!, withNav: pools.withNav! };
  delete nav.pending;
  save();
  console.log("deployments/testnet.json blendNav", nav);

  // Demo CETES that earlier runs left with the attacker, the borrower and the guarded pools go back first.
  async function fundLender(needed: bigint) {
    if (needed <= 0n) return;
    const issued = new Asset("CETES", d.etherfuseSandbox.issuer);
    const holders = await Promise.all([attacker, borrower].map(async key =>
      ({ from: key, available: await balance(adminId, blend!.borrowable, key.publicKey()) })));
    const returned = collect(needed, holders);
    if (returned.parts.length) {
      await c.classic("attacker and borrower return CETES to the lender", blendAdmin, returned.parts.map(({ from, amount: part }) =>
        Operation.payment({ source: from.publicKey(), destination: lender.publicKey(), asset: issued, amount: amount(part) })),
      returned.parts.map(p => p.from));
    }
    const earlier = await Promise.all([...(blend!.earlierPools ?? []), blend!.pools!].map(async ({ guard: pool }) => {
      const [reserve, held, positions] = await Promise.all([
        readReserve(adminId, pool, blend!.borrowable), balance(adminId, blend!.borrowable, pool),
        readPositions(adminId, pool, lender.publicKey()),
      ]);
      const claim = underlyingB(reserve, positions.supply[reserve.config.index] ?? 0n);
      return { from: pool, available: withdrawable(reserve, claim, held) };
    }));
    const withdrawn = collect(returned.missing, earlier);
    for (const { from: pool, amount: part } of withdrawn.parts) {
      await c.call("lender withdraws CETES from an earlier guarded pool", lender, pool, "submit",
        ...submitArgs(lender.publicKey(), [{ type: "withdraw", asset: blend!.borrowable, amount: part }]));
    }
    if (withdrawn.missing) {
      await c.classic("lender buys CETES with XLM", lender, [Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(), sendMax: "5000", destination: lender.publicKey(), destAsset: issued, destAmount: amount(withdrawn.missing),
      })]);
    }
  }
}
