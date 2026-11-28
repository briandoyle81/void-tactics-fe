import { ActionType, Archetype, Attributes, ScoringPosition } from "../types/types";
import type { Web2GameDataView } from "../types/web2Game";
import { getSpecialConfigWeb2 } from "../utils/specialConfigWeb2";
import { getFactionAbilityConfigWeb2 } from "../utils/factionAbilityConfigWeb2";

// Server-side port of the onchain AI: AIBehavior.sol (the shared toolbox)
// with Variant1AI.sol and Variant2AI.sol (each faction's trees), function
// for function, so a web2 AI ship makes the same move the contracts would
// on the same board (2026-11-28 parity audit, D10/D11). The contracts are
// the source of truth: change them first, then this.
//
// Like the contracts this works on bitboards (one bit per cell, row * 17 +
// col), here as bigints, because the pathfinding search, its tie-breaks
// (lowest cell first) and the occupancy checks are defined on them. The
// view is built the way Game.getAIBoard builds it: the creator's active
// ships, then the joiner's, in active-list order (ties go to the first).
//
// A decision the contract would revert on (Maps' out-of-bounds checks)
// throws here; decideAIMove turns that into a Pass, as
// SinglePlayerMatch._decideMove does.

export interface AIDecision {
  shipId: number;
  row: number;
  col: number;
  actionType: ActionType;
  targetShipId: number;
  specialType: number;
}

interface Position {
  row: number;
  col: number;
}

interface ViewShip {
  id: number;
  pos: Position;
  isCreator: boolean;
  a: Attributes;
}

interface Ctx {
  ships: ViewShip[];
  shipId: number;
  pos: Position;
  attrs: Attributes;
  scoringPositions: ScoringPosition[];
  /** The side this AI plays. The contracts' AI is always the joiner. */
  isCreatorSide: boolean;
  occupied: bigint;
  /** Cells holding a live (HP > 0) ship of the opposing side. */
  enemyLive: bigint;
  /** Cells holding a live ship of this side. */
  ownLive: bigint;
  selfBit: bigint;
  impassable: bigint;
  blocked: bigint;
}

class AIRevert extends Error {}

const GRID_WIDTH = 17;
const GRID_HEIGHT = 11;
const UINT_MAX = Number.MAX_SAFE_INTEGER;

const BOARD_MASK = (1n << 187n) - 1n;
const COL_FIRST = (() => {
  let m = 0n;
  for (let r = 0; r < GRID_HEIGHT; r++) m |= 1n << BigInt(r * GRID_WIDTH);
  return m;
})();
const COL_LAST = COL_FIRST << BigInt(GRID_WIDTH - 1);
const PATH_CHECKS_MAX = 12;
const SHOT_SEARCH_MAX = 16;

function decision(dest: Position, action: ActionType, target: number): Omit<AIDecision, "shipId" | "specialType"> {
  return { row: dest.row, col: dest.col, actionType: action, targetShipId: target };
}
type Decision = ReturnType<typeof decision>;

const isEnemy = (ctx: Ctx, s: ViewShip) => s.isCreator !== ctx.isCreatorSide;
const isOwn = (ctx: Ctx, s: ViewShip) => s.isCreator === ctx.isCreatorSide;

function onBoard(p: Position): boolean {
  return p.row >= 0 && p.col >= 0 && p.row < GRID_HEIGHT && p.col < GRID_WIDTH;
}

function cellBit(p: Position): bigint {
  if (!onBoard(p)) return 0n;
  return 1n << BigInt(p.row * GRID_WIDTH + p.col);
}

function manhattan(a: Position, b: Position): number {
  return Math.abs(a.row - b.row) + Math.abs(a.col - b.col);
}

const min8 = (a: number, b: number) => (a < b ? a : b);

export function shotDamage(gunDamage: number, damageReduction: number): number {
  return gunDamage - Math.floor((gunDamage * damageReduction) / 100);
}

function isScoringTile(scoringPositions: ScoringPosition[], p: Position): boolean {
  return scoringPositions.some((sp) => sp.row === p.row && sp.col === p.col);
}

function findView(ctx: Ctx, shipId: number): ViewShip | undefined {
  return ctx.ships.find((s) => s.id === shipId);
}

// ---- Maps.sol ----

function isTileBlockedSafe(bitmap: bigint, row: number, col: number): boolean {
  if (row < 0 || row >= GRID_HEIGHT || col < 0 || col >= GRID_WIDTH) return true;
  return (bitmap & (1n << BigInt(row * GRID_WIDTH + col))) !== 0n;
}

function bresenhamMaps(bitmap: bigint, row0: number, col0: number, row1: number, col1: number): boolean {
  const dRow = Math.abs(row1 - row0);
  const dCol = Math.abs(col1 - col0);
  const sRow = row1 > row0 ? 1 : row1 < row0 ? -1 : 0;
  const sCol = col1 > col0 ? 1 : col1 < col0 ? -1 : 0;
  let err = dCol - dRow;
  let row = row0;
  let col = col0;
  for (;;) {
    if (row === row1 && col === col1) return !isTileBlockedSafe(bitmap, row, col);
    const e2 = err * 2;
    if (e2 === 0) {
      if (isTileBlockedSafe(bitmap, row, col + sCol) && isTileBlockedSafe(bitmap, row + sRow, col)) return false;
      col += sCol;
      err -= dRow;
      row += sRow;
      err += dCol;
      if ((row !== row1 || col !== col1) && isTileBlockedSafe(bitmap, row, col)) return false;
      continue;
    }
    if (e2 > -dRow) {
      err -= dRow;
      col += sCol;
      if ((row !== row1 || col !== col1) && isTileBlockedSafe(bitmap, row, col)) return false;
    }
    if (e2 < dCol) {
      err += dCol;
      row += sRow;
      if ((row !== row1 || col !== col1) && isTileBlockedSafe(bitmap, row, col)) return false;
    }
  }
}

function requireOnBoard(...ps: Position[]) {
  for (const p of ps) if (!onBoard(p)) throw new AIRevert("InvalidPosition");
}

function hasMovementPathAvoidingShips(ctx: Ctx, from: Position, to: Position, enemyBitmap: bigint): boolean {
  requireOnBoard(from, to);
  if (from.row === to.row && from.col === to.col) return true;
  return bresenhamMaps(ctx.impassable | enemyBitmap, from.row, from.col, to.row, to.col);
}

function hasMapsAvoidingShips(ctx: Ctx, from: Position, to: Position, enemyBitmap: bigint): boolean {
  requireOnBoard(from, to);
  const bitmap = ctx.blocked | enemyBitmap;
  if (isTileBlockedSafe(bitmap, from.row, from.col)) return false;
  if (from.row === to.row && from.col === to.col) return !isTileBlockedSafe(bitmap, to.row, to.col);
  return bresenhamMaps(bitmap, from.row, from.col, to.row, to.col);
}

// ---- AIBehavior.sol ----

// Live ships of a side: the opposing side's for this AI's own shots
// (isCreatorSide true = the creator's).
function shipOccupiedBitmap(ctx: Ctx, enemySide: boolean): bigint {
  return enemySide ? ctx.enemyLive : ctx.ownLive;
}

function hasLosExcludingTarget(ctx: Ctx, from: Position, target: Position, sideBitmap: bigint): boolean {
  const bit = 1n << BigInt(target.row * GRID_WIDTH + target.col);
  return hasMapsAvoidingShips(ctx, from, target, sideBitmap & ~bit);
}

