// Recycling (Ships.shipBreaker onchain): the full recycle reward for a
// working ship, half (rounded down, `recycleReward >> 1`) for one already
// destroyed in battle.
export function recycleCredit(recycleReward: number, destroyed: boolean): number {
  return destroyed ? Math.floor(recycleReward / 2) : recycleReward;
}

/** The ship was recycled, put in a fleet or changed hands between the check and the write. */
export class RecycleConflict extends Error {}
