import { prisma } from "./prisma";
import { getEconomyConfig } from "./economyConfig";
import { getMapTiles } from "./getMapTiles";
import { buildMapGridsFromContractMap } from "../utils/mapGridUtils";
import { hasLineOfSight, buildEnemyOccupiedGrid } from "../utils/gameGridRanges";
import { computeMovementRange } from "../utils/gameGridRangesWeb2";
import { ActionType, Attributes, ScoringPosition } from "../types/types";
import { unclaimedScoringPositions } from "../utils/claimedScoringTiles";
import type { Web2GameDataView, Web2LastMove } from "../types/web2Game";
import { WEB2_TIE_SENTINEL } from "../types/web2Game";
import { GamePhase } from "../generated/prisma";
import {
  getSpecialConfigWeb2,
  isAoeSpecialWeb2,
  isActivatableSpecialWeb2,
} from "../utils/specialConfigWeb2";
import { getFactionAbilityConfigWeb2 } from "../utils/factionAbilityConfigWeb2";
import { resolveTournamentMatchIfApplicable } from "./resolveTournamentMatchIfApplicable";
import { resolveCampaignNodeIfApplicable } from "./resolveCampaignNodeIfApplicable";
import { resolveRoguelikeRunIfApplicable } from "./resolveRoguelikeRunIfApplicable";
import { getWinEffectsSettings } from "./winEffectsWeb2";
import { AI_USER_ID } from "../config/aiUser";
import { recordGameResult } from "./playerStatsWeb2";

// Server-side turn-processing engine. The rules are the contracts' (Game.sol,
// SpecialEffectsLib.sol and the effect resolvers): web3 is the source of
// truth, and the 2026-11-28 parity audit (Steam Conversion TDD, section 3)
// lists where this used to differ. resolveGameAction below applies one
// validated move to a game state with no I/O, following Game.moveShip step
// by step; applyGameAction does auth-free loading, validation and
// persistence around it, and the kill credit and rewards that
// ShipsRouter.setTimestampDestroyed pays onchain.

export class GameActionError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface GameActionInput {
  shipId: number;
  row: number;
  col: number;
  actionType: number;
  targetShipId: number;
  specialType?: number;
}

// ---------------------------------------------------------------------------
// Rules (pure)
// ---------------------------------------------------------------------------

/** What one move did, beyond the new state. */
export interface ActionResolution {
  state: Web2GameDataView;
  /** The game ended on this move (Game.metadata.ended). */
  ended: boolean;
  /** The winner's user id, or WEB2_TIE_SENTINEL for a draw; null while the game goes on. */
  winner: string | null;
  /** Ships destroyed (not retreated or rammed off) on this move, in removal order. */
  destroyed: number[];
}

/** One special or faction-ability effect, as an IEffectResolver returns it. */
interface Effect {
  shipId: number;
  hullDelta: number;
  reactorTimerDelta: number;
  /** Where the ship moves afterward, if anywhere (Ram's rammer). */
  relocate?: { row: number; col: number };
  /** 1 = retreat (Ram's victim), 2 = destroy. */
  removalKind?: 1 | 2;
}

interface Resolving {
  st: Web2GameDataView;
  ended: boolean;
  winner: string | null;
  destroyed: number[];
}

function attrsOf(st: Web2GameDataView, shipId: number): Attributes | undefined {
  const i = st.shipIds.indexOf(shipId);
  return i === -1 ? undefined : st.shipAttributes[i];
}

function setAttrs(r: Resolving, shipId: number, patch: Partial<Attributes>) {
  const i = r.st.shipIds.indexOf(shipId);
  if (i === -1) return;
  const shipAttributes = [...r.st.shipAttributes];
  shipAttributes[i] = { ...shipAttributes[i]!, ...patch };
  r.st = { ...r.st, shipAttributes };
}

function isCreatorShip(st: Web2GameDataView, shipId: number): boolean | undefined {
  return st.shipPositions.find((p) => p.shipId === shipId)?.isCreator;
}

/** Game._playerHasActiveShips: a ship of that side on the board with HP > 0 (its live bitmap). */
function hasLiveShip(st: Web2GameDataView, creatorSide: boolean): boolean {
  const ids = creatorSide ? st.creatorActiveShipIds : st.joinerActiveShipIds;
  return ids.some((id) => (attrsOf(st, id)?.hullPoints ?? 0) > 0);
}

/** Game._removeShipFromPlayerActiveShips: swap the last id into its place, then pop. */
function swapPop(list: number[], id: number): number[] {
  const i = list.indexOf(id);
  if (i === -1) return list;
  const out = [...list];
  const last = out.pop()!;
  if (i < out.length) out[i] = last;
  return out;
}

function endGame(r: Resolving, winner: string) {
  if (r.ended) return;
  r.ended = true;
  r.winner = winner;
}