function targetKey(ctx: Ctx, a: Attributes, p: Position, gun: boolean): number {
  const onTile = isScoringTile(ctx.scoringPositions, p);
  if (a.hullPoints === 0) return onTile ? 1 : 0;
  let key = 2 ** 30;
  const dmg = gun ? shotDamage(ctx.attrs.gunDamage, a.damageReduction) : 0;
  if (gun && dmg >= a.hullPoints) key += 2 ** 29;
  if (onTile) key += 2 ** 28;
  key += dmg * 256;
  key += 255 - a.hullPoints;
  return key;
}

function bestEnemyWithin(
  ctx: Ctx,
  fromPos: Position,
  range: number,
  needsLineOfSight: boolean,
): { targetId: number; found: boolean } {
  let targetId = 0;
  let found = false;
  let bestKey = 0;
  const enemyBitmap = needsLineOfSight ? shipOccupiedBitmap(ctx, true) : 0n;
  for (const s of ctx.ships) {
    if (s.id === ctx.shipId || !isEnemy(ctx, s)) continue;
    const dist = manhattan(fromPos, s.pos);
    if (dist > range) continue;
    if (needsLineOfSight && dist > 1 && !hasLosExcludingTarget(ctx, fromPos, s.pos, enemyBitmap)) continue;
    const key = targetKey(ctx, s.a, s.pos, needsLineOfSight);
    if (!found || key > bestKey) {
      targetId = s.id;
      bestKey = key;
      found = true;
    }
  }
  return { targetId, found };
}

function bestAllyToHeal(ctx: Ctx, range: number): { targetId: number; found: boolean } {
  let targetId = 0;
  let found = false;
  let bestHp = 255;
  let bestIsZero = false;
  for (const s of ctx.ships) {
    if (s.id === ctx.shipId || !isOwn(ctx, s)) continue;
    if (manhattan(ctx.pos, s.pos) > range) continue;
    if (s.a.hullPoints >= s.a.maxHullPoints) continue;
    const isZero = s.a.hullPoints === 0;
    if (!found) {
      targetId = s.id;
      found = true;
      bestHp = s.a.hullPoints;
      bestIsZero = isZero;
      continue;
    }
    if (isZero && !bestIsZero) {
      targetId = s.id;
      bestHp = s.a.hullPoints;
      bestIsZero = true;
    } else if (isZero === bestIsZero && s.a.hullPoints < bestHp) {
      targetId = s.id;
      bestHp = s.a.hullPoints;
    }
  }
  return { targetId, found };
}

function nearestEnemyPosition(ctx: Ctx, preferZeroHP: boolean): { pos: Position; found: boolean } {
  let pos: Position = { row: 0, col: 0 };
  let found = false;
  let bestDist = UINT_MAX;
  if (preferZeroHP) {
    for (const s of ctx.ships) {
      if (s.id === ctx.shipId || !isEnemy(ctx, s) || s.a.hullPoints !== 0) continue;
      const dist = manhattan(ctx.pos, s.pos);
      if (!found || dist < bestDist) {
        pos = s.pos;
        found = true;
        bestDist = dist;
      }
    }
    if (found) return { pos, found };
  }
  for (let pass = 0; pass < 2 && !found; pass++) {
    for (const s of ctx.ships) {
      if (s.id === ctx.shipId || !isEnemy(ctx, s)) continue;
      if (pass === 0 && s.a.hullPoints === 0) continue;
      const dist = manhattan(ctx.pos, s.pos);
      if (!found || dist < bestDist) {
        pos = s.pos;
        found = true;
        bestDist = dist;
      }
    }
  }
  return { pos, found };
}

function isOccupiedByOther(ctx: Ctx, p: Position): boolean {
  return (ctx.occupied & ~ctx.selfBit & cellBit(p)) !== 0n;
}

function unclaimableTile(ctx: Ctx, p: Position): boolean {
  return isOccupiedByOther(ctx, p) && (ctx.enemyLive & cellBit(p)) === 0n;
}

function isReachable(ctx: Ctx, dest: Position, enemyBitmap: bigint): boolean {
  if (dest.row === ctx.pos.row && dest.col === ctx.pos.col) return true;
  if (isOccupiedByOther(ctx, dest)) return false;
  return hasMovementPathAvoidingShips(ctx, ctx.pos, dest, enemyBitmap);
}

function stepToward(from: Position, to: Position, movement: number): Position {
  const rowDelta = to.row - from.row;
  const colDelta = to.col - from.col;
  const rowDist = Math.abs(rowDelta);
  const colDist = Math.abs(colDelta);
  let budget = movement;
  let rowStep = 0;
  let colStep = 0;
  if (rowDist >= colDist) {
    const useRow = Math.min(rowDist, budget);
    rowStep = rowDelta < 0 ? -useRow : useRow;
    budget -= useRow;
    const useCol = Math.min(colDist, budget);
    colStep = colDelta < 0 ? -useCol : useCol;
  } else {
    const useCol = Math.min(colDist, budget);
    colStep = colDelta < 0 ? -useCol : useCol;
    budget -= useCol;
    const useRow = Math.min(rowDist, budget);
    rowStep = rowDelta < 0 ? -useRow : useRow;
  }
  return { row: from.row + rowStep, col: from.col + colStep };
}

function backoffToward(
  ctx: Ctx,
  target: Position,
  maxSteps: number,
  enemyBitmap: bigint,
): { dest: Position; moved: boolean } {
  for (let steps = maxSteps; steps > 0; steps--) {
    const dest = stepToward(ctx.pos, target, steps);
    if (isReachable(ctx, dest, enemyBitmap)) return { dest, moved: true };
  }
  return { dest: ctx.pos, moved: false };
}

function stepTowardReachable(ctx: Ctx, target: Position, maxSteps: number, stopShortBy: number): Position {
  const enemyBitmap = shipOccupiedBitmap(ctx, true);
  if (manhattan(ctx.pos, target) <= stopShortBy) return ctx.pos;
  let r = pathStep(ctx, target, maxSteps, stopShortBy, enemyBitmap);
  if (r.moved) return r.dest;
  r = primaryAttempt(ctx, target, maxSteps, stopShortBy, enemyBitmap);
  if (r.moved) return r.dest;
  for (const [dr, dc] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    r = tryDetour(ctx, target, dr, dc, maxSteps, stopShortBy, enemyBitmap);
    if (r.moved) return r.dest;
  }
  if (manhattan(ctx.pos, target) <= stopShortBy + 1) return ctx.pos;
  r = trySidestep(ctx, target, maxSteps, enemyBitmap);
  if (r.moved) return r.dest;
  return ctx.pos;
}

function dilate(x: bigint, n: number, mask: bigint): bigint {
  for (; n > 0; n--) {
    x = (x | ((x << 1n) & ~COL_FIRST) | ((x >> 1n) & ~COL_LAST) | (x << 17n) | (x >> 17n)) & mask;
  }
  return x;
}

function lowestBit(x: bigint): number {
  let i = 0;
  while ((x & 1n) === 0n) {
    x >>= 1n;
    i++;
  }
  return i;
}

function cellPos(idx: number): Position {
  return { row: Math.floor(idx / GRID_WIDTH), col: idx % GRID_WIDTH };
}

function nearestCell(from: Position, cells: bigint): bigint {
  let best = 0n;
  let bestDist = UINT_MAX;
  while (cells !== 0n) {
    const bit = cells & -cells;
    cells &= cells - 1n;
    const d = manhattan(from, cellPos(lowestBit(bit)));
    if (d < bestDist) {
      bestDist = d;
      best = bit;
    }
  }
  return best;
}

interface PathSearch {
  passable: bigint;
  frontier: bigint;
  visited: bigint;
  reach: bigint;
  greedyBit: bigint;
  enemyBitmap: bigint;
  checks: number;
}

