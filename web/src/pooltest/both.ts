// The tokens of Stellar's main network, by contract address, for which our contract can read a market price and a separate published value today.
// Read and explained in docs/evidence.md, "Tokens with both prices". `note` is a warning for the token.
const converts = (currency: string) => `Not where the guard converts ${currency}: there our rule for a fall must not be used.`;
export const bothPrices = new Map<string, { name: string; note?: string }>([
  ["CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR", { name: "USTRY" }],
  ["CAL6ER2TI6CTRAY6BFXWNWA7WTYXUXTQCHUBCIBU5O6KM3HJFG6Z6VXV", { name: "CETES", note: converts("pesos") }],
  ["CD6M4R2322BYCY2LNWM74PEBQAQ63SA3DUJLI3L4225U4ZVCLMSCBCIS", { name: "TESOURO", note: converts("reais") }],
]);
