"use client";

import React, { useCallback, useMemo } from "react";
import { useReadContracts } from "wagmi";
import { baseSepolia } from "viem/chains";
import type { Abi } from "viem";
import { CONTRACT_ABIS, CONTRACT_ADDRESSES_BY_CHAIN_ID, ZERO_ADDRESS } from "../../config/contracts";
import { SINGLE_PLAYER_MATCH_ADDRESS } from "../../hooks/useSinglePlayerMatch";
import { ROGUELIKE_MATCH_ADDRESS } from "../../hooks/useRoguelikeMatch";
import { useGetGame } from "../../hooks/useGameContract";
import type { GameDataView } from "../../types/types";
import { normalizeGameDataView } from "../../utils/normalizeGameDataView";
import { setUrlParams, useUrlParam } from "../../utils/urlState";
import GameDisplay from "../GameDisplay";
import { AllGamesBrowser } from "./AllGamesBrowser";
import {
  ALL_GAMES_PAGE_SIZE,
  allGamesKindFromParam,
  allGamesPageFromParam,
  type AllGamesKind,
  type AllGamesRow,
} from "../../utils/allGames";

// Ops Console › Games, web3. Game has no list of every game, but its ids
// come in three dense ranges, each counted onchain:
//   skirmish    the lobby id, 1..Lobbies.lobbyCount (a lobby that never
//               started a game has none: its read fails and it's skipped)
//   campaign    NODE_MATCH_ID_OFFSET + engineIndex * 2^64 + 1..nodeMatchCount
//   operations  ROGUELIKE_GAME_ID_OFFSET + engineIndex * 2^64 + 1..matchCount
// So a page is a run of ids, newest first, read in two multicalls: each
// id's engine (GameEngineRegistry), then getGame on it.

const CHAIN_ID = baseSepolia.id;
const ADDRESSES = CONTRACT_ADDRESSES_BY_CHAIN_ID[CHAIN_ID] as Record<string, `0x${string}` | undefined>;
const GAME_ADDRESS = (ADDRESSES.GAME ?? ZERO_ADDRESS) as `0x${string}`;
const LOBBIES_ADDRESS = (ADDRESSES.LOBBIES ?? ZERO_ADDRESS) as `0x${string}`;
const REGISTRY_ADDRESS = (ADDRESSES.GAME_ENGINE_REGISTRY ?? ZERO_ADDRESS) as `0x${string}`;
const SPM_ADDRESS = SINGLE_PLAYER_MATCH_ADDRESS as `0x${string}`;
const RM_ADDRESS = ROGUELIKE_MATCH_ADDRESS as `0x${string}`;

const GAME_ABI = CONTRACT_ABIS.GAME as Abi;
const LOBBIES_ABI = CONTRACT_ABIS.LOBBIES as Abi;
const REGISTRY_ABI = CONTRACT_ABIS.GAME_ENGINE_REGISTRY as Abi;
const SPM_ABI = CONTRACT_ABIS.SINGLE_PLAYER_MATCH as Abi;
const RM_ABI = CONTRACT_ABIS.ROGUELIKE_MATCH as Abi;

const ENGINE_ID_BLOCK_SIZE = 2n ** 64n;
const TIE_ADDRESS = "0x0000000000000000000000000000000000000001";
const STALE_MS = 15_000;

const COUNT_CONTRACTS = [
  { address: LOBBIES_ADDRESS, abi: LOBBIES_ABI, chainId: CHAIN_ID, functionName: "lobbyCount" },
  { address: SPM_ADDRESS, abi: SPM_ABI, chainId: CHAIN_ID, functionName: "nodeMatchCount" },
  { address: SPM_ADDRESS, abi: SPM_ABI, chainId: CHAIN_ID, functionName: "engineIndex" },
  { address: SPM_ADDRESS, abi: SPM_ABI, chainId: CHAIN_ID, functionName: "NODE_MATCH_ID_OFFSET" },
  { address: RM_ADDRESS, abi: RM_ABI, chainId: CHAIN_ID, functionName: "matchCount" },
  { address: RM_ADDRESS, abi: RM_ABI, chainId: CHAIN_ID, functionName: "engineIndex" },
  { address: RM_ADDRESS, abi: RM_ABI, chainId: CHAIN_ID, functionName: "ROGUELIKE_GAME_ID_OFFSET" },
] as const;

