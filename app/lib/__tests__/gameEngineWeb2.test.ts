import { describe, it, expect, vi } from "vitest";

vi.mock("../prisma", () => ({ prisma: {} }));

import { resolveGameAction, type ResolveActionParams } from "../gameEngineWeb2";
import { ActionType, type Attributes } from "../../types/types";
import { WEB2_TIE_SENTINEL, type Web2GameDataView } from "../../types/web2Game";

// The contract rules the web2 engine follows (Game.sol, SpecialEffectsLib),
// one case per difference the 2026-11-28 parity audit found (Steam
// Conversion TDD, section 3, D1-D8). Each case mirrors a Game.test.ts case
// in the contracts repo.

interface ShipSpec {
  id: number;
  creator: boolean;
  row: number;
  col: number;
  hp: number;
  max?: number;
  dmg?: number;
  range?: number;
  dr?: number;
  timer?: number;
  moved?: boolean;
}

const A = "creator";
const B = "joiner";

function game(ships: ShipSpec[], extra: Partial<Web2GameDataView> = {}): Web2GameDataView {
  const attrs = (s: ShipSpec): Attributes => ({
    version: 1,
    range: s.range ?? 3,
    gunDamage: s.dmg ?? 20,
    hullPoints: s.hp,
    maxHullPoints: s.max ?? 100,
    movement: 3,
    damageReduction: s.dr ?? 0,
    reactorCriticalTimer: s.timer ?? 0,
  });
  return {
    metadata: { gameId: 1, lobbyId: 1, creator: A, joiner: B, creatorFleetId: 1, joinerFleetId: 2, creatorGoesFirst: true, startedAt: 0, winner: "" },
    turnState: { currentTurn: A, turnTime: 300, turnStartTime: 0, currentRound: 1 },
    gridDimensions: { gridWidth: 17, gridHeight: 11 },
    mapId: 0,
    maxScore: 100,
    creatorScore: 0,
    joinerScore: 0,
    shipIds: ships.map((s) => s.id),
    shipAttributes: ships.map(attrs),
    shipPositions: ships.map((s) => ({ shipId: s.id, position: { row: s.row, col: s.col }, isCreator: s.creator, status: 0 })),
    creatorActiveShipIds: ships.filter((s) => s.creator).map((s) => s.id),
    joinerActiveShipIds: ships.filter((s) => !s.creator).map((s) => s.id),
    creatorMovedShipIds: ships.filter((s) => s.creator && s.moved).map((s) => s.id),
    joinerMovedShipIds: ships.filter((s) => !s.creator && s.moved).map((s) => s.id),
    ...extra,
  };
}

const params = (p: Partial<ResolveActionParams> = {}): ResolveActionParams => ({
  variant: 1,
  healCapPercent: 80,
  scoringTiles: [],
  now: 1,
  ...p,
});

const attr = (st: Web2GameDataView, id: number) => st.shipAttributes[st.shipIds.indexOf(id)]!;