function pathStep(
  ctx: Ctx,
  target: Position,
  maxSteps: number,
  stopShortBy: number,
  enemyBitmap: bigint,
): { dest: Position; moved: boolean } {
  const p: PathSearch = {
    enemyBitmap,
    passable: BOARD_MASK & ~(ctx.impassable | enemyBitmap),
    reach: dilate(ctx.selfBit, maxSteps, BOARD_MASK) & ~(ctx.occupied | ctx.impassable),
    greedyBit: cellBit(stepToward(ctx.pos, target, min8(manhattan(ctx.pos, target) - stopShortBy, maxSteps))),
    frontier: dilate(cellBit(target), stopShortBy, BOARD_MASK),
    visited: 0n,
    checks: 0,
  };
  p.visited = p.frontier;
  while (p.frontier !== 0n) {
    if ((p.frontier & ctx.selfBit) !== 0n) break;
    const r = tryRing(ctx, p);
    if (r.moved) return r;
    if (p.checks >= PATH_CHECKS_MAX) break;
    const next = dilate(p.frontier, 1, p.passable) & ~p.visited;
    p.visited |= next;
    p.frontier = next;
  }
  return { dest: ctx.pos, moved: false };
}

function tryRing(ctx: Ctx, p: PathSearch): { dest: Position; moved: boolean } {
  let cands = p.frontier & p.reach;
  if ((cands & p.greedyBit) !== 0n) {
    cands &= ~p.greedyBit;
    const dest = cellPos(lowestBit(p.greedyBit));
    p.checks++;
    if (isReachable(ctx, dest, p.enemyBitmap)) return { dest, moved: true };
  }
  while (cands !== 0n && p.checks < PATH_CHECKS_MAX) {
    const bit = nearestCell(ctx.pos, cands);
    cands &= ~bit;
    const dest = cellPos(lowestBit(bit));
    p.checks++;
    if (isReachable(ctx, dest, p.enemyBitmap)) return { dest, moved: true };
  }
  return { dest: ctx.pos, moved: false };
}

function trySidestep(ctx: Ctx, target: Position, maxSteps: number, enemyBitmap: bigint) {
  const rowDelta = target.row - ctx.pos.row;
  const colDelta = target.col - ctx.pos.col;
  const sideIsCol = Math.abs(rowDelta) >= Math.abs(colDelta);
  const first = (sideIsCol ? colDelta : rowDelta) < 0 ? -1 : 1;
  const r = sidestepDir(ctx, sideIsCol, first, maxSteps, enemyBitmap);
  if (r.moved) return r;
  return sidestepDir(ctx, sideIsCol, -first, maxSteps, enemyBitmap);
}

function sidestepDir(ctx: Ctx, alongCol: boolean, dir: number, maxSteps: number, enemyBitmap: bigint) {
  for (let steps = maxSteps; steps > 0; steps--) {
    const off = dir * steps;
    const p = alongCol ? { row: ctx.pos.row, col: ctx.pos.col + off } : { row: ctx.pos.row + off, col: ctx.pos.col };
    if (onBoard(p) && isReachable(ctx, p, enemyBitmap)) return { dest: p, moved: true };
  }
  return { dest: ctx.pos, moved: false };
}

function primaryAttempt(ctx: Ctx, target: Position, maxSteps: number, stopShortBy: number, enemyBitmap: bigint) {
  const dist = manhattan(ctx.pos, target);
  if (dist <= stopShortBy) return { dest: ctx.pos, moved: true };
  return backoffToward(ctx, target, min8(dist - stopShortBy, maxSteps), enemyBitmap);
}

function tryDetour(
  ctx: Ctx,
  target: Position,
  rowOffset: number,
  colOffset: number,
  maxSteps: number,
  stopShortBy: number,
  enemyBitmap: bigint,
) {
  const detourTarget = { row: target.row + rowOffset, col: target.col + colOffset };
  if (!onBoard(detourTarget)) return { dest: ctx.pos, moved: false };
  const detourDist = manhattan(ctx.pos, detourTarget);
  if (detourDist <= stopShortBy) return { dest: ctx.pos, moved: false };
  return backoffToward(ctx, detourTarget, min8(detourDist - stopShortBy, maxSteps), enemyBitmap);
}

interface TileChoice {
  pos: Position;
  ok: boolean;
  tier: number;
  turns: number;
  points: number;
  dist: number;
}

function turnsToReach(dist: number, movement: number): number {
  if (dist === 0) return 0;
  if (movement === 0) return UINT_MAX;
  return Math.floor((dist + movement - 1) / movement);
}

function tileRace(ctx: Ctx, t: Position, points: number): TileChoice {
  const c: TileChoice = { pos: t, ok: false, tier: 0, points, dist: manhattan(ctx.pos, t), turns: 0 };
  c.turns = turnsToReach(c.dist, ctx.attrs.movement);
  if ((ctx.enemyLive & cellBit(t)) !== 0n) {
    c.tier = 3;
    c.ok = true;
    return c;
  }
  if (isOccupiedByOther(ctx, t)) return c;
  let enemyTurns = UINT_MAX;
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s) || s.a.hullPoints === 0) continue;
    const n = turnsToReach(manhattan(s.pos, t), s.a.movement);
    if (n < enemyTurns) enemyTurns = n;
  }
  c.tier = c.turns < enemyTurns ? 0 : c.turns === enemyTurns ? 1 : 2;
  c.ok = true;
  return c;
}

function betterTile(a: TileChoice, b: TileChoice): boolean {
  if (a.tier !== b.tier) return a.tier < b.tier;
  const av = a.points * (b.turns + 1);
  const bv = b.points * (a.turns + 1);
  if (av !== bv) return av > bv;
  return a.dist < b.dist;
}

function bestScoringTile(ctx: Ctx): { pos: Position; found: boolean } {
  let best: TileChoice | null = null;
  for (const sp of ctx.scoringPositions) {
    const c = tileRace(ctx, { row: sp.row, col: sp.col }, sp.points);
    if (c.ok && (!best || betterTile(c, best))) best = c;
  }
  return best ? { pos: best.pos, found: true } : { pos: { row: 0, col: 0 }, found: false };
}

function allyCanCoverTile(ctx: Ctx): boolean {
  return ctx.ships.some((s) => s.id !== ctx.shipId && isOwn(ctx, s) && manhattan(s.pos, ctx.pos) <= s.a.movement);
}

function enemyThreatensTile(ctx: Ctx, tilePos: Position): boolean {
  const ownBitmap = shipOccupiedBitmap(ctx, false);
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s)) continue;
    const dist = manhattan(s.pos, tilePos);
    if (dist > s.a.range) continue;
    if (dist > 1 && !hasLosExcludingTarget(ctx, s.pos, tilePos, ownBitmap)) continue;
    return true;
  }
  return false;
}

function shouldHoldScoringTile(ctx: Ctx): boolean {
  if (!isScoringTile(ctx.scoringPositions, ctx.pos)) return false;
  const enemy = nearestEnemyPosition(ctx, false);
  if (enemy.found) {
    const stepped = stepToward(ctx.pos, enemy.pos, ctx.attrs.movement);
    const couldShoot = bestEnemyWithin(ctx, stepped, ctx.attrs.range, true).found;
    if (couldShoot && allyCanCoverTile(ctx) && !enemyThreatensTile(ctx, ctx.pos)) return false;
  }
  return true;
}

function hold(ctx: Ctx): Decision {
  return decision(ctx.pos, ActionType.Pass, 0);
}

