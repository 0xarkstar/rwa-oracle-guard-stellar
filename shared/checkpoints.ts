// Each value the guard accepts gets a numbered checkpoint, unless one of the same second exists, and is compared
// with the one a day back, found by binary search (contracts/guard/src/observations.rs). So an attack on the
// desk's value needs other numbers than its simulation when other attacks come before its inclusion.
// Both npm packages use their own SDK installation, so the caller passes its xdr.
type Key = { toXdr(format: "base64"): string };
type Footprint<K> = { getReadOnly(): K[]; getReadWrite(): K[]; setFootprint(readOnly: K[], readWrite: K[]): unknown };
type Part = { type: string; sym?: unknown; u64?: unknown };

const slots = 86_402n; // WINDOW + 2 in the guard.
const ahead = 4;

export function allowNextCheckpoints<K extends Key>(data: Footprint<K>, xdr: {
  LedgerKey: { fromXdr(value: string, format: "base64"): NoInfer<K> }; ScVal: { scvU64(value: bigint): unknown };
}) {
  const id = (key: K) => key.toXdr("base64");
  const next = (key: K) => [key, ...!parts(key, "Checkpoint") ? [] : Array.from({ length: ahead }, (_, i) => {
    const copy = xdr.LedgerKey.fromXdr(id(key), "base64");
    const number = parts(copy, "Checkpoint")!;
    number[2] = xdr.ScVal.scvU64((BigInt(String(number[2].u64)) + BigInt(i) + 1n) % slots) as Part;
    return copy;
  })];
  const [read, written] = [data.getReadOnly(), data.getReadWrite()];
  if (!written.some(key => parts(key, "Checkpoint"))) return;
  // The simulation only reads the counter if it replaced a checkpoint of the same second.
  const counter = read.filter(key => parts(key, "Count"));
  // The transaction data marks archived entries by their position here, so new keys go to the end.
  const readWrite = new Map([...written, ...counter, ...written.flatMap(next)].map(key => [id(key), key]));
  const readOnly = new Map(read.flatMap(next).map(key => [id(key), key]));
  for (const key of readWrite.keys()) readOnly.delete(key);
  data.setFootprint([...readOnly.values()], [...readWrite.values()]);
}

function parts(key: Key, name: string) {
  const entry = key as { type?: string; contractData?: { key: { type: string; vec?: Part[] | null } } };
  const vec = entry.type === "contractData" ? entry.contractData!.key.vec : undefined;
  if (vec?.length && String(vec[0].sym) === name) return vec;
}
