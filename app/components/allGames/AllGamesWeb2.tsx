"use client";

import React, { useCallback } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { apiFetch } from "../../lib/apiFetch";
import { useGetGame } from "../../hooks/useGamesWeb2";
import { setUrlParams, useUrlParam } from "../../utils/urlState";
import {
  ALL_GAMES_PAGE_SIZE,
  allGamesKindFromParam,
  allGamesPageFromParam,
  type AdminGamesPage,
} from "../../utils/allGames";
import GameDisplayWeb2 from "../GameDisplayWeb2";
import { AllGamesBrowser } from "./AllGamesBrowser";

// Ops Console › Games, web2: pages of GET /api/admin/games. Opening a game
// reads it through the player routes, which let web2 admins see any game.

function AllGamesDetailWeb2({ gameId, startInReplay }: { gameId: string; startInReplay: boolean }) {
  const id = Number(gameId);
  const { data: game, isLoading } = useGetGame(Number.isSafeInteger(id) ? id : 0);
  const back = useCallback(() => setUrlParams({ game: null, replay: null }, { back: true }), []);

  if (!game) {
    return (
      <div className="space-y-3 p-4 font-mono text-sm">
        <div className={isLoading ? "text-text-secondary" : "text-warning-red"}>
          {isLoading ? `Loading game ${gameId}…` : `Couldn't load game ${gameId}.`}
        </div>
        <button type="button" onClick={back} className="border border-solid border-cyan px-3 py-1.5 text-xs uppercase text-cyan">
          Back to games
        </button>
      </div>
    );
  }
  return <GameDisplayWeb2 key={gameId} game={game} onBack={back} readOnly startInReplay={startInReplay} />;
}

export default function AllGamesWeb2() {
  const kind = allGamesKindFromParam(useUrlParam("kind"));
  const page = allGamesPageFromParam(useUrlParam("page"));
  const openGameId = useUrlParam("game");
  const startInReplay = useUrlParam("replay") === "1";

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["adminGamesWeb2", kind, page],
    queryFn: () => apiFetch<AdminGamesPage>(`/api/admin/games?kind=${kind}&page=${page + 1}`),
    enabled: !openGameId,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
  });

  if (openGameId) return <AllGamesDetailWeb2 gameId={openGameId} startInReplay={startInReplay} />;

  const total = data?.total ?? 0;
  return (
    <AllGamesBrowser
      kind={kind}
      onKindChange={(k) => setUrlParams({ kind: k, page: null })}
      page={page}
      pageCount={Math.ceil(total / ALL_GAMES_PAGE_SIZE)}
      onPageChange={(p) => setUrlParams({ page: p > 0 ? p + 1 : null })}
      totalLabel={`${total} games`}
      rows={data?.rows ?? []}
      isLoading={isLoading}
      error={error ? "Couldn't load games." : null}
      onRefresh={() => void refetch()}
      onOpen={(gameId, replay) => setUrlParams({ game: gameId, replay: replay ? "1" : null })}
    />
  );
}