function approachOrSeekTileImpl(ctx: Ctx, enemyPos: Position, enemyFound: boolean): Decision {
  let d = hold(ctx);
  let towardEnemy = ctx.pos;
  if (enemyFound) {
    towardEnemy = stepTowardReachable(ctx, enemyPos, ctx.attrs.movement, 0);
    const { targetId, found } = bestEnemyWithin(ctx, towardEnemy, ctx.attrs.range, true);
    if (found) return decision(towardEnemy, ActionType.Shoot, targetId);
  }
  const tile = bestScoringTile(ctx);
  if (tile.found && !unclaimableTile(ctx, tile.pos)) {
    return decision(stepTowardReachable(ctx, tile.pos, ctx.attrs.movement, 0), ActionType.Pass, 0);
  }
  if (enemyFound) d = decision(towardEnemy, ActionType.Pass, 0);
  return d;
}

function tileIncome(ctx: Ctx): { enemy: number; own: number } {
  let enemy = 0;
  let own = 0;
  for (const t of ctx.scoringPositions) {
    const bit = cellBit({ row: t.row, col: t.col });
    if ((ctx.enemyLive & bit) !== 0n) enemy += t.points;
    else if ((ctx.ownLive & bit) !== 0n) own += t.points;
  }
  return { enemy, own };
}

function nearestEnemyOnTile(ctx: Ctx): { pos: Position; found: boolean } {
  let pos: Position = { row: 0, col: 0 };
  let found = false;
  let bestDist = UINT_MAX;
  for (const t of ctx.scoringPositions) {
    const p = { row: t.row, col: t.col };
    if ((ctx.enemyLive & cellBit(p)) === 0n) continue;
    const dist = manhattan(ctx.pos, p);
    if (dist < bestDist) {
      pos = p;
      found = true;
      bestDist = dist;
    }
  }
  return { pos, found };
}

function nearestEnemy(ctx: Ctx): { pos: Position; found: boolean } {
  const { enemy, own } = tileIncome(ctx);
  if (enemy > own) {
    const r = nearestEnemyOnTile(ctx);
    if (r.found) return r;
  }
  return nearestEnemyPosition(ctx, false);
}

const onScoringTile = (ctx: Ctx) => isScoringTile(ctx.scoringPositions, ctx.pos);

function idleOrSeekTile(ctx: Ctx): Decision {
  if (shouldHoldScoringTile(ctx)) return hold(ctx);
  return approachOrSeekTileImpl(ctx, ctx.pos, false);
}

function enemyWithin(ctx: Ctx, p: Position, range: number): boolean {
  return ctx.ships.some((s) => isEnemy(ctx, s) && s.a.hullPoints !== 0 && manhattan(p, s.pos) <= range);
}

function threatened(ctx: Ctx, p: Position): boolean {
  return ctx.ships.some((s) => isEnemy(ctx, s) && s.a.hullPoints !== 0 && manhattan(p, s.pos) <= s.a.range);
}

function shotWithinReach(ctx: Ctx, safeOnly: boolean): { dest: Position; target: number; found: boolean } {
  const enemyBitmap = shipOccupiedBitmap(ctx, true);
  let checks = 0;
  const m = ctx.attrs.movement;
  for (let d = 0; d <= m; d++) {
    for (let dr = -d; dr <= d; dr++) {
      const rem = d - Math.abs(dr);
      for (let side = 1; side >= -1; side -= 2) {
        const dest = { row: ctx.pos.row + dr, col: ctx.pos.col + side * rem };
        if (onBoard(dest) && enemyWithin(ctx, dest, ctx.attrs.range) && !(safeOnly && threatened(ctx, dest))) {
          checks++;
          if (isReachable(ctx, dest, enemyBitmap)) {
            const { targetId, found } = bestEnemyWithin(ctx, dest, ctx.attrs.range, true);
            if (found) return { dest, target: targetId, found: true };
          }
        }
        if (checks >= SHOT_SEARCH_MAX) return { dest: ctx.pos, target: 0, found: false };
        if (rem === 0) break;
      }
    }
  }
  return { dest: ctx.pos, target: 0, found: false };
}

function safeTileWithinReach(ctx: Ctx): { pos: Position; found: boolean } {
  const enemyBitmap = shipOccupiedBitmap(ctx, true);
  let checks = 0;
  const m = ctx.attrs.movement;
  for (let d = 1; d <= m; d++) {
    for (let dr = -d; dr <= d; dr++) {
      const rem = d - Math.abs(dr);
      for (let side = 1; side >= -1; side -= 2) {
        const t = { row: ctx.pos.row + dr, col: ctx.pos.col + side * rem };
        if (onBoard(t) && !threatened(ctx, t)) {
          if (isReachable(ctx, t, enemyBitmap)) return { pos: t, found: true };
          if (++checks >= SHOT_SEARCH_MAX) return { pos: ctx.pos, found: false };
        }
        if (rem === 0) break;
      }
    }
  }
  return { pos: ctx.pos, found: false };
}

function lowHpEvade(ctx: Ctx): Decision | null {
  if (
    ctx.attrs.hullPoints === 0 ||
    ctx.attrs.hullPoints * 4 >= ctx.attrs.maxHullPoints ||
    isScoringTile(ctx.scoringPositions, ctx.pos)
  ) {
    return null;
  }
  const shot = shotWithinReach(ctx, true);
  if (shot.found) return decision(shot.dest, ActionType.Shoot, shot.target);
  if (!threatened(ctx, ctx.pos)) return null;
  const safe = safeTileWithinReach(ctx);
  if (safe.found) return decision(safe.pos, ActionType.Pass, 0);
  return null;
}

function isDisabled(ctx: Ctx, shipId: number): boolean {
  const s = findView(ctx, shipId);
  return !!s && s.a.hullPoints === 0;
}

function withinRangeOf(ctx: Ctx, target: Position, range: number): Position {
  return stepTowardReachable(ctx, target, ctx.attrs.movement, range);
}

function canShootFrom(ctx: Ctx, from: Position, target: Position, enemyBitmap: bigint): boolean {
  const dist = manhattan(from, target);
  if (dist > ctx.attrs.range) return false;
  return dist <= 1 || hasLosExcludingTarget(ctx, from, target, enemyBitmap);
}

function canShoot(ctx: Ctx, from: Position, target: Position): boolean {
  return canShootFrom(ctx, from, target, shipOccupiedBitmap(ctx, true));
}

function holderFirstWithin(ctx: Ctx, from: Position): { targetId: number; found: boolean } {
  const enemyBitmap = shipOccupiedBitmap(ctx, true);
  let id = 0;
  let bestHp = 0;
  let found = false;
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s)) continue;
    const hp = s.a.hullPoints;
    if (hp === 0 || (found && hp >= bestHp)) continue;
    if (!isScoringTile(ctx.scoringPositions, s.pos)) continue;
    if (!canShootFrom(ctx, from, s.pos, enemyBitmap)) continue;
    id = s.id;
    bestHp = hp;
    found = true;
  }
  if (found) return { targetId: id, found: true };
  return bestEnemyWithin(ctx, from, ctx.attrs.range, true);
}

function huntTarget(ctx: Ctx): { id: number; pos: Position; found: boolean } {
  let best: { cost: number; onTile: boolean; dist: number } | null = null;
  let id = 0;
  let pos: Position = { row: 0, col: 0 };
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s)) continue;
    const a = s.a;
    if (a.hullPoints === 0) continue;
    const dmg = shotDamage(ctx.attrs.gunDamage, a.damageReduction);
    if (dmg === 0) continue;
    const dist = manhattan(ctx.pos, s.pos);
    const travel = dist > ctx.attrs.range ? turnsToReach(dist - ctx.attrs.range, ctx.attrs.movement) : 0;
    if (travel === UINT_MAX) continue;
    const q = {
      cost: travel + Math.floor((a.hullPoints + dmg - 1) / dmg),
      onTile: isScoringTile(ctx.scoringPositions, s.pos),
      dist,
    };
    if (
      !best ||
      q.cost < best.cost ||
      (q.cost === best.cost && ((q.onTile && !best.onTile) || (q.onTile === best.onTile && q.dist < best.dist)))
    ) {
      best = q;
      id = s.id;
      pos = s.pos;
    }
  }
  return { id, pos, found: best !== null };
}

