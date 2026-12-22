import { createHash } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import {
  Account, Address, Contract, hash, Operation, rpc, scValToNative, TransactionBuilder, xdr, type Keypair,
} from "@stellar/stellar-sdk";
import { padResources } from "../../../shared/soroban.js";
import { address, i128, u32 } from "../attack/testnet.js";
import type { Transaction } from "../attack/record.js";
import type { Deployment } from "../deploy/plan.js";
import { read, server, writer } from "../deploy/rpc.js";
import { txOptions } from "../setup.js";
import { submit } from "../submit.js";
import { deploymentFile, network } from "../testnet.js";
import type { Positions, Reserve } from "./math.js";
import { refusal } from "./refusal.js";

export type Side = "guard" | "naive";
export const sides = ["guard", "naive"] as const;

// blend-utils testnet.contracts.json, read 2026-12-22. Setup checks each hash
// against the instance Blend published before using it.
export const published = {
  comet: { id: "CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM",
    hash: "8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36" },
  cometFactory: { id: "CDX2TKELFKHP2MWISDCXWWZ73CL7F57GHYRJAWJWNOTLNJNNM7XLT4JY",
    hash: "bf7adb09076853eb3aa569278754111d86e161e35e7dc6a984ecde2b9d6700ae" },
  emitter: { id: "CC3WJVJINN4E3LPMNTWKK7LQZLYDQMZHZA7EZGXATPHHBPKNZRIO3KZ6",
    hash: "438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89" },
  poolFactoryV2: { id: "CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6",
    hash: "31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9" },
  backstopV2: { id: "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA",
    hash: "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2" },
  // The pool named TestnetV2.
  lendingPoolV2: { id: "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF",
    hash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e" },
} as const;

export type BlendDeployment = {
  note: string;
  publicKeys: Record<string, string>;
  tokens: { tBLND: string; tBUSD: string };
  comet?: string; backstop?: string; poolFactory?: string;
  collateral: string; borrowable: string;
  pools?: Record<Side, string>;
  // Pairs that earlier runs used. Their records name the same IDs.
  earlierPools?: Record<Side, string>[];
  setup: Transaction[];
  // A pool pair that setup has not finished.
  pending?: { salt: string; pools: Partial<Record<Side, string>> };
};
export type WithBlend = Deployment & { blend?: BlendDeployment };

export function saveDeployment(d: WithBlend) {
  const temp = new URL(`testnet-${process.pid}.tmp`, deploymentFile);
  writeFileSync(temp, JSON.stringify(d, null, 2) + "\n");
  renameSync(temp, deploymentFile);
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest();
export const str = (s: string) => xdr.ScVal.scvString(s);
export const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(b);
export const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);
export function struct(fields: Record<string, xdr.ScVal>) {
  return xdr.ScVal.scvMap(Object.keys(fields).sort().map(key =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key] })));
}

export function customContractId(deployer: string, salt: Uint8Array) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: hash(network.networkPassphrase),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(deployer).toScAddress(), salt,
    })),
  }));
  return Address.contract(Buffer.from(hash(preimage.toXdr()))).toString();
}

// The address is saved before the transaction is sent, so a lost confirmation
// cannot strand a contract that a second deployment would collide with.
export async function deployOnce(saved: string | undefined, { predict, exists, save, deploy }: {
  predict: () => Promise<string>; exists: (id: string) => Promise<boolean>;
  save: (id: string) => void; deploy: () => Promise<string>;
}) {
  if (saved && await exists(saved)) return saved;
  const id = saved ?? await predict();
  if (!saved) save(id);
  const deployed = await deploy();
  if (deployed !== id) throw new Error(`Expected a contract at ${id}, got ${deployed}`);
  return id;
}

// RequestType in pool/src/pool/actions.rs.
export const requestType = { supply: 0, withdraw: 1, supplyCollateral: 2, withdrawCollateral: 3, borrow: 4 } as const;
export function submitArgs(user: string, requests: { type: keyof typeof requestType; asset: string; amount: bigint }[]) {
  return [address(user), address(user), address(user), vec(requests.map(r => struct({
    request_type: u32(requestType[r.type]), address: address(r.asset), amount: i128(r.amount),
  })))];
}

