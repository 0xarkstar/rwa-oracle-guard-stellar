import deployment from "../../../deployments/testnet.json";

export type Asset = ["Stellar" | "Other", string];

export { deployment };

// The desk's own file. It is missing until the desk is deployed.
export const deskRecords: object[] = Object.values(import.meta.glob<object>("../../../deployments/desk-testnet.json", { eager: true, import: "default" }));

// The guard stores asset IDs only; the codes come from the deployment file.
export const assets: { code: string; asset: Asset }[] = [
  { code: "tUSTRY", asset: ["Stellar", deployment.assets.tUSTRY.sacId] },
  { code: "CETES", asset: ["Stellar", deployment.etherfuseSandbox.assets.CETES.sacId] },
  { code: "XLM", asset: ["Other", "XLM"] },
];

export function assetCode(id: string) {
  return assets.find(({ asset }) => asset[1] === id)?.code ?? id;
}