/** Game._endGameByScore: higher score wins; a tie is a draw. */
function endGameByScore(r: Resolving) {
  const { creatorScore, joinerScore, metadata } = r.st;
  if (creatorScore === joinerScore) endGame(r, WEB2_TIE_SENTINEL);
  else endGame(r, creatorScore > joinerScore ? metadata.creator : metadata.joiner);
}

/**
 * Game._checkGameEndCondition, run only when a ship leaves the board: a
 * side with no live ship loses, and if neither has one it goes to score.
 * A side down to disabled (0 HP) ships plays on until the next removal.
 */
function checkGameEnd(r: Resolving) {
  if (r.ended) return;
  const creatorLive = hasLiveShip(r.st, true);
  const joinerLive = hasLiveShip(r.st, false);
  if (!creatorLive && !joinerLive) endGameByScore(r);
  else if (!creatorLive) endGame(r, r.st.metadata.joiner);
  else if (!joinerLive) endGame(r, r.st.metadata.creator);
}

/** Game._removeShipFromGame. */
function removeShip(r: Resolving, shipId: number, isRetreat: boolean, checkEnd: boolean) {
  r.st = {
    ...r.st,
    shipPositions: r.st.shipPositions.filter((p) => p.shipId !== shipId),
    creatorActiveShipIds: swapPop(r.st.creatorActiveShipIds, shipId),
    joinerActiveShipIds: swapPop(r.st.joinerActiveShipIds, shipId),
    creatorMovedShipIds: r.st.creatorMovedShipIds.filter((id) => id !== shipId),
    joinerMovedShipIds: r.st.joinerMovedShipIds.filter((id) => id !== shipId),
  };
  if (!isRetreat) r.destroyed.push(shipId);
  if (checkEnd) checkGameEnd(r);
}

function setLastDamager(r: Resolving, shipId: number, damagerId: number) {
  r.st = { ...r.st, lastDamagers: { ...(r.st.lastDamagers ?? {}), [shipId]: damagerId } };
}

/**
 * SpecialEffectsLib._creditDamager: an enemy hit records the acting ship as
 * the one to credit if this ship is destroyed; a ship's own side never takes
 * the credit (friendly Flak or Storm, a rammer ticking itself).
 */
function creditDamager(r: Resolving, shipId: number, actingShipId: number) {
  if (isCreatorShip(r.st, actingShipId) !== isCreatorShip(r.st, shipId)) {
    setLastDamager(r, shipId, actingShipId);
  }
}

/** A gun hit as Game applies it: gunDamage less damageReduction percent, rounded down. No minimum. */
export function gunDamageAfterReduction(gunDamage: number, damageReduction: number): number {
  return gunDamage - Math.floor((gunDamage * damageReduction) / 100);
}

/** Game._performShoot (range, line of sight and side are validated beforehand). */
function performShoot(r: Resolving, shooterId: number, targetId: number) {
  const shooter = attrsOf(r.st, shooterId);
  const target = attrsOf(r.st, targetId);
  if (!shooter || !target) return;
  if (target.hullPoints === 0) {
    const timer = target.reactorCriticalTimer + 1;
    setAttrs(r, targetId, { reactorCriticalTimer: timer });
    if (timer >= 3) removeShip(r, targetId, false, true);
    return;
  }
  const damage = gunDamageAfterReduction(shooter.gunDamage, target.damageReduction);
  if (damage >= target.hullPoints) {
    setAttrs(r, targetId, { hullPoints: 0 });
    setLastDamager(r, targetId, shooterId);
  } else {
    setAttrs(r, targetId, { hullPoints: target.hullPoints - damage });
  }
}

/** SpecialEffectsLib._applyHullDelta. A heal never raises HP past `healCapPercent` of max, or lowers it. */
function applyHullDelta(r: Resolving, shipId: number, delta: number, actingShipId: number, healCapPercent: number) {
  const a = attrsOf(r.st, shipId);
  if (!a) return;
  if (delta < 0) {
    const damage = -delta;
    if (damage >= a.hullPoints) {
      setAttrs(r, shipId, { hullPoints: 0 });
      creditDamager(r, shipId, actingShipId);
    } else {
      setAttrs(r, shipId, { hullPoints: a.hullPoints - damage });
    }
  } else {
    const cap = Math.floor((a.maxHullPoints * healCapPercent) / 100);
    const capped = Math.min(a.hullPoints + delta, cap);
    setAttrs(r, shipId, { hullPoints: Math.max(capped, a.hullPoints) });
  }
}

/**
 * SpecialEffectsLib.resolveAndApply plus Game._dispatchEffects: every
 * effect's hull and reactor change, then the removals (end check deferred
 * to the batch), then relocations, then one end check.
 */