describe("resolveGameAction (contract rules)", () => {
  it("Repair Drones heals up to the cap and leaves the reactor timer alone", () => {
    const st = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 60 },
      { id: 2, creator: true, row: 5, col: 7, hp: 10, timer: 2 },
      { id: 3, creator: false, row: 0, col: 16, hp: 50 },
    ]);
    const r = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Special, targetShipId: 2, specialType: 2 }, params());
    expect(attr(r.state, 2)).toMatchObject({ hullPoints: 50, reactorCriticalTimer: 2 });

    const capped = resolveGameAction(
      game([
        { id: 1, creator: true, row: 5, col: 5, hp: 60 },
        { id: 2, creator: true, row: 5, col: 7, hp: 70 },
        { id: 3, creator: false, row: 0, col: 16, hp: 50 },
      ]),
      { shipId: 1, row: 5, col: 5, actionType: ActionType.Special, targetShipId: 2, specialType: 2 },
      params({ healCapPercent: 80 }),
    );
    expect(attr(capped.state, 2).hullPoints).toBe(80);
  });

  it("a gun hit has no minimum: 100% damage reduction takes nothing", () => {
    const st = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 50, dmg: 20 },
      { id: 2, creator: false, row: 5, col: 6, hp: 50, dr: 100 },
    ]);
    const r = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Shoot, targetShipId: 2 }, params());
    expect(attr(r.state, 2).hullPoints).toBe(50);
  });

  it("one Electric Storm removing both sides' last ships is decided by score (a tie is a draw)", () => {
    const st = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 50, timer: 2 },
      { id: 2, creator: false, row: 5, col: 6, hp: 0, timer: 2 },
    ]);
    const r = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Special, targetShipId: 0, specialType: 1 }, params({ variant: 2 }));
    expect(r.ended).toBe(true);
    expect(r.winner).toBe(WEB2_TIE_SENTINEL);

    const ahead = resolveGameAction({ ...st, joinerScore: 3 }, { shipId: 1, row: 5, col: 5, actionType: ActionType.Special, targetShipId: 0, specialType: 1 }, params({ variant: 2 }));
    expect(ahead.winner).toBe(B);
  });

  it("a side down to disabled ships loses at the next removal, not before", () => {
    const st = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 50, dmg: 60 },
      { id: 4, creator: true, row: 0, col: 0, hp: 50 },
      { id: 2, creator: false, row: 5, col: 6, hp: 40 },
      { id: 3, creator: false, row: 10, col: 16, hp: 0, timer: 1 },
    ]);
    // Downing the joiner's last live ship removes nothing: the game goes on.
    const downed = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Shoot, targetShipId: 2 }, params());
    expect(downed.ended).toBe(false);

    // Shooting a wreck to removal checks the end: the joiner has no live ship.
    const st2 = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 50 },
      { id: 2, creator: false, row: 5, col: 6, hp: 0, timer: 2 },
      { id: 3, creator: false, row: 10, col: 16, hp: 0 },
    ]);
    const r = resolveGameAction(st2, { shipId: 1, row: 5, col: 5, actionType: ActionType.Shoot, targetShipId: 2 }, params());
    expect(r).toMatchObject({ ended: true, winner: A, destroyed: [2] });
  });

  it("credits a kill to the ship that downed the victim, whoever's move destroys it", () => {
    const st = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 50, dmg: 40 },
      { id: 2, creator: false, row: 10, col: 16, hp: 50, moved: true },
      { id: 3, creator: false, row: 5, col: 7, hp: 30, timer: 2, moved: true },
    ]);
    // The downing shot is the round's last move; the round-start tick destroys ship 3.
    const r = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Shoot, targetShipId: 3 }, params());
    expect(r.state.lastDamagers?.[3]).toBe(1);
    expect(r.destroyed).toEqual([3]);
    expect(r.state.turnState.currentRound).toBe(2);
  });

  it("friendly fire never takes the kill credit", () => {
    const st = game(
      [
        { id: 1, creator: true, row: 5, col: 5, hp: 50 },
        { id: 2, creator: true, row: 5, col: 6, hp: 10 },
        { id: 3, creator: false, row: 0, col: 16, hp: 50 },
      ],
      { lastDamagers: { 2: 3 } },
    );
    const r = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Special, targetShipId: 0, specialType: 3 }, params());
    expect(attr(r.state, 2).hullPoints).toBe(0);
    expect(r.state.lastDamagers?.[2]).toBe(3);
  });

  it("keeps the turn when the other side has no unmoved live ship", () => {
    const st = game([
      { id: 1, creator: true, row: 5, col: 5, hp: 50 },
      { id: 4, creator: true, row: 0, col: 0, hp: 50 },
      { id: 2, creator: false, row: 5, col: 7, hp: 50, moved: true },
      { id: 3, creator: false, row: 10, col: 16, hp: 0 },
    ]);
    const r = resolveGameAction(st, { shipId: 1, row: 5, col: 5, actionType: ActionType.Pass, targetShipId: 0 }, params());
    expect(r.state.turnState.currentTurn).toBe(A);
  });
});
