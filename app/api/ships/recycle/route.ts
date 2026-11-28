import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { requireAuth } from "@/app/lib/auth";
import { getEconomyConfig } from "@/app/lib/economyConfig";
import { recycleCredit, RecycleConflict } from "@/app/lib/recycleWeb2";

// POST /api/ships/recycle
// Body: { shipIds: number[] }
export async function POST(req: NextRequest) {
  const { userId, error } = await requireAuth();
  if (error) return error;

  const { shipIds } = await req.json() as { shipIds: number[] };
  if (!shipIds || shipIds.length === 0) {
    return NextResponse.json({ error: "No ship IDs provided" }, { status: 400 });
  }

  // Fetch ships to validate ownership and free status
  const ships = await prisma.ship.findMany({
    where: { id: { in: shipIds }, ownerId: userId!, inFleet: false, recycled: false },
    select: { id: true, isFree: true, destroyed: true, destroyedAt: true },
  });

  const freeShipIds = ships.filter((s) => s.isFree).map((s) => s.id);
  if (freeShipIds.length > 0) {
    return NextResponse.json(
      { error: "Free ships cannot be recycled", freeShipIds },
      { status: 403 },
    );
  }

  const validIds = ships.map((s) => s.id);
  if (validIds.length === 0) {
    return NextResponse.json({ error: "No eligible ships found" }, { status: 404 });
  }

  const [economy, user] = await Promise.all([
    getEconomyConfig(),
    prisma.user.findUnique({ where: { id: userId! }, select: { purchasedShipCount: true } }),
  ]);

  const purchasedShipCount = user?.purchasedShipCount ?? 0;
  if (purchasedShipCount < economy.purchaseThresholdForRewards) {
    return NextResponse.json(
      { error: `Unlocks after ${economy.purchaseThresholdForRewards} ship purchases (${purchasedShipCount}/${economy.purchaseThresholdForRewards})` },
      { status: 403 },
    );
  }

  // Ships.shipBreaker: full reward, or half for a ship destroyed in battle.
  const creditEarned = ships.reduce((sum, s) => sum + recycleCredit(economy.recycleRewardUtc, s.destroyed), 0);
  const now = new Date();

  try {
    await prisma.$transaction(async (tx) => {
      // Recycled ships are flagged, not deleted (past runs and games still
      // reference them). Each one is claimed by its own conditional write,
      // so a concurrent recycle of the same ship makes this whole batch
      // fail rather than pay twice.
      for (const s of ships) {
        const claimed = await tx.ship.updateMany({
          where: { id: s.id, ownerId: userId!, recycled: false, inFleet: false, isFree: false },
          data: { recycled: true, destroyed: true, destroyedAt: s.destroyedAt ?? now },
        });
        if (claimed.count !== 1) throw new RecycleConflict();
      }
      if (creditEarned > 0) {
        await tx.user.update({ where: { id: userId! }, data: { creditBalance: { increment: creditEarned } } });
      }
    });
  } catch (e) {
    if (e instanceof RecycleConflict) {
      return NextResponse.json({ error: "One or more ships are no longer available to recycle" }, { status: 409 });
    }
    throw e;
  }

  return NextResponse.json({ recycled: validIds.length, creditEarned });
}