function applyEffects(r: Resolving, actingShipId: number, effects: Effect[], healCapPercent: number) {
  const removals: { shipId: number; kind: 1 | 2 }[] = [];
  const relocations: { shipId: number; row: number; col: number }[] = [];
  for (const e of effects) {
    if (e.removalKind) {
      removals.push({ shipId: e.shipId, kind: e.removalKind });
      continue;
    }
    const a = attrsOf(r.st, e.shipId);
    if (!a) continue;
    if (e.reactorTimerDelta !== 0) {
      creditDamager(r, e.shipId, actingShipId);
      const timer = Math.max(0, a.reactorCriticalTimer + e.reactorTimerDelta);
      if (timer >= 3) {
        removals.push({ shipId: e.shipId, kind: 2 });
        continue;
      }
      setAttrs(r, e.shipId, { reactorCriticalTimer: timer });
    }
    if (e.hullDelta !== 0) applyHullDelta(r, e.shipId, e.hullDelta, actingShipId, healCapPercent);
    if (e.relocate) relocations.push({ shipId: e.shipId, ...e.relocate });
  }
  for (const { shipId, kind } of removals) removeShip(r, shipId, kind === 1, false);
  for (const { shipId, row, col } of relocations) {
    r.st = {
      ...r.st,
      shipPositions: r.st.shipPositions.map((p) => (p.shipId === shipId ? { ...p, position: { row, col } } : p)),
    };
  }
  if (removals.length > 0) checkGameEnd(r);
}

/** On-board ships within `range` of a tile, in Game.getAllShipPositions order (creator side first). */
function shipsWithin(st: Web2GameDataView, row: number, col: number, range: number): number[] {
  const at = new Map(st.shipPositions.map((p) => [p.shipId, p.position]));
  return [...st.creatorActiveShipIds, ...st.joinerActiveShipIds].filter((id) => {
    const p = at.get(id);
    return !!p && Math.abs(p.row - row) + Math.abs(p.col - col) <= range;
  });
}

/** The effects a special resolver returns (EMP, Repair Drones, Flak, Electric Storm, Drone Swarm). */
function specialEffects(
  st: Web2GameDataView,
  variant: number,
  specialType: number,
  shipId: number,
  row: number,
  col: number,
  targetShipId: number,
): Effect[] {
  const config = getSpecialConfigWeb2(variant, specialType);
  if (!config) return [];
  const reduced = (id: number) => {
    const dr = attrsOf(st, id)?.damageReduction ?? 0;
    return config.strength - Math.floor((config.strength * dr) / 100);
  };
  if (variant !== 2 && specialType === 1) {
    return [{ shipId: targetShipId, hullDelta: 0, reactorTimerDelta: config.strength }]; // EMP
  }
  if (variant !== 2 && specialType === 2) {
    return [{ shipId: targetShipId, hullDelta: config.strength, reactorTimerDelta: 0 }]; // Repair Drones
  }
  if (variant !== 2 && specialType === 3) {
    // Flak Array: every other ship in range, either side.
    return shipsWithin(st, row, col, config.range)
      .filter((id) => id !== shipId)
      .map((id) => ({ shipId: id, hullDelta: -reduced(id), reactorTimerDelta: 0 }));
  }
  if (variant === 2 && specialType === 1) {
    // Electric Storm: every ship in range, the caster included.
    return shipsWithin(st, row, col, config.range).map((id) => ({
      shipId: id,
      hullDelta: 0,
      reactorTimerDelta: Math.min(config.strength, 127),
    }));
  }
  if (variant === 2 && specialType === 2) {
    return [{ shipId: targetShipId, hullDelta: -reduced(targetShipId), reactorTimerDelta: 0 }]; // Drone Swarm
  }
  return [];
}

/** The effects of the ship's innate faction ability: RamResolver (variant 1) or RepairResolver (variant 2). */
function factionAbilityEffects(st: Web2GameDataView, variant: number, shipId: number, targetShipId: number): Effect[] {
  if (variant === 2) {
    const { strength } = getFactionAbilityConfigWeb2(2);
    return [{ shipId: targetShipId, hullDelta: strength ?? 0, reactorTimerDelta: 0 }];
  }
  const target = st.shipPositions.find((p) => p.shipId === targetShipId)?.position;
  return [
    { shipId: targetShipId, hullDelta: 0, reactorTimerDelta: 0, removalKind: 1 },
    { shipId, hullDelta: 0, reactorTimerDelta: 1, relocate: target ? { ...target } : undefined },
  ];
}

function shipHp(st: Web2GameDataView, shipId: number): number {
  return attrsOf(st, shipId)?.hullPoints ?? 0;
}

/** Game._checkRoundComplete: every ship on the board has moved or is disabled. */
function roundComplete(st: Web2GameDataView): boolean {
  const done = (ids: number[], moved: number[]) => ids.every((id) => shipHp(st, id) === 0 || moved.includes(id));
  return done(st.creatorActiveShipIds, st.creatorMovedShipIds) && done(st.joinerActiveShipIds, st.joinerMovedShipIds);
}

function hasUnmovedLiveShip(st: Web2GameDataView, creatorSide: boolean): boolean {
  const ids = creatorSide ? st.creatorActiveShipIds : st.joinerActiveShipIds;
  const moved = creatorSide ? st.creatorMovedShipIds : st.joinerMovedShipIds;
  return ids.some((id) => shipHp(st, id) > 0 && !moved.includes(id));
}

