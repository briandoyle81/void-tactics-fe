-- Ships destroyed in battle are destroyed for good, as onchain
-- (Ships.timestampDestroyed): `destroyed` now means only that, and a
-- recycled ship (burned onchain) gets its own flag (2026-11-28). No ship
-- had `destroyed` set when this was written, so nothing needs backfilling.
ALTER TABLE "Ship" ADD COLUMN "recycled" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "Ship_ownerId_recycled_idx" ON "Ship"("ownerId", "recycled");
