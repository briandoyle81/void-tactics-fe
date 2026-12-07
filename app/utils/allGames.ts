// Ops Console › Games (app/components/allGames/): the row every game list
// builds (web3 from the chain, web2 in GET /api/admin/games), number-native,
// and the URL params' parsing. Pure, so the API route can share it.

export type AllGamesKind = "skirmish" | "campaign" | "operations";

export const ALL_GAMES_KINDS: readonly { kind: AllGamesKind; label: string }[] = [
  { kind: "skirmish", label: "Skirmish" },
  { kind: "campaign", label: "Campaign" },
  { kind: "operations", label: "Operations" },
];

export const ALL_GAMES_PAGE_SIZE = 20;

export function allGamesKindFromParam(value: string | null): AllGamesKind {
  return ALL_GAMES_KINDS.some((k) => k.kind === value) ? (value as AllGamesKind) : "skirmish";
}

/** The URL's 1-based `page`, as a 0-based page index. */
export function allGamesPageFromParam(value: string | null): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n - 1 : 0;
}

export type AllGamesSide = "creator" | "joiner";

export interface AllGamesRow {
  /** A string so web3's large PvE ids stay exact. */
  gameId: string;
  creatorLabel: string;
  joinerLabel: string;
  /** Full address / user id, shown on hover. */
  creatorId: string;
  joinerId: string;
  creatorScore: number;
  joinerScore: number;
  maxScore: number;
  round: number;
  finished: boolean;
  /** null when finished with no winner recorded (e.g. abandoned). */
  winner: AllGamesSide | "draw" | null;
  /** Whose turn it is, while in progress. */
  currentTurn: AllGamesSide | null;
  /** Unix ms. */
  startedAtMs: number;
  /** Extra detail for the mode line, e.g. "vs AI · veteran". */
  detail?: string;
}

/** A page of GET /api/admin/games (web2). */
export interface AdminGamesPage {
  /** Games of the requested kind. */
  total: number;
  rows: AllGamesRow[];
}