function healIsUrgent(ctx: Ctx, allyId: number): boolean {
  const ally = findView(ctx, allyId);
  if (!ally) return false;
  if (ally.a.hullPoints === 0) return true;
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s) || s.a.hullPoints === 0) continue;
    if (manhattan(s.pos, ally.pos) > s.a.range + s.a.movement) continue;
    if (shotDamage(s.a.gunDamage, ally.a.damageReduction) >= ally.a.hullPoints) return true;
  }
  return false;
}

function advanceToward(ctx: Ctx, target: Position, maxSteps: number): Position {
  return stepTowardReachable(ctx, target, maxSteps, 1);
}

function retreatStep(ctx: Ctx, threat: Position, budget: number): Position {
  const p = { row: ctx.pos.row, col: ctx.pos.col };
  const dRow = p.row - threat.row;
  const dCol = p.col - threat.col;
  const rowFirst = Math.abs(dRow) >= Math.abs(dCol);
  for (let pass = 0; pass < 2 && budget > 0; pass++) {
    const useRow = (pass === 0) === rowFirst;
    const pos = useRow ? p.row : p.col;
    const delta = useRow ? dRow : dCol;
    const limit = useRow ? GRID_HEIGHT : GRID_WIDTH;
    const dir = delta > 0 ? 1 : delta < 0 ? -1 : pos < Math.trunc(limit / 2) ? 1 : -1;
    const room = dir > 0 ? limit - 1 - pos : pos;
    const use = room < budget ? room : budget;
    if (use === 0) continue;
    if (useRow) p.row += dir * use;
    else p.col += dir * use;
    budget -= use;
  }
  return p;
}

function standoffPosition(ctx: Ctx, enemyPos: Position, allowRetreat: boolean): Position {
  const d = manhattan(ctx.pos, enemyPos);
  const range = ctx.attrs.range;
  if (d > range) return stepTowardReachable(ctx, enemyPos, ctx.attrs.movement, range);
  if (!allowRetreat) return ctx.pos;
  const budget = min8(range - d, ctx.attrs.movement);
  if (budget === 0) return ctx.pos;
  const stand = retreatStep(ctx, enemyPos, budget);
  if (!isReachable(ctx, stand, shipOccupiedBitmap(ctx, true))) return ctx.pos;
  return stand;
}

interface Sweep {
  enemies: number;
  finishableEnemies: number;
  allies: number;
  alliesAtRisk: number;
}

function sweep(ctx: Ctx, center: Position, range: number): Sweep {
  const s: Sweep = { enemies: 0, finishableEnemies: 0, allies: 0, alliesAtRisk: 0 };
  for (const v of ctx.ships) {
    if (v.id === ctx.shipId) continue;
    if (manhattan(center, v.pos) > range) continue;
    if (isEnemy(ctx, v)) {
      s.enemies++;
      if (v.a.hullPoints === 0 || v.a.reactorCriticalTimer >= 2) s.finishableEnemies++;
    } else {
      s.allies++;
      if (v.a.reactorCriticalTimer >= 2) s.alliesAtRisk++;
    }
  }
  return s;
}

function nearestDownedEnemy(ctx: Ctx): { id: number; pos: Position; found: boolean } {
  let id = 0;
  let pos: Position = { row: 0, col: 0 };
  let found = false;
  let bestDist = UINT_MAX;
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s) || s.a.hullPoints !== 0) continue;
    const dist = manhattan(ctx.pos, s.pos);
    if (!found || dist < bestDist) {
      id = s.id;
      pos = s.pos;
      found = true;
      bestDist = dist;
    }
  }
  return { id, pos, found };
}

function doomedEnemyWithin(ctx: Ctx, from: Position, range: number): { id: number; found: boolean } {
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s)) continue;
    if (manhattan(from, s.pos) > range) continue;
    if (s.a.reactorCriticalTimer >= 2) return { id: s.id, found: true };
  }
  return { id: 0, found: false };
}

interface Stand {
  pos: Position;
  found: boolean;
  scoring: boolean;
  dist: number;
}

function standTile(ctx: Ctx, target: Position, range: number): Stand {
  const s: Stand = { pos: { row: 0, col: 0 }, found: false, scoring: false, dist: 0 };
  const enemyBitmap = shipOccupiedBitmap(ctx, true);
  for (let dr = -range; dr <= range; dr++) {
    const rem = range - Math.abs(dr);
    for (let dc = -rem; dc <= rem; dc++) {
      const t = { row: target.row + dr, col: target.col + dc };
      if (!onBoard(t)) continue;
      const dist = manhattan(ctx.pos, t);
      if (dist > ctx.attrs.movement) continue;
      if (!isReachable(ctx, t, enemyBitmap)) continue;
      const scoring = isScoringTile(ctx.scoringPositions, t);
      if (!s.found || (scoring && !s.scoring) || (scoring === s.scoring && dist < s.dist)) {
        s.pos = t;
        s.found = true;
        s.scoring = scoring;
        s.dist = dist;
      }
    }
  }
  return s;
}

function reachWithin(ctx: Ctx, target: Position, range: number): { dest: Position; found: boolean } {
  if (manhattan(ctx.pos, target) <= range) return { dest: ctx.pos, found: true };
  const dest = withinRangeOf(ctx, target, range);
  if (manhattan(dest, target) <= range) return { dest, found: true };
  const s = standTile(ctx, target, range);
  return { dest: s.pos, found: s.found };
}

function healWithReach(ctx: Ctx, range: number, healAction: ActionType): Decision | null {
  const reach = Math.min(range + ctx.attrs.movement, 255);
  const { targetId, found } = bestAllyToHeal(ctx, reach);
  if (!found) return null;
  const ally = findView(ctx, targetId);
  if (!ally) return null;
  const r = reachWithin(ctx, ally.pos, range);
  if (!r.found) return null;
  return decision(r.dest, healAction, targetId);
}

function decideSupportFallback(ctx: Ctx): Decision {
  let d = hold(ctx);
  let shot = bestEnemyWithin(ctx, ctx.pos, ctx.attrs.range, true);
  if (shot.found) return decision(ctx.pos, ActionType.Shoot, shot.targetId);
  if (shouldHoldScoringTile(ctx)) return d;
  let dest: Position;
  const tile = bestScoringTile(ctx);
  if (tile.found) {
    dest = tile.pos;
  } else {
    const ally = bestAllyToHeal(ctx, 255);
    if (!ally.found) return d;
    const v = findView(ctx, ally.targetId);
    if (!v) return d;
    dest = v.pos;
  }
  const newPos = stepTowardReachable(ctx, dest, ctx.attrs.movement, 0);
  d = decision(newPos, ActionType.Pass, 0);
  shot = bestEnemyWithin(ctx, newPos, ctx.attrs.range, true);
  if (shot.found) d = decision(newPos, ActionType.Shoot, shot.targetId);
  return d;
}

function decideTurtle(ctx: Ctx): Decision {
  const d = hold(ctx);
  let shot = bestEnemyWithin(ctx, ctx.pos, ctx.attrs.range, true);
  if (shot.found) return decision(ctx.pos, ActionType.Shoot, shot.targetId);
  if (shouldHoldScoringTile(ctx)) return d;
  const tile = bestScoringTile(ctx);
  if (!tile.found) return d;
  if (isOccupiedByOther(ctx, tile.pos) && manhattan(ctx.pos, tile.pos) <= 1) return d;
  const newPos = stepTowardReachable(ctx, tile.pos, ctx.attrs.movement, 0);
  shot = bestEnemyWithin(ctx, newPos, ctx.attrs.range, true);
  return shot.found ? decision(newPos, ActionType.Shoot, shot.targetId) : decision(newPos, ActionType.Pass, 0);
}

