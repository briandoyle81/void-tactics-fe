import { prisma } from "./prisma";
import { AI_USER_ID } from "./aiUser";
import { applyWinEffects, getWinEffectsSettings } from "./winEffectsWeb2";
import { hullAfterRoguelikeWin } from "./roguelikeHeal";
import type { Web2GameDataView } from "../types/web2Game";

// Web2 counterpart to RoguelikeMatch.onGameEnded — called from every path
// that finalizes a Game (score win, flee, timeout), same seam as
// resolveTournamentMatchIfApplicable/resolveCampaignNodeIfApplicable.
//
// On a human win: persists each surviving roster ship's final damage back
// onto RoguelikeRosterShip.hp (stored as damage taken, 0 = undamaged — see
// the field's doc-comment in schema.prisma), applies the heal floors, and
// records the node as defeated (a won node can't be fought again).
//
// Heal floors match the contracts exactly (RoguelikeMatch.onGameEnded and
// HealAboveFloorWinEffect.onWin): each ship is raised to at least
// floor(maxHull * percent / 100) and never lowered; a ship left at 0 hull
// carries forward at 1. The campaign's autoHealPercent always applies, then
// the node's Heal Above Floor win effect (if assigned) raises the floor to
// its own percent. One difference: the contract pins autoHealPercent when
// the node is entered; web2 reads the live campaign value.
//
// Who stays in the roster follows RoguelikeMatch._postWinRoster: a ship
// still on the board (a disabled one included) keeps its final hull; one
// that left it without being destroyed (retreated, or rammed off) rejoins
// from 0 hull, so the floor is all it gets back (HA7-07); a ship destroyed
// in the fight is destroyed for good (applyGameAction marked it) and leaves
// the roster.
//
// On a human loss: ends the run and releases the roster (Ship.inFleet =
// false) — a run does not survive a lost combat node.
export async function resolveRoguelikeRunIfApplicable(
  lobbyId: number,
  winnerId: string,
): Promise<void> {
  const lobby = await prisma.lobby.findUnique({
    where: { id: lobbyId },
    select: { roguelikeRunId: true },
  });
  if (!lobby?.roguelikeRunId) return;

  const run = await prisma.roguelikeRun.findUnique({
    where: { id: lobby.roguelikeRunId },
    include: { campaign: true, roster: true },
  });
  if (!run || run.status !== "ACTIVE") return;

  // Claim this game's result before acting on it: clear activeLobbyId only
  // if it still points at this game. Finishing routes check the game is
  // active and then update it in separate steps, so two requests at once
  // (a double-clicked timeout claim, two tabs) can both get here; only the
  // one that claims it applies the result, so a win can't heal, pay its DEC
  // bonus or mint its reward ship twice.
  const claim = await prisma.roguelikeRun.updateMany({
    where: { id: run.id, status: "ACTIVE", activeLobbyId: lobbyId },
    data: { activeLobbyId: null },
  });
  if (claim.count === 0) return;

  if (winnerId === AI_USER_ID) {
    await prisma.$transaction([
      prisma.roguelikeRun.update({
        where: { id: run.id },
        data: { status: "ENDED", endedAt: new Date() },
      }),
      prisma.ship.updateMany({
        where: { id: { in: run.roster.map((r) => r.shipId) } },
        data: { inFleet: false },
      }),
    ]);
    return;
  }

  const game = await prisma.game.findUnique({ where: { lobbyId }, select: { state: true } });
  const state = game?.state as unknown as Web2GameDataView | undefined;
  const onBoard = new Set([...(state?.creatorActiveShipIds ?? []), ...(state?.joinerActiveShipIds ?? [])]);
  const finalHullByShipId = new Map<number, { hullPoints: number; maxHullPoints: number }>();
  state?.shipIds.forEach((shipId, i) => {
    const attrs = state.shipAttributes[i];
    if (!attrs) return;
    // Left the board without being destroyed: rejoins from 0 hull.
    finalHullByShipId.set(shipId, onBoard.has(shipId) ? attrs : { hullPoints: 0, maxHullPoints: attrs.maxHullPoints });
  });
  const destroyedIds = new Set(
    (
      await prisma.ship.findMany({
        where: { id: { in: run.roster.map((r) => r.shipId) }, destroyed: true },
        select: { id: true },
      })
    ).map((s) => s.id),
  );

  const node = await prisma.roguelikeNode.findUnique({
    where: { id: run.currentNodeId },
    select: { winEffects: true },
  });
  const winEffects = node?.winEffects ?? [];
  const healAboveFloorPercent = winEffects.includes("HEAL_ABOVE_FLOOR_WIN_EFFECT")
    ? (await getWinEffectsSettings()).healAboveFloorPercent
    : 0;
  const autoHeal = run.campaign.autoHealPercent;

  await prisma.$transaction([
    ...run.roster.flatMap((entry) => {
      if (destroyedIds.has(entry.shipId)) {
        return [prisma.roguelikeRosterShip.delete({ where: { id: entry.id } })];
      }
      const finalHull = finalHullByShipId.get(entry.shipId);
      // No final attributes for this ship: keep its stored damage untouched.
      if (!finalHull) return [];
      const hull = hullAfterRoguelikeWin({
        hullPoints: finalHull.hullPoints,
        maxHullPoints: finalHull.maxHullPoints,
        autoHealPercent: autoHeal,
        healAboveFloorPercent,
      });
      return [
        prisma.roguelikeRosterShip.update({
          where: { id: entry.id },
          data: { hp: finalHull.maxHullPoints - hull },
        }),
      ];
    }),
    prisma.roguelikeNodeDefeat.upsert({
      where: { runId_nodeId: { runId: run.id, nodeId: run.currentNodeId } },
      update: {},
      create: { runId: run.id, nodeId: run.currentNodeId },
    }),
  ]);

  // Heal Above Floor was applied above; applyWinEffects handles the rest.
  await applyWinEffects(winEffects, winnerId, { nodeId: run.currentNodeId, lobbyId });
}
