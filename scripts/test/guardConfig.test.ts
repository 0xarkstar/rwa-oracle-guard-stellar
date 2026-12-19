import { Address, contract, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { assetConfigs, assetScVal, decodeReasons, guardConstructorArgs } from "../src/deploy/guardConfig.js";
import { deployment, keyRoles, type KeyRole } from "../src/testnet.js";

const keys = Object.fromEntries(keyRoles.map(role => [role, Keypair.random()])) as Record<KeyRole, Keypair>;
const d = deployment(keys, "deployed");
const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const ids = { challenge: id(1), sdexFeed: id(2), secondaryFeed: id(3) };
const { tUSTRY, CETES, XLM } = assetConfigs(d, ids);

it("encodes SAC addresses and XLM symbols as SEP-40 asset vectors", () => {
  for (const [asset, sac] of [
    [tUSTRY.asset, d.assets.tUSTRY.sacId], [CETES.asset, d.etherfuseSandbox.assets.CETES.sacId],
  ] as const) {
    const encoded = assetScVal(asset);
    expect(encoded.value?.map(v => v.type)).toEqual(["scvSymbol", "scvAddress"]);
    expect(scValToNative(encoded)).toEqual(["Stellar", sac]);
  }
  const encoded = assetScVal(XLM.asset);
  expect(encoded.value?.map(v => v.type)).toEqual(["scvSymbol", "scvSymbol"]);
  expect(scValToNative(encoded)).toEqual(["Other", "XLM"]);
});

it("configures both demo feeds, watched SAC holders and guard limits in 14-decimal units", () => {
  expect(tUSTRY.config).toMatchObject({
    token: d.assets.tUSTRY.sacId, watch_holders: [d.publicKeys.marketMaker, d.publicKeys.distributor],
    issuer: d.publicKeys.issuer, attesters: [d.publicKeys.attester], min_attesters: 1, challenge_contract: ids.challenge,
    sources: [ids.sdexFeed, ids.secondaryFeed].map(contract => ({
      source: { tag: "Sep40", values: [{ contract, asset: tUSTRY.asset }] },
    })),
    nav: {
      quote: { tag: "Usd" }, publishers: [d.publicKeys.navPublisher, d.publicKeys.navPublisher2],
      nav_quorum: 2, nav_agree_bps: 10,
      expected_daily_accrual_bps: 1, jump_tolerance_bps: 20,
    },
    thresholds: {
      min_sources: 2, nav_dev_caution_bps: 50, nav_dev_halt_bps: 300,
      min_volume_24h_usd: 100_000_000_000_000n, min_trades_24h: 2,
    },
    schedule: { always_open: false, weekday_mask: 31, open_minute: 810, close_minute: 1200 },
  });
});

it("maps CETES to RedStone with MXN conversion and XLM to two always-open USD feeds", () => {
  const { redStone, reflectorCex, reflectorFx } = d.externalOracles;
  expect(CETES.config).toMatchObject({
    sources: [{ source: { tag: "RedStone", values: [{ contract: redStone.contractId, feed_id: "CETES" }] } }],
    fx: [{ source: { tag: "Sep40", values: [{
      contract: reflectorFx.contractId, asset: { tag: "Other", values: ["MXN"] },
    }] } }],
    watch_holders: [], nav: { quote: { tag: "Fx" }, publishers: [d.publicKeys.navPublisher], nav_quorum: 1 },
    attesters: [], min_attesters: 0,
    thresholds: { min_sources: 1 },
    schedule: { always_open: false, weekday_mask: 31, open_minute: 870, close_minute: 1260 },
  });
  expect(XLM.config).toMatchObject({
    sources: [
      { max_age_secs: 900n, source: { tag: "Sep40", values: [{ contract: reflectorCex.contractId, asset: XLM.asset }] } },
      { max_age_secs: 7200n, source: { tag: "RedStone", values: [{ contract: redStone.contractId, feed_id: "XLM" }] } },
    ],
    nav: undefined, attesters: [], min_attesters: 0,
    watch_holders: [], thresholds: { min_sources: 1 }, schedule: { always_open: true },
  });
});

it("encodes the original and timelocked constructors from the WASM spec", () => {
  const input = (name: string, type: xdr.ScSpecTypeDef = xdr.ScSpecTypeDef.scSpecTypeAddress()) =>
    new xdr.ScSpecFunctionInputV0({ doc: "", name, type });
  const spec = (...inputs: xdr.ScSpecFunctionInputV0[]) => new contract.Spec([
    xdr.ScSpecEntry.scSpecEntryFunctionV0(new xdr.ScSpecFunctionV0({
      doc: "", name: "__constructor", inputs, outputs: [],
    })),
  ]);
  const admin = Keypair.random().publicKey();
  const guardian = d.publicKeys.guardian;
  const args = (s: contract.Spec) => guardConstructorArgs(s, admin, guardian).map(v => scValToNative(v));
  expect(args(spec(input("admin")))).toEqual([admin]);
  const delay = input("delay_secs", xdr.ScSpecTypeDef.scSpecTypeU64());
  expect(args(spec(input("admin"), input("guardian"), delay))).toEqual([admin, guardian, 300n]);
});

it("decodes the guard reason mask in ascending bit order", () => {
  expect(decodeReasons(0x38000)).toEqual(["SOURCE_CHANGE", "REFRESH_REQUIRED", "NAV_DISAGREE"]);
  expect(decodeReasons(0)).toEqual([]);
  expect(decodeReasons(0x5021)).toEqual(["SOURCES_LOW", "NAV_DEVIATION", "CHALLENGED", "FALLBACK_PRICE"]);
  expect(decodeReasons(0x7fff)).toHaveLength(15);
});