function ramOnScoringTile(ctx: Ctx, ramRange: number): Decision | null {
  let d: Decision | null = null;
  let bestDist = UINT_MAX;
  for (const s of ctx.ships) {
    if (!isEnemy(ctx, s) || s.a.hullPoints !== 0) continue;
    if (!isScoringTile(ctx.scoringPositions, s.pos)) continue;
    const dist = manhattan(ctx.pos, s.pos);
    if (d && dist >= bestDist) continue;
    const st = standTile(ctx, s.pos, ramRange);
    if (!st.found) continue;
    d = decision(st.pos, ActionType.FactionAbility, s.id);
    bestDist = dist;
  }
  return d;
}

interface HealFilter {
  scoringOnly: boolean;
  disabledOnly: boolean;
  includeSelf: boolean;
  canMove: boolean;
}

function healCandidate(ctx: Ctx, s: ViewShip, from: Position, range: number, f: HealFilter): { ok: boolean; at: Position } {
  const no = { ok: false, at: { row: 0, col: 0 } };
  if (!isOwn(ctx, s)) return no;
  const isSelf = s.id === ctx.shipId;
  if (isSelf && !f.includeSelf) return no;
  if (s.a.hullPoints >= s.a.maxHullPoints) return no;
  if (f.disabledOnly && s.a.hullPoints !== 0) return no;
  if (f.scoringOnly && !isScoringTile(ctx.scoringPositions, s.pos)) return no;
  if (f.canMove) {
    const st = standTile(ctx, s.pos, range);
    return { ok: st.found, at: st.pos };
  }
  if (!isSelf && manhattan(from, s.pos) > range) return no;
  return { ok: true, at: from };
}

function healDecision(ctx: Ctx, from: Position, range: number, healAction: ActionType, f: HealFilter): Decision | null {
  let id = 0;
  let stand: Position = { row: 0, col: 0 };
  let found = false;
  let bestHp = 0;
  let bestDisabled = false;
  for (const s of ctx.ships) {
    const { ok, at } = healCandidate(ctx, s, from, range, f);
    if (!ok) continue;
    const hp = s.a.hullPoints;
    const disabled = hp === 0;
    if (found && !((disabled && !bestDisabled) || (disabled === bestDisabled && hp < bestHp))) continue;
    id = s.id;
    stand = at;
    found = true;
    bestHp = hp;
    bestDisabled = disabled;
  }
  return found ? decision(stand, healAction, id) : null;
}

const healOnScoringTile = (ctx: Ctx, range: number, a: ActionType) =>
  healDecision(ctx, ctx.pos, range, a, { scoringOnly: true, disabledOnly: false, includeSelf: false, canMove: true });
const healDisabledFrom = (ctx: Ctx, from: Position, range: number, a: ActionType) =>
  healDecision(ctx, from, range, a, { scoringOnly: false, disabledOnly: true, includeSelf: false, canMove: false });
const healDisabledWithReach = (ctx: Ctx, range: number, a: ActionType) =>
  healDecision(ctx, ctx.pos, range, a, { scoringOnly: false, disabledOnly: true, includeSelf: false, canMove: true });
const healAnyFrom = (ctx: Ctx, from: Position, range: number, a: ActionType) =>
  healDecision(ctx, from, range, a, { scoringOnly: false, disabledOnly: false, includeSelf: true, canMove: false });

function claimScoringTile(ctx: Ctx): { stand: Position; objective: boolean } {
  if (isScoringTile(ctx.scoringPositions, ctx.pos)) return { stand: ctx.pos, objective: true };
  const tile = bestScoringTile(ctx);
  if (!tile.found || isOccupiedByOther(ctx, tile.pos)) return { stand: ctx.pos, objective: false };
  return { stand: stepTowardReachable(ctx, tile.pos, ctx.attrs.movement, 0), objective: true };
}

// ============================================================================
// Variant1AI.sol: EMP (slot 1), Repair Drones (slot 2), Flak Array (slot 3),
// innate Ram.
// ============================================================================

const V1_EMP = 1;
const V1_HEAL = 2;
const V1_FLAK = 3;

const specialRange = (variant: number, slot: number) => getSpecialConfigWeb2(variant, slot)?.range ?? 0;

function v1SpecialFrom(ctx: Ctx, special: number, from: Position): Decision | null {
  if (special === V1_FLAK) {
    const s = sweep(ctx, from, specialRange(1, V1_FLAK));
    if (s.allies === 0 && s.enemies > 0) {
      let worthIt = s.enemies >= 2;
      if (!worthIt) worthIt = !bestEnemyWithin(ctx, from, ctx.attrs.range, true).found;
      if (worthIt) return decision(from, ActionType.Special, 0);
    }
  } else if (special === V1_EMP) {
    const { id, found } = doomedEnemyWithin(ctx, from, specialRange(1, V1_EMP));
    if (found) return decision(from, ActionType.Special, id);
  }
  return null;
}

function v1FightFrom(ctx: Ctx, special: number, dest: Position): Decision {
  const sp = v1SpecialFrom(ctx, special, dest);
  if (sp) return sp;
  const shot = bestEnemyWithin(ctx, dest, ctx.attrs.range, true);
  if (shot.found) return decision(dest, ActionType.Shoot, shot.targetId);
  return decision(dest, ActionType.Pass, 0);
}

function v1ClaimOrSkirmish(ctx: Ctx, special: number): Decision {
  const { stand, objective } = claimScoringTile(ctx);
  if (objective) return v1FightFrom(ctx, special, stand);
  return v1Skirmish(ctx, special, true, false);
}

function v1Skirmish(ctx: Ctx, special: number, retreat: boolean, leaveTiles: boolean): Decision {
  const enemy = nearestEnemy(ctx);
  if (!enemy.found) return idleOrSeekTile(ctx);
  if (!leaveTiles && onScoringTile(ctx) && shouldHoldScoringTile(ctx)) return v1FightFrom(ctx, special, ctx.pos);
  const kite = retreat && (leaveTiles || !onScoringTile(ctx));
  const stand = standoffPosition(ctx, enemy.pos, kite);
  const sp = v1SpecialFrom(ctx, special, stand);
  if (sp) return sp;
  if (kite && !onScoringTile(ctx)) {
    const safe = shotWithinReach(ctx, true);
    if (safe.found) return decision(safe.dest, ActionType.Shoot, safe.target);
  }
  const shot = bestEnemyWithin(ctx, stand, ctx.attrs.range, true);
  if (shot.found) return decision(stand, ActionType.Shoot, shot.targetId);
  if (onScoringTile(ctx) && shouldHoldScoringTile(ctx)) return hold(ctx);
  const reach = shotWithinReach(ctx, false);
  if (reach.found) return decision(reach.dest, ActionType.Shoot, reach.target);
  return approachOrSeekTileImpl(ctx, enemy.pos, true);
}

function v1Support(ctx: Ctx, special: number): Decision {
  if (special === V1_HEAL) {
    const d = healWithReach(ctx, specialRange(1, V1_HEAL), ActionType.Special);
    if (d) return d;
  }
  const { stand, objective } = claimScoringTile(ctx);
  if (objective) return v1FightFrom(ctx, special, stand);
  return decideSupportFallback(ctx);
}

function v1Turtle(ctx: Ctx, special: number): Decision {
  return v1SpecialFrom(ctx, special, ctx.pos) ?? decideTurtle(ctx);
}

