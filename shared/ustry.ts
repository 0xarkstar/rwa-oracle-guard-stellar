// Where USTRY is priced on Stellar mainnet. Both npm packages read these with their own SDK installation.
export const mainnetRpcUrls = ["https://mainnet.sorobanrpc.com", "https://rpc.lightsail.network"];
export const ustry = "CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR";

export type SourceKey = "market" | "redStone" | "publishedValue";
export type Source = {
  name: string; contract: string;
  // The Reflector DEX contract quotes in the USDC token, the other two in US dollars.
  quote: "USDC" | "USD";
  // Older than this counts as stale.
  maxAgeSecs: number;
  about: string;
};
export const sources: Record<SourceKey, Source> = {
  market: {
    name: "Reflector DEX", contract: "CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M",
    quote: "USDC", maxAgeSecs: 3600,
    about: "A market price, updated every 5 minutes. In December 2026 it follows the USTRY/USDC pool of Aquarius.",
  },
  redStone: {
    name: "RedStone", contract: "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF",
    quote: "USD", maxAgeSecs: 86_400,
    about: "RedStone's USTRY feed. The contract states a resolution of 12 hours. We found no description of its method.",
  },
  // Its admin account signs the price updates and is also the admin of the Blend pool named "Etherfuse".
  // Etherfuse's stellar.toml lists neither the account nor the contract, so the operator is not proven.
  publishedValue: {
    name: "Published value", contract: "CBWUSO5XZICR4FPKAQ4YDIYNZ2T26QMKUHWOSMPMWTXHFP3SJTAXGNCK",
    quote: "USD", maxAgeSecs: 3600,
    about: "The value that the Blend pool named Etherfuse reads for USTRY. The pool's admin account also publishes this value. " +
      "The stellar.toml of the issuer, Etherfuse, lists neither that account nor this contract.",
  },
};

// price has 14 decimals, timestamp is the source's own, in Unix seconds.
export type Reading = { price: bigint; timestamp: bigint };
// Simulates one contract call, with USTRY as its argument or without any.
export type Call = (contract: string, method: string, asset?: string) => Promise<unknown>;

// The contract answered, but it holds no price now.
export class NoPrice extends Error {}

export async function readSource({ contract }: Source, call: Call): Promise<Reading> {
  const [last, decimals] = await Promise.all([call(contract, "lastprice", ustry), call(contract, "decimals")]);
  const { price, timestamp } = (last ?? {}) as Partial<Reading>;
  if (typeof price !== "bigint" || typeof timestamp !== "bigint") throw new NoPrice("The contract returned no price");
  if (typeof decimals !== "number") throw new Error("The contract returned no decimals");
  return { timestamp, price: decimals > 14 ? price / 10n ** BigInt(decimals - 14) : price * 10n ** BigInt(14 - decimals) };
}

export function problem({ maxAgeSecs }: Source, { price, timestamp }: Reading, now: bigint) {
  if (price <= 0n) return "not_positive";
  if (timestamp > now) return "future";
  if (now - timestamp > BigInt(maxAgeSecs)) return "stale";
}

// The newest reading that is a price and is not stamped after `now`. An old one counts, because nothing newer may exist.
export function newest(source: Source, readings: Reading[], now: bigint): Reading | undefined {
  return readings.filter(reading => [undefined, "stale"].includes(problem(source, reading, now)))
    .reduce<Reading | undefined>((best, reading) => best && best.timestamp >= reading.timestamp ? best : reading, undefined);
}
