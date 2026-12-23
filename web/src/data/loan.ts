// The visitor's own loan from the comparing pool, by plain Blend calls. The account lives in the object below and nowhere else.
import { Asset, Contract, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import { address, ask, owed, tokenUnit, underlying, type Board, type Desk, type Positions } from "./desk";
import { checkSent, insist, newVisitor, returning, rpcServer, TestnetError, told, transact, type Pending, type Server, type Visitor } from "./visitor";

// CLAIM in contracts/desk/src/lib.rs, and what this page borrows against it.
export const claimed = 100n * tokenUnit, borrowed = 50n * tokenUnit;
const readSecs = 15;
// RequestType in blend-contracts-v2, pool/src/pool/actions.rs.
const requestType = { supplyCollateral: 2, withdrawCollateral: 3, borrow: 4, repay: 5 };

export type LoanStep = "account" | "collateral" | "loan" | "repay";
type Sent = "trust" | "claim" | "sync" | "loan" | "repay";
export type Visit = {
  visitor?: Visitor; trusted?: boolean; claimed?: boolean;
  // The step that still waits for an answer.
  pending?: Pending & { step: Sent };
  // The last loan and repayment that reached a ledger.
  loan?: string; repaid?: string;
};
export type Position = { collateral: bigint; debt: bigint };

// The pool said no in the test run, so nothing was sent. `code` is Blend's error number, null without one.
export class Refused extends Error {
  constructor(readonly code: number | null) {
    super("The pool refused the loan. Nothing was borrowed.");
    this.name = "Refused";
  }
}

const int = (n: bigint) => nativeToScVal(n, { type: "i128" });
function submit(d: Desk, user: string, requests: [keyof typeof requestType, string, bigint][]) {
  const fields = (entries: [string, xdr.ScVal][]) => xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
  return new Contract(d.pools.both).call("submit", address(user), address(user), address(user), xdr.ScVal.scvVec(requests.map(([type, asset, amount]) =>
    fields([["address", address(asset)], ["amount", int(amount)], ["request_type", xdr.ScVal.scvU32(requestType[type])]]))));
}

function landed(visit: Visit, step: Sent, hash: string) {
  visit.pending = undefined;
  if (step === "trust") visit.trusted = true;
  if (step === "claim") visit.claimed = true;
  if (step === "loan") [visit.loan, visit.repaid] = [hash, undefined];
  if (step === "repay") visit.repaid = hash;
}

// The node of the test run can be a ledger behind the last transaction, so a refusal is asked for once more.
async function send(server: Server, visit: Visit, step: Sent, operations: xdr.Operation[]) {
  for (let last = false; ; last = true) {
    try {
      const { hash } = await transact(server, visit.visitor!, operations);
      return landed(visit, step, hash);
    } catch (error) {
      const known = told(error);
      if (known.pending) visit.pending = { ...known.pending, step };
      if (known.problem !== "simulation" || last) throw known;
      await new Promise(done => setTimeout(done, 5000));
    }
  }
}

const balance = (server: Server, token: string, user: string) => ask<bigint>(server, token, "balance", address(user));
// Asks until the answer shows the last transaction.
async function seen<T>(read: () => Promise<T>, ok: (answer: T) => boolean) {
  const answer = await insist(readSecs, async () => {
    const found = await read();
    if (!ok(found)) throw new Error("Not yet");
    return found;
  });
  if (answer === undefined) throw new TestnetError("network", "Testnet does not answer, or does not show the last transaction yet. Try again in a minute.");
  return answer;
}

export async function borrow(d: Desk, visit: Visit, onStep: (step: LoanStep) => void = () => {}, server: Server = rpcServer()) {
  try {
    onStep("account");
    if (visit.visitor) await returning(server, visit.visitor);
    else visit.visitor = await newVisitor(server);
    const user = visit.visitor.key.publicKey(), { dUSTRY, dUSD } = d.tokens;
    onStep("collateral");
    if (!visit.trusted) await send(server, visit, "trust", ["dUSTRY", "dUSD"].map(code => Operation.changeTrust({ asset: new Asset(code, d.admin) })));
    // Both calls also copy the latest prices into the pool's oracle.
    if (visit.claimed) await send(server, visit, "sync", [new Contract(d.desk).call("sync")]);
    else await send(server, visit, "claim", [new Contract(d.desk).call("claim", address(user))]);
    onStep("loan");
    const held = await seen(() => balance(server, dUSTRY, user), amount => amount > 0n);
    try {
      await send(server, visit, "loan", [submit(d, user, [["supplyCollateral", dUSTRY, held], ["borrow", dUSD, borrowed]])]);
    } catch (error) {
      if (!(error instanceof TestnetError) || error.problem !== "simulation") throw error;
      const [, code] = /Error\(Contract, #(\d+)\)/.exec(error.cause ?? "") ?? [];
      throw new Refused(code ? Number(code) : null);
    }
  } catch (error) {
    throw error instanceof Refused ? error : told(error);
  }
}

// What the pool has booked for the visitor.
export async function readPosition(d: Desk, visit: Visit, { collateral, loan }: Board, server: Server = rpcServer()): Promise<Position> {
  const booked = await seen(() => positions(server, d, visit), p => !!p.liabilities[loan.config.index]);
  return {
    collateral: underlying(booked.collateral[collateral.config.index], collateral.data.b_rate),
    debt: owed(booked.liabilities[loan.config.index], loan.data.d_rate),
  };
}

// Pays the whole debt and takes the collateral back. Returns the dUSTRY in the visitor's account afterwards, null when it cannot be read.
export async function repay(d: Desk, visit: Visit, server: Server = rpcServer()): Promise<bigint | null> {
  try {
    const user = visit.visitor!.key.publicKey(), { dUSTRY, dUSD } = d.tokens;
    await returning(server, visit.visitor!);
    // Everything the account has: the loan, and the dUSD that came with the claim for the interest. The pool returns what is too much,
    // and never gives back more collateral than there is.
    const held = await seen(() => balance(server, dUSD, user), amount => amount >= borrowed);
    await send(server, visit, "repay", [submit(d, user, [["repay", dUSD, held], ["withdrawCollateral", dUSTRY, 1_000_000n * tokenUnit]])]);
    return await returned(d, visit, server);
  } catch (error) {
    throw told(error);
  }
}
const positions = (server: Server, d: Desk, visit: Visit) => ask<Positions>(server, d.pools.both, "get_positions", address(visit.visitor!.key.publicKey()));
const indebted = (p: Positions) => Object.keys(p.liabilities).length > 0;
// Never rejects: by now the repayment is known, and only the balance can stay unread.
export async function returned(d: Desk, visit: Visit, server: Server = rpcServer()): Promise<bigint | null> {
  try {
    await seen(() => positions(server, d, visit), p => !indebted(p));
    return await seen(() => balance(server, d.tokens.dUSTRY, visit.visitor!.key.publicKey()), amount => amount > 0n);
  } catch {
    return null;
  }
}

// Whether the pool books a debt for the visitor, undefined when testnet does not tell. Sends nothing.
// The books also settle a loan or a repayment that still waits for its own answer.
export async function debtOpen(d: Desk, visit: Visit, server: Server = rpcServer()): Promise<boolean | undefined> {
  const booked = await insist(readSecs, () => positions(server, d, visit));
  if (!booked) return undefined;
  const open = indebted(booked), { pending } = visit;
  if (pending?.step === (open ? "loan" : "repay")) landed(visit, pending.step, pending.hash);
  return open;
}

// Asks once more for the step without an answer. Sends nothing.
export async function checkLoan(visit: Visit, server: Pick<Server, "getTransaction"> = rpcServer()): Promise<Sent> {
  const { step, ...pending } = visit.pending!;
  try {
    const { hash } = await checkSent(pending, server);
    landed(visit, step, hash);
    return step;
  } catch (error) {
    const known = told(error);
    if (!known.pending) visit.pending = undefined;
    throw known;
  }
}
