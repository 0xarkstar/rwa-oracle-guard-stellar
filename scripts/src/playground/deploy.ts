import { randomBytes } from "node:crypto";
import { Address, Horizon, Keypair, Operation } from "@stellar/stellar-sdk";
import type { Transaction } from "../attack/record.js";
import { client, customContractId, saveDeployment } from "../blend/chain.js";
import { loadDeployment, type Deployment } from "../deploy/plan.js";
import { read } from "../deploy/rpc.js";
import { wasmLoader } from "../deploy/wasm.js";
import { fundedAccount, network } from "../testnet.js";
import { asset, guardConfigs } from "./config.js";

export type PlaygroundDeployment = {
  note: string; deployer: string; contract: string;
  feedA: string; feedB: string; guardWithoutNav: string; guardWithNav: string;
  setup: Transaction[];
};
export type WithPlayground = Deployment & { playground?: PlaygroundDeployment };

export async function deploy({ replace, wasmDir }: { replace: boolean; wasmDir?: string }) {
  const d: WithPlayground = loadDeployment();
  if (d.playground && !replace) throw new Error("The playground is already deployed. Use --replace for a new one");
  const load = wasmLoader(wasmDir);
  const [guard, feed, playground] = ["guard", "mocks", "playground"].map(load);

  // The key lives in this process only. Once the playground is deployed the account has no role.
  // After an interruption a new run starts from the beginning with another account.
  const key = Keypair.random();
  const deployer = key.publicKey();
  await fundedAccount(new Horizon.Server(network.horizonUrl), deployer);
  const setup: Transaction[] = [];
  const { send, call } = client(setup);

  const create = async (step: string, { hash, spec }: typeof guard, args: object | undefined, salt = randomBytes(32)) => {
    const id = customContractId(deployer, salt);
    await send("deploy " + step, key, Operation.createCustomContract({
      address: Address.fromString(deployer), wasmHash: hash, salt,
      constructorArgs: args ? spec.funcArgsToScVals("__constructor", args) : [],
    }));
    return id;
  };
  await send("upload mocks", key, Operation.uploadContractWasm({ wasm: feed.wasm }));
  await send("upload guard", key, Operation.uploadContractWasm({ wasm: guard.wasm }));
  const feedA = await create("feed A", feed, undefined);
  const feedB = await create("feed B", feed, undefined);

  // The guards name the playground as NAV publisher and next admin before it exists.
  const salt = randomBytes(32);
  const contract = customContractId(deployer, salt);
  const configs = guardConfigs(d, { playground: contract, feedA, feedB });
  const guards = {} as Record<keyof typeof configs, string>;
  for (const side of ["withoutNav", "withNav"] as const) {
    const name = side === "withNav" ? "guard with NAV" : "guard without NAV";
    // Feed A as guardian: a mock feed can sign nothing, so nobody can halt the guard.
    const id = guards[side] = await create(name, guard, { admin: deployer, guardian: feedA, delay: 1n });
    await call("configure " + name, key, id, "set_asset",
      ...guard.spec.funcArgsToScVals("set_asset", { asset, config: configs[side] }));
    await call("nominate playground for " + name, key, id, "propose_admin",
      ...guard.spec.funcArgsToScVals("propose_admin", { admin: contract }));
  }
  // The upload also gives the nominations the second they have to wait.
  await send("upload playground", key, Operation.uploadContractWasm({ wasm: playground.wasm }));
  await create("playground", playground, { parts: {
    feed_a: feedA, feed_b: feedB, guard_without_nav: guards.withoutNav, guard_with_nav: guards.withNav,
  } }, salt);
  for (const id of Object.values(guards)) {
    if (!await read(deployer, id, "setup_finalized")) throw new Error("Guard is not locked: " + id);
  }

  d.playground = {
    note: "Mock feeds and guards of our own that only this contract uses. No lending pool is involved. " +
      "The playground contract is admin of both guards and has no function that uses the role.",
    deployer, contract, feedA, feedB, guardWithoutNav: guards.withoutNav, guardWithNav: guards.withNav, setup,
  };
  saveDeployment(d);
  console.log("deployments/testnet.json playground", d.playground);
}