/**
 * Game._switchTurnIfOtherPlayerHasShips: the turn passes if the other side
 * has an unmoved live ship, or the side that just moved has no live ship.
 */
function switchTurn(r: Resolving) {
  const { creator, joiner } = r.st.metadata;
  const creatorMoved = r.st.turnState.currentTurn === creator;
  const otherHasUnmoved = hasUnmovedLiveShip(r.st, !creatorMoved);
  const moverHasLive = hasLiveShip(r.st, creatorMoved);
  if (otherHasUnmoved || !moverHasLive) {
    r.st = { ...r.st, turnState: { ...r.st.turnState, currentTurn: creatorMoved ? joiner : creator } };
  }
}

/**
 * Game._handleEndOfRound: score the tiles live ships hold (a score past
 * maxScore ends the game by score, before anything else), start the next
 * round, then tick every disabled ship's reactor (one reaching 3 is
 * destroyed, and the first removal that empties a side ends the game).
 */
function handleEndOfRound(r: Resolving, scoringTiles: ScoringPosition[], now: number) {
  let creatorRoundPoints = 0;
  let joinerRoundPoints = 0;
  const claimed = [...(r.st.claimedScoringTiles ?? [])];
  for (const tile of scoringTiles) {
    if (tile.points <= 0) continue;
    const pos = r.st.shipPositions.find(
      (p) => p.position.row === tile.row && p.position.col === tile.col && (p.status ?? 0) === 0,
    );
    if (!pos || shipHp(r.st, pos.shipId) <= 0) continue;
    if (r.st.creatorActiveShipIds.includes(pos.shipId)) creatorRoundPoints += tile.points;
    else if (r.st.joinerActiveShipIds.includes(pos.shipId)) joinerRoundPoints += tile.points;
    else continue;
    if (tile.onlyOnce) claimed.push({ row: tile.row, col: tile.col });
  }
  if (claimed.length > (r.st.claimedScoringTiles?.length ?? 0)) {
    r.st = { ...r.st, claimedScoringTiles: claimed };
  }
  if (creatorRoundPoints > 0 || joinerRoundPoints > 0) {
    r.st = {
      ...r.st,
      creatorScore: r.st.creatorScore + creatorRoundPoints,
      joinerScore: r.st.joinerScore + joinerRoundPoints,
    };
    if (r.st.creatorScore >= r.st.maxScore || r.st.joinerScore >= r.st.maxScore) {
      endGameByScore(r);
      return;
    }
  }

  r.st = {
    ...r.st,
    creatorMovedShipIds: [],
    joinerMovedShipIds: [],
    turnState: { ...r.st.turnState, currentRound: r.st.turnState.currentRound + 1 },
  };

  // Game._incrementReactorCriticalTimerForZeroHPShips. Onchain the order is
  // the zero-HP set's; here it's the active lists'. Live ships are what end
  // a game, and a tick removes none, so the order only matters for which
  // other wrecks are also destroyed when the first removal ends the game.
  for (const id of [...r.st.creatorActiveShipIds, ...r.st.joinerActiveShipIds]) {
    const a = attrsOf(r.st, id);
    if (!a || a.hullPoints !== 0) continue;
    const timer = a.reactorCriticalTimer + 1;
    setAttrs(r, id, { reactorCriticalTimer: timer });
    if (timer >= 3) {
      removeShip(r, id, false, true);
      if (r.ended) return;
    }
  }

  // Alternate who goes first each round.
  const nextCreatorGoesFirst = !r.st.metadata.creatorGoesFirst;
  r.st = {
    ...r.st,
    metadata: { ...r.st.metadata, creatorGoesFirst: nextCreatorGoesFirst },
    turnState: {
      ...r.st.turnState,
      currentTurn: nextCreatorGoesFirst ? r.st.metadata.creator : r.st.metadata.joiner,
      turnStartTime: now,
    },
  };
}

export interface ResolveActionParams {
  /** The acting ship's faction (traits.variant): a special's slot means a different ability per faction. */
  variant: number;
  /** Heal cap for this game: Game.healCapPercentAtStart. */
  healCapPercent: number;
  /** This game's unclaimed scoring tiles, in map order. */
  scoringTiles: ScoringPosition[];
  now: number;
}

/**
 * Game.moveShip for an already-validated move by the player whose turn it
 * is: move, act, then end the round or pass the turn. No I/O.
 */