function v1Rammer(ctx: Ctx, special: number): Decision {
  if (ctx.attrs.reactorCriticalTimer <= 1) {
    const victim = nearestDownedEnemy(ctx);
    if (victim.found) {
      const ramRange = getFactionAbilityConfigWeb2(1).range;
      if (manhattan(ctx.pos, victim.pos) <= ramRange + ctx.attrs.movement) {
        const r = reachWithin(ctx, victim.pos, ramRange);
        if (r.found) return decision(r.dest, ActionType.FactionAbility, victim.id);
      }
    }
  }
  return v1ClaimOrSkirmish(ctx, special);
}

function v1Runner(ctx: Ctx, special: number): Decision {
  const claim = claimScoringTile(ctx);
  let stand = claim.stand;
  if (!claim.objective) {
    const holder = nearestEnemyOnTile(ctx);
    if (!holder.found) return v1Skirmish(ctx, special, true, false);
    stand = withinRangeOf(ctx, holder.pos, ctx.attrs.range);
  }
  const sp = v1SpecialFrom(ctx, special, stand);
  if (sp) return sp;
  const shot = holderFirstWithin(ctx, stand);
  if (shot.found) return decision(stand, ActionType.Shoot, shot.targetId);
  return decision(stand, ActionType.Pass, 0);
}

function v1Hunter(ctx: Ctx, special: number): Decision {
  const quarry = huntTarget(ctx);
  if (!quarry.found) return idleOrSeekTile(ctx);
  const dest = withinRangeOf(ctx, quarry.pos, ctx.attrs.range);
  const sp = v1SpecialFrom(ctx, special, dest);
  if (sp) return sp;
  if (canShoot(ctx, dest, quarry.pos)) return decision(dest, ActionType.Shoot, quarry.id);
  return v1FightFrom(ctx, special, dest);
}

function decideVariant1(ctx: Ctx, archetype: Archetype, special: number): Decision {
  if (ctx.attrs.reactorCriticalTimer <= 1) {
    const r = ramOnScoringTile(ctx, getFactionAbilityConfigWeb2(1).range);
    if (r) return r;
  }
  const e = lowHpEvade(ctx);
  if (e) return e;
  switch (archetype) {
    case Archetype.Support:
      return v1Support(ctx, special);
    case Archetype.Turtle:
      return v1Turtle(ctx, special);
    case Archetype.Rammer:
      return v1Rammer(ctx, special);
    case Archetype.Runner:
      return v1Runner(ctx, special);
    case Archetype.Hunter:
      return v1Hunter(ctx, special);
    case Archetype.Sniper:
      return v1Skirmish(ctx, special, true, true);
    case Archetype.Aggressor:
      return v1Skirmish(ctx, special, false, false);
    default:
      return v1ClaimOrSkirmish(ctx, special);
  }
}

// ============================================================================
// Variant2AI.sol: innate Repair, Electric Storm (slot 1), Drone Swarm
// (slot 2), Additional Thruster (slot 3, passive). No Ram.
// ============================================================================

const V2_STORM = 1;
const V2_SWARM = 2;

function v2SwarmFrom(ctx: Ctx, special: number, from: Position): Decision | null {
  if (special !== V2_SWARM) return null;
  const { targetId, found } = bestEnemyWithin(ctx, from, specialRange(2, V2_SWARM), false);
  return found ? decision(from, ActionType.Special, targetId) : null;
}

function v2StormFrom(ctx: Ctx, special: number, from: Position): Decision | null {
  if (special !== V2_STORM || ctx.attrs.reactorCriticalTimer >= 2) return null;
  const s = sweep(ctx, from, specialRange(2, V2_STORM));
  if (s.finishableEnemies === 0 || s.alliesAtRisk !== 0 || s.allies > s.finishableEnemies) return null;
  let worthIt = s.finishableEnemies >= 2;
  if (!worthIt) worthIt = !bestEnemyWithin(ctx, from, ctx.attrs.range, true).found;
  return worthIt ? decision(from, ActionType.Special, 0) : null;
}

function v2FightFrom(ctx: Ctx, special: number, dest: Position): Decision {
  const storm = v2StormFrom(ctx, special, dest);
  if (storm) return storm;
  const shot = bestEnemyWithin(ctx, dest, ctx.attrs.range, true);
  if (shot.found) return decision(dest, ActionType.Shoot, shot.targetId);
  return v2SwarmFrom(ctx, special, dest) ?? decision(dest, ActionType.Pass, 0);
}

function v2Brawl(ctx: Ctx, special: number, holdTiles: boolean): Decision {
  const enemy = nearestEnemy(ctx);
  if (!enemy.found) return idleOrSeekTile(ctx);
  const storm = v2StormFrom(ctx, special, ctx.pos);
  if (storm) return storm;
  const shot = bestEnemyWithin(ctx, ctx.pos, ctx.attrs.range, true);
  if (shot.found) return decision(ctx.pos, ActionType.Shoot, shot.targetId);
  if (holdTiles && onScoringTile(ctx) && shouldHoldScoringTile(ctx)) return hold(ctx);
  const reach = shotWithinReach(ctx, false);
  if (reach.found) return decision(reach.dest, ActionType.Shoot, reach.target);
  return v2FightFrom(ctx, special, advanceToward(ctx, enemy.pos, ctx.attrs.movement));
}

function v2FireSupport(ctx: Ctx, special: number): Decision {
  const enemy = nearestEnemy(ctx);
  if (!enemy.found) return idleOrSeekTile(ctx);
  const stand = standoffPosition(ctx, enemy.pos, false);
  const storm = v2StormFrom(ctx, special, stand);
  if (storm) return storm;
  const shot = bestEnemyWithin(ctx, stand, ctx.attrs.range, true);
  if (shot.found) return decision(stand, ActionType.Shoot, shot.targetId);
  const swarm = v2SwarmFrom(ctx, special, stand);
  if (swarm) return swarm;
  if (onScoringTile(ctx) && shouldHoldScoringTile(ctx)) return hold(ctx);
  const reach = shotWithinReach(ctx, false);
  if (reach.found) return decision(reach.dest, ActionType.Shoot, reach.target);
  return approachOrSeekTileImpl(ctx, enemy.pos, true);
}

function v2Support(ctx: Ctx, special: number, healRange: number): Decision {
  const storm = v2StormFrom(ctx, special, ctx.pos);
  if (storm) return storm;
  const shot = bestEnemyWithin(ctx, ctx.pos, ctx.attrs.range, true);
  if (shot.found) return decision(ctx.pos, ActionType.Shoot, shot.targetId);
  return healWithReach(ctx, healRange, ActionType.FactionAbility) ?? decideSupportFallback(ctx);
}

function v2Turtle(ctx: Ctx, special: number): Decision {
  const storm = v2StormFrom(ctx, special, ctx.pos);
  if (storm) return storm;
  if (!bestEnemyWithin(ctx, ctx.pos, ctx.attrs.range, true).found) {
    const swarm = v2SwarmFrom(ctx, special, ctx.pos);
    if (swarm) return swarm;
  }
  return decideTurtle(ctx);
}

function v2Runner(ctx: Ctx, special: number): Decision {
  const holder = nearestEnemyOnTile(ctx);
  if (!holder.found) return v2Brawl(ctx, special, true);
  const dest = withinRangeOf(ctx, holder.pos, ctx.attrs.range);
  const storm = v2StormFrom(ctx, special, dest);
  if (storm) return storm;
  const shot = holderFirstWithin(ctx, dest);
  if (shot.found) return decision(dest, ActionType.Shoot, shot.targetId);
  return v2SwarmFrom(ctx, special, dest) ?? decision(dest, ActionType.Pass, 0);
}

