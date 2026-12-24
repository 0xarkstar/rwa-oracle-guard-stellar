import { Networks, rpc } from "@stellar/stellar-sdk";
import testnet from "../../../deployments/desk-testnet.json";
import { World } from "./chain";
import type { Parts } from "./ours";

// The comparing pool of the testnet desk.
export const comparingPool: Parts = {
  pool: testnet.pools.both, guard: testnet.guards.both, feeds: [testnet.feeds.feedA, testnet.feeds.feedB], publisher: testnet.desk,
};
export const mainnetWorld = () => new World(new rpc.Server("https://mainnet.sorobanrpc.com"), Networks.PUBLIC);
export const testnetWorld = () => new World(new rpc.Server(testnet.rpcUrl), Networks.TESTNET);
