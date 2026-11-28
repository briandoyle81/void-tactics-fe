import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { requireAuth } from "@/app/lib/auth";
import { getEconomyConfig } from "@/app/lib/economyConfig";
import { recycleCredit, RecycleConflict } from "@/app/lib/recycleWeb2";

// DELETE /api/ships/[id] — recycle (ship breaker)
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { userId, error } = await requireAuth();
  if (error) return error;

  const { id } = await params;
  const shipId = Number(id);
  if (isNaN(shipId)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  const ship = await prisma.ship.findFirst({ where: { id: shipId, ownerId: userId!, recycled: false } });
  if (!ship) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (ship.inFleet) return NextResponse.json({ error: "Cannot recycle a ship that is in a fleet" }, { status: 409 });
  if (ship.isFree) return NextResponse.json({ error: "Free ships cannot be recycled" }, { status: 403 });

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

  // Ships.shipBreaker: a ship already destroyed in battle pays half.
  const creditEarned = recycleCredit(economy.recycleRewardUtc, ship.destroyed);

  try {
    await prisma.$transaction(async (tx) => {
      // Claim the ship in the same write that recycles it, so a second
      // request for the same ship matches nothing and pays nothing.
      const claimed = await tx.ship.updateMany({
        where: { id: shipId, ownerId: userId!, recycled: false, inFleet: false, isFree: false },
        data: { recycled: true, destroyed: true, destroyedAt: ship.destroyedAt ?? new Date() },
      });
      if (claimed.count !== 1) throw new RecycleConflict();
      if (creditEarned > 0) {
        await tx.user.update({ where: { id: userId! }, data: { creditBalance: { increment: creditEarned } } });
      }
    });
  } catch (e) {
    if (e instanceof RecycleConflict) return NextResponse.json({ error: "Ship is no longer available to recycle" }, { status: 409 });
    throw e;
  }

  return NextResponse.json({ ok: true, creditEarned });
}
