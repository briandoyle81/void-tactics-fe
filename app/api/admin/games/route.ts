import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { requireWeb2Admin } from "@/app/lib/auth";
import { AI_USER_ID } from "@/app/config/aiUser";
import { WEB2_TIE_SENTINEL, type Web2GameDataView } from "@/app/types/web2Game";
import {
  ALL_GAMES_PAGE_SIZE,
  allGamesKindFromParam,
  allGamesPageFromParam,
  type AdminGamesPage,
  type AllGamesKind,
  type AllGamesRow,
} from "@/app/utils/allGames";

// A game's kind comes from its lobby: a Campaign mission or an Operations
// (roguelike) node, else a skirmish (PvP or a plain vs-AI game).
function kindWhere(kind: AllGamesKind) {
  switch (kind) {
    case "campaign":
      return { lobby: { campaignNodeId: { not: null } } };
    case "operations":
      return { lobby: { roguelikeRunId: { not: null } } };
    case "skirmish":
      return { lobby: { campaignNodeId: null, roguelikeRunId: null } };
  }
}

function userLabel(user: { id: string; username: string | null; email: string }): string {
  if (user.id === AI_USER_ID) return "AI";
  return user.username || user.email.split("@")[0] || `Player #${user.id.slice(0, 8)}`;
}

// GET /api/admin/games?kind=skirmish&page=1 — every player's games, newest
// first, a page at a time (Ops Console › Games). Web2 admins only; the
// rows are summaries, so the full state JSON stays on the server.
export async function GET(req: NextRequest) {
  const { error } = await requireWeb2Admin();
  if (error) return error;

  const kind = allGamesKindFromParam(req.nextUrl.searchParams.get("kind"));
  const page = allGamesPageFromParam(req.nextUrl.searchParams.get("page"));
  const where = kindWhere(kind);

  const userSelect = { select: { id: true, username: true, email: true } } as const;
  const [total, games] = await Promise.all([
    prisma.game.count({ where }),
    prisma.game.findMany({
      where,
      orderBy: { id: "desc" },
      skip: page * ALL_GAMES_PAGE_SIZE,
      take: ALL_GAMES_PAGE_SIZE,
      include: {
        player1: userSelect,
        player2: userSelect,
        lobby: { select: { isAiGame: true, aiDifficulty: true, mapId: true } },
      },
    }),
  ]);

  const rows: AllGamesRow[] = games.map((g) => {
    const state = g.state as unknown as Web2GameDataView;
    const finished = g.phase !== "ACTIVE";
    const winnerId = g.winnerId ?? (state.metadata?.winner || null);
    const winner =
      !finished || !winnerId
        ? null
        : winnerId === WEB2_TIE_SENTINEL
          ? "draw"
          : winnerId === g.player1Id
            ? "creator"
            : winnerId === g.player2Id
              ? "joiner"
              : null;
    const mapId = state.mapId ?? g.lobby.mapId;
    const detail = [
      g.lobby.isAiGame && kind === "skirmish" ? `vs AI${g.lobby.aiDifficulty ? ` · ${g.lobby.aiDifficulty}` : ""}` : null,
      mapId ? `Map ${mapId}` : null,
      g.phase === "TIMED_OUT" ? "Timed out" : g.phase === "ABANDONED" ? "Abandoned" : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      gameId: String(g.id),
      creatorLabel: userLabel(g.player1),
      joinerLabel: userLabel(g.player2),
      creatorId: g.player1Id,
      joinerId: g.player2Id,
      creatorScore: state.creatorScore ?? 0,
      joinerScore: state.joinerScore ?? 0,
      maxScore: state.maxScore ?? 0,
      round: g.currentRound,
      finished,
      winner,
      currentTurn: finished ? null : g.currentTurn === g.player1Id ? "creator" : g.currentTurn === g.player2Id ? "joiner" : null,
      startedAtMs: g.createdAt.getTime(),
      detail: detail || undefined,
    };
  });

  return NextResponse.json({ total, rows } satisfies AdminGamesPage);
}