export function resolveGameAction(
  state: Web2GameDataView,
  input: GameActionInput,
  params: ResolveActionParams,
): ActionResolution {
  const { shipId, row, col, actionType, targetShipId } = input;
  const specialType = input.specialType ?? 0;
  const { variant, healCapPercent, scoringTiles, now } = params;
  const r: Resolving = { st: state, ended: false, winner: null, destroyed: [] };
  const isCreator = state.metadata.creator === state.turnState.currentTurn;
  const shipPos = state.shipPositions.find((p) => p.shipId === shipId)!;
  const oldRow = shipPos.position.row;
  const oldCol = shipPos.position.col;

  if (actionType !== ActionType.Retreat) {
    r.st = {
      ...r.st,
      shipPositions: r.st.shipPositions.map((p) => (p.shipId === shipId ? { ...p, position: { row, col } } : p)),
    };
    const movedKey = isCreator ? "creatorMovedShipIds" : "joinerMovedShipIds";
    if (!r.st[movedKey].includes(shipId)) r.st = { ...r.st, [movedKey]: [...r.st[movedKey], shipId] };
  }

  switch (actionType) {
    case ActionType.Pass:
    case ActionType.ClaimPoints:
      break;
    case ActionType.Shoot:
      performShoot(r, shipId, targetShipId);
      break;
    case ActionType.Retreat:
      removeShip(r, shipId, true, true);
      break;
    case ActionType.Special:
      applyEffects(r, shipId, specialEffects(r.st, variant, specialType, shipId, row, col, targetShipId), healCapPercent);
      break;
    case ActionType.FactionAbility:
      applyEffects(r, shipId, factionAbilityEffects(r.st, variant, shipId, targetShipId), healCapPercent);
      break;
    default:
      throw new GameActionError(400, "Unknown action type");
  }

  // A move that ended the game skips the round handling (HA6-02).
  if (!r.ended) {
    if (roundComplete(r.st)) handleEndOfRound(r, scoringTiles, now);
    else switchTurn(r);
  }

  const lastMove: Web2LastMove = {
    shipId,
    oldRow,
    oldCol,
    newRow: actionType === ActionType.Retreat ? -1 : row,
    newCol: actionType === ActionType.Retreat ? -1 : col,
    actionType: actionType === ActionType.ClaimPoints ? ActionType.Pass : actionType,
    targetShipId: targetShipId ?? 0,
    timestamp: now,
  };
  r.st = {
    ...r.st,
    lastMove,
    turnState: { ...r.st.turnState, turnStartTime: now },
    ...(r.ended ? { metadata: { ...r.st.metadata, winner: r.winner! } } : {}),
  };
  return { state: r.st, ended: r.ended, winner: r.winner, destroyed: r.destroyed };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Reject a move destination that isn't actually reachable, a shot at an
 * ally or out of weapon range or line of sight, a faction ability on the
 * wrong side or out of range, a single-target special out of its range,
 * and any attempt to activate a passive-only special (variant 2's
 * Additional Thruster: no resolver onchain either). Uses the same
 * `gameGridRangesWeb2.ts`/`hasLineOfSight` module the client uses for range
 * highlighting, and the same `specialConfigWeb2.ts` range table.
 *
 * `variant` is the ACTING ship's own traits.variant: a special's slot
 * number is per-faction, so which ability (and which range) applies
 * depends on it.
 */
function validateDestinationAndTarget(params: {
  state: Web2GameDataView;
  shipId: number;
  row: number;
  col: number;
  actionType: number;
  targetShipId: number;
  specialType: number;
  variant: number;
  blockedGrid: boolean[][];
  /** Movement-blocking terrain, independent of blockedGrid's LOS-only blocking. */
  impassableGrid?: boolean[][];
}) {
  const { state, shipId, row, col, actionType, targetShipId, specialType, variant, blockedGrid, impassableGrid } = params;

  if (actionType === ActionType.Retreat) return; // no destination to validate

  const shipPos = state.shipPositions.find((p) => p.shipId === shipId);
  if (!shipPos) throw new GameActionError(400, "Ship position not found");
  const { row: curRow, col: curCol } = shipPos.position;
  const attrsByShip = new Map(state.shipIds.map((id, i) => [id, state.shipAttributes[i]]));
  const enemyOccupiedGrid = buildEnemyOccupiedGrid(
    state.gridDimensions.gridWidth,
    state.gridDimensions.gridHeight,
    state.shipPositions.filter((p) => (p.status ?? 0) === 0),
    shipId,
    shipPos.isCreator,
    (id) => (attrsByShip.get(Number(id))?.hullPoints ?? 1) === 0,
  );

  const isStayingPut = row === curRow && col === curCol;
  if (!isStayingPut) {
    const shipMap = new Map<number, true>(state.shipIds.map((id) => [id, true]));
    const reachable = computeMovementRange({
      gridWidth: state.gridDimensions.gridWidth,
      gridHeight: state.gridDimensions.gridHeight,
      selectedShipId: shipId,
      hasShips: true,
      shipMap,
      getShipAttributes: (id) => attrsByShip.get(id) ?? null,
      shipPositions: state.shipPositions,
      previewPosition: null,
      canEnterOccupiedCell: () => false,
      impassableGrid,
    });
    if (!reachable.some((p) => p.row === row && p.col === col)) {
      throw new GameActionError(400, "Destination out of movement range or path is blocked");
    }
  }

  if (actionType === ActionType.Shoot) {
    const targetPos = state.shipPositions.find((p) => p.shipId === targetShipId);
    const shooterAttrs = attrsByShip.get(shipId);
    if (!targetPos || !shooterAttrs) throw new GameActionError(400, "Invalid shot");
    // Game._performShoot: never at a ship of your own side.
    if (targetPos.isCreator === shipPos.isCreator) throw new GameActionError(400, "Can only shoot enemy ships");
    const distance = Math.abs(targetPos.position.row - row) + Math.abs(targetPos.position.col - col);
    const range = shooterAttrs.range || 1;
    if (distance !== 1 && distance > range) {
      throw new GameActionError(400, "Target out of weapon range");
    }
    if (distance > 1 && !hasLineOfSight(row, col, targetPos.position.row, targetPos.position.col, blockedGrid, enemyOccupiedGrid)) {
      throw new GameActionError(400, "No line of sight to target");
    }
  }

  if (actionType === ActionType.FactionAbility) {
    // Every ship's innate ability, Ram (variant 1, evict a downed enemy) or
    // Repair (variant 2, heal a friendly incl. self), always needs a target.
    const targetPos = state.shipPositions.find((p) => p.shipId === targetShipId);
    if (!targetPos) throw new GameActionError(400, "Invalid target");
    const distance = Math.abs(targetPos.position.row - row) + Math.abs(targetPos.position.col - col);
    const { range, isHeal } = getFactionAbilityConfigWeb2(variant);
    if (distance > range) throw new GameActionError(400, "Target out of range");
    const targetIsOwnSide = targetPos.isCreator === shipPos.isCreator;
    if (isHeal) {
      if (!targetIsOwnSide) throw new GameActionError(400, "Can only repair your own ships");
    } else {
      if (targetIsOwnSide) throw new GameActionError(400, "Can only ram enemy ships");
      if (attrsByShip.get(targetShipId)?.hullPoints !== 0) {
        throw new GameActionError(400, "Can only ram disabled ships");
      }
    }
  }

  if (actionType === ActionType.Special) {
    if (!isActivatableSpecialWeb2(variant, specialType)) {
      throw new GameActionError(400, "This special cannot be activated — it's passive-only");
    }
    if (!isAoeSpecialWeb2(variant, specialType)) {
      const targetPos = state.shipPositions.find((p) => p.shipId === targetShipId);
      if (!targetPos) throw new GameActionError(400, "Invalid special target");
      const targetIsOwnSide = targetPos.isCreator === shipPos.isCreator;
      // Repair Drones heals your own side; EMP and Drone Swarm hit the other.
      const healsOwnSide = variant !== 2 && specialType === 2;
      if (healsOwnSide && !targetIsOwnSide) throw new GameActionError(400, "Can only repair your own ships");
      if (!healsOwnSide && targetIsOwnSide) throw new GameActionError(400, "Can only target enemy ships");
      const distance = Math.abs(targetPos.position.row - row) + Math.abs(targetPos.position.col - col);
      const range = getSpecialConfigWeb2(variant, specialType)?.range ?? 0;
      if (distance > range) {
        throw new GameActionError(400, "Target out of special range");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Pays for the ships destroyed on a move as ShipsRouter.setTimestampDestroyed
 * does onchain (applyGameAction marks them destroyed, for good, first). The kill goes to the ship that last damaged the victim from
 * the other side (its lastDamager), whoever's move it was; no damager means
 * no credit. Only a kill of a human player's non-free ship by a human
 * player's ship raises the destroyer's kill count (rank). A free victim pays
 * nothing, and neither does a kill by an AI ship; otherwise the destroyer's
 * owner gets the AI faction's reward (by the victim's variant) for an AI
 * ship, or killRewardUtc for a human player's.
 */
async function creditKills(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  destroyed: number[],
  lastDamagers: Record<number, number>,
) {
  const kills = destroyed.map((victim) => ({ victim, damager: lastDamagers[victim] ?? 0 })).filter((k) => k.damager);
  if (kills.length === 0) return;
  const economy = await getEconomyConfig();
  const ids = [...new Set(kills.flatMap((k) => [k.victim, k.damager]))];
  const ships: { id: number; ownerId: string; isFree: boolean; traits: unknown }[] = await tx.ship.findMany({
    where: { id: { in: ids } },
    select: { id: true, ownerId: true, isFree: true, traits: true },
  });
  const byId = new Map(ships.map((s) => [s.id, s]));
  const rankUps = new Map<number, number>();
  const rewards = new Map<string, { dec: number; utc: number }>();
  for (const { victim, damager } of kills) {
    const v = byId.get(victim);
    const d = byId.get(damager);
    if (!v || !d) continue;
    const victimAI = v.ownerId === AI_USER_ID;
    const damagerAI = d.ownerId === AI_USER_ID;
    if (!victimAI && !damagerAI && !v.isFree) rankUps.set(d.id, (rankUps.get(d.id) ?? 0) + 1);
    if (v.isFree || damagerAI) continue;
    const owed = rewards.get(d.ownerId) ?? { dec: 0, utc: 0 };
    if (victimAI) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reward = economy.killRewardByVariant[(v.traits as any)?.variant ?? 0];
      if (!reward) continue; // no reward token for that faction (RewardSkipped)
      if (reward.token === "DEC") owed.dec += reward.amount;
      else owed.utc += reward.amount;
    } else {
      owed.utc += economy.killRewardUtc;
    }
    rewards.set(d.ownerId, owed);
  }
  for (const [id, n] of rankUps) {
    await tx.ship.update({ where: { id }, data: { shipsDestroyed: { increment: n } } });
  }
  for (const [userId, { dec, utc }] of rewards) {
    if (dec === 0 && utc === 0) continue;
    await tx.user.update({
      where: { id: userId },
      data: {
        ...(dec > 0 ? { decBalance: { increment: dec } } : {}),
        ...(utc > 0 ? { creditBalance: { increment: utc } } : {}),
      },
    });
  }
}

/** Game end bookkeeping shared by moves and forced ends: stats, freed fleets. Inside the caller's transaction. */
async function recordGameEnd(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  game: { player1Id: string; player2Id: string; lobbyId: number; lobby: Parameters<typeof recordGameResult>[1] },
  winnerId: string,
) {
  const loserId = winnerId === game.player1Id ? game.player2Id : game.player1Id;
  await recordGameResult(
    tx,
    game.lobby,
    winnerId === WEB2_TIE_SENTINEL ? { draw: [game.player1Id, game.player2Id] } : { winnerId, loserId },
  );
  const gameFleets: { shipIds: number[] }[] = await tx.fleet.findMany({ where: { lobbyId: game.lobbyId } });
  const allFleetShipIds = gameFleets.flatMap((f) => f.shipIds);
  if (allFleetShipIds.length > 0) {
    await tx.ship.updateMany({ where: { id: { in: allFleetShipIds } }, data: { inFleet: false } });
  }
}

/** Tournament, campaign and roguelike follow-ups for a decided game. A draw leaves them for manual resolution. */
async function resolveGameOutcome(lobbyId: number, winnerId: string) {
  if (winnerId === WEB2_TIE_SENTINEL) return;
  await resolveTournamentMatchIfApplicable(lobbyId, winnerId);
  await resolveCampaignNodeIfApplicable(lobbyId, winnerId);
  await resolveRoguelikeRunIfApplicable(lobbyId, winnerId);
}

export async function applyGameAction(
  gameId: number,
  userId: string,
  input: GameActionInput,
): Promise<Web2GameDataView> {
  const { shipId, row, col, actionType, targetShipId } = input;

  const [game, winEffectsSettings, actingShip] = await Promise.all([
    prisma.game.findFirst({
      where: { id: gameId, OR: [{ player1Id: userId }, { player2Id: userId }] },
      include: { lobby: true },
    }),
    getWinEffectsSettings(),
    prisma.ship.findUnique({ where: { id: shipId }, select: { traits: true, equipment: true } }),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const variant = (actingShip?.traits as any)?.variant ?? 1;
  // Game dispatches a Special by the ship's equipped slot, not one the caller names.
  const specialType = (actingShip?.equipment as { special?: number } | null)?.special ?? 0;

  if (!game) throw new GameActionError(404, "Not found");
  if (game.phase !== GamePhase.ACTIVE) throw new GameActionError(409, "Game not active");

  const state = game.state as unknown as Web2GameDataView;

  if (state.turnState.currentTurn !== userId) {
    throw new GameActionError(409, "Not your turn");
  }

  const isCreator = state.metadata.creator === userId;
  const myActiveShipIds = isCreator ? state.creatorActiveShipIds : state.joinerActiveShipIds;
  const myMovedShipIds = isCreator ? state.creatorMovedShipIds : state.joinerMovedShipIds;
  const isRetreating = actionType === ActionType.Retreat;

  // Game.moveShip: the ship must be on the board and yours (a disabled ship
  // is still on the board and in the active list until it's destroyed).
  const shipPos = state.shipPositions.find((p) => p.shipId === shipId);
  if (!shipPos || !myActiveShipIds.includes(shipId) || shipPos.isCreator !== isCreator) {
    throw new GameActionError(400, "Ship not active or not yours");
  }
  // A disabled (0 HP) ship can only retreat (ShipDestroyed).
  if (!isRetreating && (attrsOf(state, shipId)?.hullPoints ?? 0) === 0) {
    throw new GameActionError(400, "A disabled ship can only retreat");
  }
  // Retreat is allowed even after the ship has moved this round.
  if (!isRetreating && myMovedShipIds.includes(shipId)) {
    throw new GameActionError(409, "Ship already moved this round");
  }

  // Map grids for scoring at round end and range/LOS validation. Cached by
  // mapId (getMapTiles.ts): tiles are static after creation.
  const mapData = game.lobby.mapId ? await getMapTiles(game.lobby.mapId) : null;
  // Less the one-time tiles this game has already paid out.
  const scoringTiles = unclaimedScoringPositions(
    mapData ? (mapData.scoringTiles as unknown as ScoringPosition[]) : [],
    state.claimedScoringTiles,
  );
  const { blockedGrid, impassableGrid } = buildMapGridsFromContractMap(
    mapData ? (mapData.blockedTiles as unknown as Array<{ row: number; col: number }>) : [],
    scoringTiles,
    state.gridDimensions.gridWidth,
    state.gridDimensions.gridHeight,
    mapData ? (mapData.impassableTiles as unknown as Array<{ row: number; col: number }>) : [],
  );

  if (actionType === ActionType.Shoot && !targetShipId) throw new GameActionError(400, "Target required for shoot");
  if (actionType === ActionType.FactionAbility && !targetShipId) throw new GameActionError(400, "Target required");
  if (actionType === ActionType.Special && !targetShipId && !isAoeSpecialWeb2(variant, specialType)) {
    throw new GameActionError(400, "Target required for special");
  }

  validateDestinationAndTarget({
    state,
    shipId,
    row,
    col,
    actionType,
    targetShipId,
    specialType,
    variant,
    blockedGrid,
    impassableGrid,
  });

  const result = resolveGameAction(
    { ...state, mapId: state.mapId || game.lobby.mapId || 0 },
    { ...input, specialType },
    {
      variant,
      // Game.healCapPercentAtStart: the cap in force when this game started.
      healCapPercent: state.healCapPercentAtStart ?? winEffectsSettings.healCapPercent,
      scoringTiles,
      now: Date.now(),
    },
  );
  const finalState = result.state;
  const finalPhase = result.ended ? GamePhase.COMPLETED : game.phase;
  const finalWinnerId = result.ended ? result.winner : game.winnerId;
  const submittedRound = state.turnState.currentRound;
  const oldRow = shipPos.position.row;
  const oldCol = shipPos.position.col;

  await prisma.$transaction(async (tx) => {
    // Optimistic concurrency check: the new state was computed from the row
    // read above. If another request committed a change since, `updatedAt`
    // has moved and this matches zero rows, so the stale state isn't applied.
    const committed = await tx.game.updateMany({
      where: { id: gameId, updatedAt: game.updatedAt },
      data: {
        state: finalState as unknown as object,
        currentTurn: finalState.turnState.currentTurn,
        currentRound: finalState.turnState.currentRound,
        phase: finalPhase,
        winnerId: finalWinnerId,
      },
    });
    if (committed.count === 0) {
      throw new GameActionError(409, "Game state changed — please retry");
    }

    await tx.gameTurn.create({
      data: {
        gameId,
        playerId: userId,
        round: submittedRound,
        actions: [{ actionType, shipId, row, col, oldRow, oldCol, targetShipId, specialType }],
        snapshot: finalState as unknown as object,
      },
    });

    // Ships.markDestroyed: a ship destroyed in battle is destroyed for good.
    if (result.destroyed.length > 0) {
      await tx.ship.updateMany({
        where: { id: { in: result.destroyed }, destroyed: false },
        data: { destroyed: true, destroyedAt: new Date() },
      });
    }
    await creditKills(tx, result.destroyed, finalState.lastDamagers ?? {});

    if (result.ended && finalWinnerId && finalWinnerId !== game.winnerId) {
      await recordGameEnd(tx, game, finalWinnerId);
    }
  });

  if (result.ended && finalWinnerId && finalWinnerId !== game.winnerId) {
    await resolveGameOutcome(game.lobbyId, finalWinnerId);
  }

  return finalState;
}

/**
 * Ends an active game with `winnerId` (Game.forceEndSession). Used when the
 * AI has no live ship left on its turn: it surrenders, as
 * SinglePlayerMatch._takeOneAITurn does onchain.
 */
export async function forceEndGameWeb2(gameId: number, winnerId: string): Promise<Web2GameDataView> {
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { lobby: true } });
  if (!game) throw new GameActionError(404, "Not found");
  if (game.phase !== GamePhase.ACTIVE) throw new GameActionError(409, "Game not active");
  const state = game.state as unknown as Web2GameDataView;
  const finalState: Web2GameDataView = { ...state, metadata: { ...state.metadata, winner: winnerId } };
  await prisma.$transaction(async (tx) => {
    const committed = await tx.game.updateMany({
      where: { id: gameId, updatedAt: game.updatedAt },
      data: { state: finalState as unknown as object, phase: GamePhase.COMPLETED, winnerId },
    });
    if (committed.count === 0) throw new GameActionError(409, "Game state changed — please retry");
    await recordGameEnd(tx, game, winnerId);
  });
  await resolveGameOutcome(game.lobbyId, winnerId);
  return finalState;
}
