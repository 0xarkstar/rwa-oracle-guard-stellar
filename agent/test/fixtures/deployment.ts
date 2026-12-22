// Invented IDs. These tests also run while a reader's own deployment file is in place.
const token = { issuer: "issuer", sacId: "sac" };
export const deploymentFile = {
  networkPassphrase: "Test SDF Network ; September 2015", rpcUrl: "https://rpc.invalid", horizonUrl: "https://horizon.invalid",
  contracts: { guard: "guard", challenge: "challenge", predictionMarket: "market", sdexFeed: "feed1", secondaryFeed: "feed2" },
  markets: { guard: "1", naive: "2" }, assets: { tUSTRY: token, tUSDC: token },
  etherfuseSandbox: { assets: { CETES: { sacId: "cetes" } } },
};