interface IdRange {
  /** The id before the first game (games are base+1..base+count). */
  base: bigint;
  count: bigint;
}

function shortAddress(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function toRow(game: GameDataView, kind: AllGamesKind): AllGamesRow {
  const { metadata, turnState } = game;
  const isAi = kind !== "skirmish" && metadata.joiner.toLowerCase() === metadata.orchestrator?.toLowerCase();
  const finished = metadata.winner !== ZERO_ADDRESS;
  const winner = !finished
    ? null
    : metadata.winner === TIE_ADDRESS
      ? "draw"
      : metadata.winner.toLowerCase() === metadata.creator.toLowerCase()
        ? "creator"
        : metadata.winner.toLowerCase() === metadata.joiner.toLowerCase()
          ? "joiner"
          : null;
  const turn = turnState.currentTurn?.toLowerCase();
  return {
    gameId: metadata.gameId.toString(),
    creatorLabel: shortAddress(metadata.creator),
    joinerLabel: isAi ? "AI" : shortAddress(metadata.joiner),
    creatorId: metadata.creator,
    joinerId: metadata.joiner,
    creatorScore: Number(game.creatorScore),
    joinerScore: Number(game.joinerScore),
    maxScore: Number(game.maxScore),
    round: Number(turnState.currentRound),
    finished,
    winner,
    currentTurn: finished
      ? null
      : turn === metadata.creator.toLowerCase()
        ? "creator"
        : turn === metadata.joiner.toLowerCase()
          ? "joiner"
          : null,
    startedAtMs: Number(metadata.startedAt) * 1000,
  };
}

/** A game opened from the list (or by id): read-only, like the spectator page. */
function AllGamesDetail({ gameId, startInReplay }: { gameId: string; startInReplay: boolean }) {
  const id = Number(gameId);
  const { data, isLoading, error } = useGetGame(Number.isSafeInteger(id) ? id : 0);
  const game = data as GameDataView | undefined;
  const back = useCallback(() => setUrlParams({ game: null, replay: null }, { back: true }), []);

  if (!game) {
    return (
      <div className="space-y-3 p-4 font-mono text-sm">
        <div className={isLoading ? "text-text-secondary" : "text-warning-red"}>
          {isLoading ? `Loading game ${gameId}…` : `Couldn't load game ${gameId}${error ? "" : " (no such game)"}.`}
        </div>
        <button type="button" onClick={back} className="border border-solid border-cyan px-3 py-1.5 text-xs uppercase text-cyan">
          Back to games
        </button>
      </div>
    );
  }
  return <GameDisplay key={gameId} game={game} onBack={back} readOnly startInReplay={startInReplay} />;
}

export default function AllGames() {
  const kind = allGamesKindFromParam(useUrlParam("kind"));
  const page = allGamesPageFromParam(useUrlParam("page"));
  const openGameId = useUrlParam("game");
  const startInReplay = useUrlParam("replay") === "1";

  const counts = useReadContracts({
    contracts: COUNT_CONTRACTS,
    query: { staleTime: STALE_MS, refetchOnWindowFocus: false, enabled: !openGameId },
  });

  const range: IdRange | null = useMemo(() => {
    const r = counts.data;
    if (!r) return null;
    const value = (i: number) => (r[i]?.status === "success" ? (r[i].result as bigint) : null);
    if (kind === "skirmish") {
      const count = value(0);
      return count == null ? null : { base: 0n, count };
    }
    const [countIdx, engineIdx, offsetIdx] = kind === "campaign" ? [1, 2, 3] : [4, 5, 6];
    const count = value(countIdx);
    const engineIndex = value(engineIdx);
    const offset = value(offsetIdx);
    if (count == null || engineIndex == null || offset == null) return null;
    return { base: offset + engineIndex * ENGINE_ID_BLOCK_SIZE, count };
  }, [counts.data, kind]);

  const total = range ? Number(range.count) : 0;
  const pageCount = Math.ceil(total / ALL_GAMES_PAGE_SIZE);

  // Newest first: page 0 is the last PAGE_SIZE ids.
  const pageIds = useMemo(() => {
    if (!range) return [];
    const ids: bigint[] = [];
    const top = range.count - BigInt(page * ALL_GAMES_PAGE_SIZE);
    for (let n = top; n >= 1n && n > top - BigInt(ALL_GAMES_PAGE_SIZE); n--) ids.push(range.base + n);
    return ids;
  }, [range, page]);

  const engineReads = useMemo(
    () =>
      REGISTRY_ADDRESS === ZERO_ADDRESS
        ? []
        : pageIds.map((id) => ({
            address: REGISTRY_ADDRESS,
            abi: REGISTRY_ABI,
            chainId: CHAIN_ID,
            functionName: "engineOfGame" as const,
            args: [id] as const,
          })),
    [pageIds],
  );
  const engines = useReadContracts({
    contracts: engineReads,
    query: { enabled: engineReads.length > 0, staleTime: Infinity, refetchOnWindowFocus: false },
  });
  const enginesReady = REGISTRY_ADDRESS === ZERO_ADDRESS || engines.data != null;

  const gameReads = useMemo(() => {
    if (!enginesReady) return [];
    return pageIds.map((id, i) => {
      const r = engines.data?.[i];
      const engine = r?.status === "success" && r.result !== ZERO_ADDRESS ? (r.result as `0x${string}`) : GAME_ADDRESS;
      return {
        address: engine,
        abi: GAME_ABI,
        chainId: CHAIN_ID,
        functionName: "getGame" as const,
        args: [id] as const,
      };
    });
  }, [pageIds, engines.data, enginesReady]);
  const games = useReadContracts({
    contracts: gameReads,
    query: { enabled: gameReads.length > 0 && !openGameId, staleTime: STALE_MS, refetchOnWindowFocus: false },
  });

  const rows = useMemo(
    () =>
      (games.data ?? [])
        .filter((r) => r.status === "success")
        .map((r) => toRow(normalizeGameDataView(r.result as GameDataView), kind)),
    [games.data, kind],
  );

  const refetchCounts = counts.refetch;
  const refetchGames = games.refetch;
  const refresh = useCallback(() => {
    void refetchCounts();
    void refetchGames();
  }, [refetchCounts, refetchGames]);

  if (openGameId) return <AllGamesDetail gameId={openGameId} startInReplay={startInReplay} />;

  const error = counts.error
    ? "Couldn't read the game counts."
    : games.error
      ? "Couldn't read this page of games."
      : null;

  return (
    <AllGamesBrowser
      kind={kind}
      onKindChange={(k) => setUrlParams({ kind: k, page: null })}
      page={page}
      pageCount={pageCount}
      onPageChange={(p) => setUrlParams({ page: p > 0 ? p + 1 : null })}
      totalLabel={kind === "skirmish" ? `${total} lobbies` : `${total} games`}
      note={
        kind === "skirmish"
          ? "Skirmish games share the lobby's id. A lobby that never started a game is left out, so a page can be short."
          : undefined
      }
      rows={rows}
      isLoading={counts.isLoading || (pageIds.length > 0 && (!enginesReady || games.isLoading))}
      error={error}
      onRefresh={refresh}
      onOpen={(gameId, replay) => setUrlParams({ game: gameId, replay: replay ? "1" : null })}
    />
  );
}
