import { prisma } from "./prisma";
import { AI_USER_ID } from "./aiUser";
import { getMapTiles } from "./getMapTiles";
import { buildMapGridsFromContractMap } from "../utils/mapGridUtils";
import { applyGameAction, forceEndGameWeb2, GameActionError, GameActionInput } from "./gameEngineWeb2";
import { decideAIMove, pickNextAIShip } from "./aiBehaviorWeb2";
import { ActionType, Archetype, ScoringPosition } from "../types/types";
import { unclaimedScoringPositions } from "../utils/claimedScoringTiles";
import type { Web2GameDataView } from "../types/web2Game";
import { GamePhase } from "../generated/prisma";

export class AiTurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface AiTurnResult {
  state: Web2GameDataView;
  shipId: number;
  actionType: ActionType;
  targetShipId: number;
}

/**
 * Takes one AI ship's turn — the web2 counterpart to
 * SinglePlayerMatch.takeAITurn. Moves exactly one AI ship per call; the
 * client re-calls this while it's still the AI's turn (see
 * useAITurnLoopWeb2.ts), mirroring the onchain one-call-per-ship pattern.
 */
export async function takeAiTurn(gameId: number): Promise<AiTurnResult> {
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { lobby: true } });
  if (!game) throw new AiTurnError(404, "Game not found");
  if (game.phase !== GamePhase.ACTIVE) throw new AiTurnError(409, "Game not active");

  const state = game.state as unknown as Web2GameDataView;
  if (state.turnState.currentTurn !== AI_USER_ID) {
    throw new AiTurnError(409, "Not the AI's turn");
  }

  // SinglePlayerMatch._takeOneAITurn: with no live ship left (every one
  // disabled), the AI has no move to make and surrenders.
  const attrsById = new Map(state.shipIds.map((id, i) => [id, state.shipAttributes[i]]));
  if (!state.joinerActiveShipIds.some((id) => (attrsById.get(id)?.hullPoints ?? 0) > 0)) {
    try {
      const finalState = await forceEndGameWeb2(gameId, state.metadata.creator);
      return { state: finalState, shipId: 0, actionType: ActionType.Pass, targetShipId: 0 };
    } catch (err) {
      if (err instanceof GameActionError) throw new AiTurnError(err.status, err.message);
      throw err;
    }
  }

  // AIBehavior.turnState: which unmoved live ship goes next (Supports last).
  const fleetShips = await prisma.aIFleetShip.findMany({
    where: { shipId: { in: state.joinerActiveShipIds } },
    select: { shipId: true, archetype: true },
  });
  const archetypeById = new Map(fleetShips.map((f) => [f.shipId, f.archetype as Archetype]));
  const shipId = pickNextAIShip(state, (id) => archetypeById.get(id) === Archetype.Support);
  if (shipId === null) {
    throw new AiTurnError(409, "No unmoved AI ship — turn should have already passed");
  }
  const archetype: Archetype = archetypeById.get(shipId) ?? Archetype.Grunt;

  const dbShip = await prisma.ship.findUnique({ where: { id: shipId }, select: { equipment: true, traits: true } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const shipVariant = (dbShip?.traits as any)?.variant ?? 1;
  const equipment = dbShip?.equipment as { mainWeapon?: number; special?: number } | null;

  const mapId = state.mapId || game.lobby.mapId || 0;
  const mapData = mapId ? await getMapTiles(mapId) : null;
  // Less the one-time tiles this game has already paid out: nothing left to take there.
  const scoringPositions = unclaimedScoringPositions(
    mapData ? (mapData.scoringTiles as unknown as ScoringPosition[]) : [],
    state.claimedScoringTiles,
  );
  const { blockedGrid, impassableGrid } = buildMapGridsFromContractMap(
    mapData ? (mapData.blockedTiles as unknown as Array<{ row: number; col: number }>) : [],
    scoringPositions,
    state.gridDimensions.gridWidth,
    state.gridDimensions.gridHeight,
    mapData ? (mapData.impassableTiles as unknown as Array<{ row: number; col: number }>) : [],
  );

  const decision = decideAIMove({
    g: state,
    blockedGrid,
    impassableGrid,
    scoringPositions,
    shipId,
    archetype,
    isCreatorSide: false, // AI is always the joiner (see aiFleetWeb2.ts / vs-ai lobby creation)
    variant: shipVariant,
    mainWeapon: equipment?.mainWeapon ?? 0,
    special: equipment?.special ?? 0,
  });

  const shipPos = state.shipPositions.find((p) => p.shipId === shipId);
  const fallbackInput: GameActionInput = {
    shipId,
    row: shipPos?.position.row ?? 0,
    col: shipPos?.position.col ?? 0,
    actionType: ActionType.Pass,
    targetShipId: 0,
  };

  const input: GameActionInput = decision
    ? {
        shipId: decision.shipId,
        row: decision.row,
        col: decision.col,
        actionType: decision.actionType,
        targetShipId: decision.targetShipId,
        specialType: decision.specialType,
      }
    : fallbackInput;

  try {
    const newState = await applyGameAction(gameId, AI_USER_ID, input);
    return { state: newState, shipId, actionType: input.actionType, targetShipId: input.targetShipId };
  } catch (err) {
    // Defense in depth, mirrors SinglePlayerMatch._takeShipTurn's try/catch:
    // an illegal decision degrades to "this ship Passes," not a hard failure.
    if (err instanceof GameActionError) {
      const newState = await applyGameAction(gameId, AI_USER_ID, fallbackInput);
      return { state: newState, shipId, actionType: ActionType.Pass, targetShipId: 0 };
    }
    throw err;
  }
}
