// Both npm packages use their own SDK installation.
type SimulationData = {
  build(): {
    resources: { instructions: number; diskReadBytes: number; writeBytes: number };
    resourceFee: bigint;
  };
  setResources(instructions: number, diskReadBytes: number, writeBytes: number): void;
  setResourceFee(fee: bigint): void;
};

// The fee of a transaction is an unsigned 32-bit number of stroops. This leaves 0.1 XLM for inclusion.
const maxResourceFee = 2n ** 32n - 1n - 1_000_000n;

export function padResources(data: SimulationData, retry: boolean) {
  const { resources: { instructions, diskReadBytes, writeBytes }, resourceFee } = data.build();
  const percent = retry ? 150 : 120;
  // Testnet per-transaction ceilings from ContractComputeV0 and ContractLedgerCostV0.
  const pad = (n: number, max: number) => Math.min(max, Math.ceil(n * percent / 100));
  data.setResources(pad(instructions, 400_000_000), pad(diskReadBytes, 200_000), pad(writeBytes, 132_096));
  // A new history round cost 873,936 stroops in rent even though a same-bucket
  // replacement simulated at just 21,479 stroops in total resource fees.
  const rent = writeBytes ? 1_000_000n : 0n;
  const padded = ((resourceFee + rent) * BigInt(percent) + 99n) / 100n;
  data.setResourceFee(resourceFee < maxResourceFee && padded > maxResourceFee ? maxResourceFee : padded);
}

export const resourceLimit = "invokeHostFunctionResourceLimitExceeded";