// With `save`, the list is stored before each transaction is sent, so a lost reply
// keeps its hash, and a rejected one is dropped. A run record keeps its failures.
export function client(transactions: Transaction[], onStep: (label: string) => void = () => {}, save?: () => void) {
  function track(step: string, hashHex: string) {
    if (!transactions.some(t => t.hash === hashHex)) transactions.push({ step, hash: hashHex });
    save?.();
  }
  function rejected(hashHex?: string) {
    const index = transactions.findIndex(t => t.hash === hashHex);
    if (!save || index < 0) return;
    transactions.splice(index, 1);
    save();
  }
  async function send(label: string, key: Keypair, op: xdr.Operation) {
    onStep(label);
    const pending: NonNullable<Deployment["pending"]> = { contracts: {}, completed: [] };
    let sent: string | undefined;
    return writer(pending, () => {
      if (pending.transaction) track(label, sent = pending.transaction.hash);
      else rejected(sent);
    })(key, op, label);
  }
  const call = (label: string, key: Keypair, id: string, method: string, ...args: xdr.ScVal[]) =>
    send(label, key, new Contract(id).call(method, ...args));
  // Operations may name other source accounts. They only co-sign, so their sequence numbers stay untouched.
  async function classic(label: string, source: Keypair, ops: xdr.Operation[], cosigners: Keypair[] = []) {
    onStep(label);
    const builder = new TransactionBuilder(await server.getAccount(source.publicKey()), txOptions);
    for (const op of ops) builder.addOperation(op);
    const tx = builder.setTimeout(180).build();
    tx.sign(source, ...cosigners);
    const hashHex = Buffer.from(tx.hash()).toString("hex");
    track(label, hashHex);
    await submit(server, tx, label, () => rejected(hashHex));
  }
  async function simulate(source: string, id: string, method: string, ...args: xdr.ScVal[]) {
    const tx = new TransactionBuilder(new Account(source, "0"), txOptions)
      .addOperation(new Contract(id).call(method, ...args)).setTimeout(180).build();
    return server.simulateTransaction(tx);
  }
  // The contract's answer without a transaction.
  async function attempt(source: string, id: string, method: string, ...args: xdr.ScVal[]) {
    const sim = await simulate(source, id, method, ...args);
    if (rpc.Api.isSimulationError(sim)) return { ok: false as const, ...refusal(sim.error), raw: sim.error };
    return { ok: true as const, value: sim.result && scValToNative(sim.result.retval) };
  }
  // Simulation refuses to prepare a failing call. Reuse the footprint of an
  // accepted one so the network itself executes and rejects it.
  async function sendRefused(label: string, key: Keypair, id: string, method: string, args: xdr.ScVal[],
    template: xdr.SorobanTransactionData) {
    onStep(label);
    const contractFn = new xdr.InvokeContractArgs({
      contractAddress: new Contract(id).address().toScAddress(), functionName: method, args,
    });
    const auth = [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(contractFn), subInvocations: [],
      }),
    })];
    const tx = new TransactionBuilder(await server.getAccount(key.publicKey()), txOptions)
      .addOperation(Operation.invokeContractFunction({ contract: id, function: method, args, auth }))
      .setSorobanData(template).setTimeout(180).build();
    tx.sign(key);
    const hashHex = Buffer.from(tx.hash()).toString("hex");
    track(label, hashHex);
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") throw new Error(`${label}: RPC submission ${sent.status}`);
    console.log(label, "transaction", hashHex);
    const result = await server.pollTransaction(hashHex, { attempts: 60 });
    if (result.status !== "FAILED") throw new Error(`${label}: expected a failed transaction, got ${result.status}`);
    const outcome = result.resultXdr.result;
    const codes = outcome.type === "txFailed"
      ? outcome.value.map(op => op.type === "opInner" ? op.value.value.type : op.type) : [];
    if (!codes.includes("invokeHostFunctionTrapped")) throw new Error(`${label}: failed with ${outcome.type} ${codes}`);
    return { hash: hashHex, ledger: result.ledger, result: outcome.type, operation: codes[0] };
  }
  async function diagnostics(hashHex: string) {
    const result = await server.getTransaction(hashHex);
    return result.status === "NOT_FOUND" ? [] : result.diagnosticEventsXdr ?? [];
  }
  async function footprint(source: string, id: string, method: string, args: xdr.ScVal[]) {
    const sim = await simulate(source, id, method, ...args);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
    padResources(sim.transactionData, true);
    return sim.transactionData.build();
  }
  return { send, call, classic, simulate, attempt, sendRefused, diagnostics, footprint };
}
export type BlendClient = ReturnType<typeof client>;

export const readReserve = (source: string, pool: string, asset: string) =>
  read(source, pool, "get_reserve", address(asset)) as Promise<Reserve>;
export const readPositions = (source: string, pool: string, user: string) =>
  read(source, pool, "get_positions", address(user)) as Promise<Positions>;
export const balance = (source: string, token: string, holder: string) =>
  read(source, token, "balance", address(holder)) as Promise<bigint>;
