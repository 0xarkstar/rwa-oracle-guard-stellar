import type { GuardState } from "./live";
import events from "./chain-events.json";

type At = { tx: string; ledger: number; ts: number };
// Contract events the run records do not carry, decoded from testnet RPC while it still kept them.
// A `set_sep` is the call of the reporter agent that wrote this price to the market feed.
// They leave RPC about a week after their ledger, so the page cannot read them itself.
export type ChainEvent = At & (
  | { contract: "guard"; event: "state_changed"; state: GuardState; reasons: string[]; roundTs: number }
  | { contract: "sdexFeed"; event: "set_sep"; price: string }
  | { contract: "predictionMarket"; event: "bet"; market: string; side: string; amount: string }
  | { contract: "predictionMarket"; event: "settled"; market: string; side: string; price: string }
  | { contract: "predictionMarket"; event: "deferred"; market: string; reason: string; reasons?: string[] }
);
export const chainEvents = events as ChainEvent[];