function v2Hunter(ctx: Ctx, special: number): Decision {
  const quarry = huntTarget(ctx);
  if (!quarry.found) return idleOrSeekTile(ctx);
  const dest = withinRangeOf(ctx, quarry.pos, ctx.attrs.range);
  const storm = v2StormFrom(ctx, special, dest);
  if (storm) return storm;
  if (canShoot(ctx, dest, quarry.pos)) return decision(dest, ActionType.Shoot, quarry.id);
  return v2FightFrom(ctx, special, dest);
}

function v2Tree(ctx: Ctx, archetype: Archetype, special: number, healRange: number): Decision {
  switch (archetype) {
    case Archetype.Support:
      return v2Support(ctx, special, healRange);
    case Archetype.Turtle:
      return v2Turtle(ctx, special);
    case Archetype.Runner:
      return v2Runner(ctx, special);
    case Archetype.Hunter:
      return v2Hunter(ctx, special);
    case Archetype.Sniper:
      return v2FireSupport(ctx, special);
    default:
      return v2Brawl(ctx, special, archetype !== Archetype.Aggressor);
  }
}

function v2ClaimOrFight(ctx: Ctx, archetype: Archetype, special: number, healRange: number): Decision {
  const { stand, objective } = archetype === Archetype.Hunter ? { stand: ctx.pos, objective: false } : claimScoringTile(ctx);
  if (objective) {
    return healDisabledFrom(ctx, stand, healRange, ActionType.FactionAbility) ?? v2FightFrom(ctx, special, stand);
  }
  return healDisabledWithReach(ctx, healRange, ActionType.FactionAbility) ?? v2Tree(ctx, archetype, special, healRange);
}

function v2RepairFrom(ctx: Ctx, d: Decision, healRange: number): Decision {
  return healAnyFrom(ctx, { row: d.row, col: d.col }, healRange, ActionType.FactionAbility) ?? d;
}

function decideVariant2(ctx: Ctx, archetype: Archetype, special: number): Decision {
  const healRange = getFactionAbilityConfigWeb2(2).range;
  const onTileHeal = healOnScoringTile(ctx, healRange, ActionType.FactionAbility);
  if (onTileHeal && healIsUrgent(ctx, onTileHeal.targetShipId)) return onTileHeal;
  const e = lowHpEvade(ctx);
  if (e) return e.actionType === ActionType.Pass ? v2RepairFrom(ctx, e, healRange) : e;
  const d = v2ClaimOrFight(ctx, archetype, special, healRange);
  if (onTileHeal && (d.actionType === ActionType.Pass || isDisabled(ctx, d.targetShipId))) return onTileHeal;
  if (d.actionType !== ActionType.Pass) return d;
  return v2RepairFrom(ctx, d, healRange);
}

// ============================================================================

function gridBitmap(grid: boolean[][] | undefined): bigint {
  let m = 0n;
  if (!grid) return m;
  for (let r = 0; r < GRID_HEIGHT; r++) {
    for (let c = 0; c < GRID_WIDTH; c++) if (grid[r]?.[c]) m |= 1n << BigInt(r * GRID_WIDTH + c);
  }
  return m;
}

/**
 * The game's active ships as Game.getAIBoard lists them: creator side, then
 * joiner side, each in active-list order, each on the board.
 */
function buildView(g: Web2GameDataView): ViewShip[] {
  const attrs = new Map(g.shipIds.map((id, i) => [id, g.shipAttributes[i]!]));
  const positions = new Map(g.shipPositions.filter((p) => (p.status ?? 0) === 0).map((p) => [p.shipId, p]));
  const out: ViewShip[] = [];
  for (const id of [...g.creatorActiveShipIds, ...g.joinerActiveShipIds]) {
    const p = positions.get(id);
    const a = attrs.get(id);
    if (!p || !a) continue;
    out.push({ id, pos: { row: p.position.row, col: p.position.col }, isCreator: p.isCreator, a });
  }
  return out;
}

export interface DecideAIMoveParams {
  g: Web2GameDataView;
  /** Line-of-sight blocking terrain (Maps' blocked tiles). */
  blockedGrid: boolean[][];
  /** Movement-blocking terrain (Maps' impassable tiles). */
  impassableGrid?: boolean[][];
  /** The game's unclaimed scoring tiles, in map order (Maps.getGameScoringPositions). */
  scoringPositions: ScoringPosition[];
  shipId: number;
  archetype: Archetype;
  isCreatorSide: boolean;
  variant: number;
  /** Unused by the current contracts' AI; kept for its config. */
  mainWeapon: number;
  special: number;
}

/**
 * Decides one AI ship's move (IVariantAI.decide). A ship that isn't on the
 * board, or a decision the contract would revert on, comes back as a Pass
 * where it stands (null if it isn't on the board at all), as
 * SinglePlayerMatch._decideMove does. Callers still fall back to a Pass if
 * the move itself is rejected (see aiTurnWeb2.ts).
 */
export function decideAIMove(params: DecideAIMoveParams): AIDecision | null {
  const { g, shipId, archetype, isCreatorSide, variant, special } = params;
  const ships = buildView(g);
  const me = ships.find((s) => s.id === shipId);
  if (!me) return null;

  let occupied = 0n;
  let creatorLive = 0n;
  let joinerLive = 0n;
  for (const s of ships) {
    const bit = cellBit(s.pos);
    occupied |= bit;
    if (s.a.hullPoints > 0) {
      if (s.isCreator) creatorLive |= bit;
      else joinerLive |= bit;
    }
  }
  const ctx: Ctx = {
    ships,
    shipId,
    pos: me.pos,
    attrs: me.a,
    scoringPositions: params.scoringPositions,
    isCreatorSide,
    occupied,
    enemyLive: isCreatorSide ? joinerLive : creatorLive,
    ownLive: isCreatorSide ? creatorLive : joinerLive,
    selfBit: cellBit(me.pos),
    impassable: gridBitmap(params.impassableGrid),
    blocked: gridBitmap(params.blockedGrid),
  };

  let d: Decision;
  try {
    d = variant === 2 ? decideVariant2(ctx, archetype, special) : decideVariant1(ctx, archetype, special);
  } catch (err) {
    if (!(err instanceof AIRevert)) throw err;
    d = hold(ctx);
  }
  return {
    shipId,
    ...d,
    // Game dispatches a Special by the ship's equipped slot.
    specialType: d.actionType === ActionType.Special ? special : 0,
  };
}

/**
 * The next AI ship to move, as AIBehavior.turnState / _pickShip picks it:
 * an unmoved live ship of the AI's side that can destroy a live enemy with
 * one shot from where it stands (Manhattan range, line of sight not
 * checked), then one with a live enemy in range, then the rest; Supports
 * last. Ties go to the first in the active list. Null when none is left.
 */
export function pickNextAIShip(
  g: Web2GameDataView,
  isSupport: (shipId: number) => boolean,
  isCreatorSide = false,
): number | null {
  const ships = buildView(g);
  const moved = new Set(isCreatorSide ? g.creatorMovedShipIds : g.joinerMovedShipIds);
  const enemies = ships.filter((s) => s.isCreator !== isCreatorSide && s.a.hullPoints > 0);
  let best = 0;
  let id: number | null = null;
  for (const s of ships) {
    if (s.a.hullPoints === 0 || s.isCreator !== isCreatorSide || moved.has(s.id)) continue;
    const inRange = enemies.filter((e) => manhattan(e.pos, s.pos) <= s.a.range);
    let rank =
      inRange.length === 0
        ? 2
        : inRange.some((e) => shotDamage(s.a.gunDamage, e.a.damageReduction) >= e.a.hullPoints)
          ? 4
          : 3;
    if (rank <= best) continue;
    if (isSupport(s.id)) rank = 1;
    if (rank <= best) continue;
    best = rank;
    id = s.id;
    if (rank === 4) break;
  }
  return id;
}
