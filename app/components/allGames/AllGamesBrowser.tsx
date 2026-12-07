"use client";

import React, { useState } from "react";
import { ALL_GAMES_KINDS, type AllGamesKind, type AllGamesRow, type AllGamesSide } from "../../utils/allGames";

// Ops Console › Games: every game, of every player, a page at a time,
// newest first. Shared by AllGames.tsx (web3: read from the chain) and
// AllGamesWeb2.tsx (web2: /api/admin/games); each builds number-native rows.

const DISPLAY_FONT = { fontFamily: "var(--font-rajdhani), 'Arial Black', sans-serif" } as const;
const MONO_FONT = { fontFamily: "var(--font-jetbrains-mono), 'Courier New', monospace" } as const;

function sideLabel(row: AllGamesRow, side: AllGamesSide): string {
  return side === "creator" ? row.creatorLabel : row.joinerLabel;
}

function StatusCell({ row }: { row: AllGamesRow }) {
  if (!row.finished) {
    return (
      <span className="text-amber">
        Round {row.round}
        {row.currentTurn && (
          <span className="text-text-secondary"> · {sideLabel(row, row.currentTurn)} to move</span>
        )}
      </span>
    );
  }
  if (row.winner === "draw") return <span className="font-bold uppercase text-purple">Draw</span>;
  if (row.winner) {
    return (
      <span>
        <span className="font-bold uppercase text-phosphor-green">Won</span>
        <span className="text-text-secondary"> · {sideLabel(row, row.winner)}</span>
      </span>
    );
  }
  return <span className="uppercase text-text-muted">Ended</span>;
}

function GameRow({ row, onOpen }: { row: AllGamesRow; onOpen: (gameId: string, replay: boolean) => void }) {
  return (
    <li
      className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 border border-l-4 border-solid bg-black/30 px-3 py-3 md:grid-cols-[6rem_minmax(0,1fr)_7rem_minmax(0,14rem)_auto]"
      style={{
        borderColor: "var(--color-gunmetal)",
        borderLeftColor: row.finished ? "var(--color-gunmetal)" : "var(--color-amber)",
      }}
    >
      <div className="order-1 text-sm font-bold text-cyan md:order-none" style={MONO_FONT}>
        #{row.gameId}
      </div>
      <div className="order-3 col-span-2 min-w-0 md:order-none md:col-span-1">
        <div className="truncate text-base font-bold uppercase tracking-wider text-text-primary" style={DISPLAY_FONT}>
          <span title={row.creatorId}>{row.creatorLabel}</span>
          <span className="text-text-muted"> vs </span>
          <span title={row.joinerId}>{row.joinerLabel}</span>
        </div>
        <div className="truncate text-[11px] uppercase tracking-wider text-text-muted" style={MONO_FONT}>
          {new Date(row.startedAtMs).toLocaleString()}
          {row.detail ? ` · ${row.detail}` : ""}
        </div>
      </div>
      <div className="order-4 text-sm md:order-none" style={MONO_FONT}>
        <span className="font-bold text-cyan">{row.creatorScore}</span>
        <span className="text-text-muted"> – </span>
        <span className="font-bold text-warning-red">{row.joinerScore}</span>
        <span className="text-text-muted"> / {row.maxScore}</span>
      </div>
      <div className="order-5 truncate text-xs md:order-none" style={MONO_FONT}>
        <StatusCell row={row} />
      </div>
      <div className="order-2 flex justify-end gap-2 md:order-none">
        {row.finished && (
          <button
            type="button"
            onClick={() => onOpen(row.gameId, true)}
            className="border border-solid border-cyan px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-cyan hover:bg-cyan/10"
            style={DISPLAY_FONT}
          >
            Replay
          </button>
        )}
        <button
          type="button"
          onClick={() => onOpen(row.gameId, false)}
          className="border-2 border-solid border-gunmetal px-4 py-1.5 text-sm font-bold uppercase tracking-wider text-text-secondary transition-colors duration-150 hover:border-cyan hover:text-cyan"
          style={DISPLAY_FONT}
        >
          View
        </button>
      </div>
    </li>
  );
}

function PagerButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="border border-solid border-gunmetal px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-text-secondary hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-gunmetal disabled:hover:text-text-secondary"
      style={DISPLAY_FONT}
    >
      {label}
    </button>
  );
}

interface AllGamesBrowserProps {
  kind: AllGamesKind;
  onKindChange: (kind: AllGamesKind) => void;
  /** 0-based, newest first. */
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  /** Games of this kind (web3 skirmish: lobbies, some never started). */
  totalLabel: string;
  /** A note under the list, e.g. why a page can be short. */
  note?: string;
  rows: AllGamesRow[];
  isLoading: boolean;
  error?: string | null;
  onRefresh: () => void;
  onOpen: (gameId: string, replay: boolean) => void;
}

export function AllGamesBrowser({
  kind,
  onKindChange,
  page,
  pageCount,
  onPageChange,
  totalLabel,
  note,
  rows,
  isLoading,
  error,
  onRefresh,
  onOpen,
}: AllGamesBrowserProps) {
  const [jumpId, setJumpId] = useState("");
  const jumpValid = /^\d+$/.test(jumpId.trim()) && jumpId.trim() !== "0";

  return (
    <div className="w-full space-y-4 p-3 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Game type">
          {ALL_GAMES_KINDS.map(({ kind: k, label }) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={k === kind}
              onClick={() => onKindChange(k)}
              className={`border-2 border-solid px-4 py-1.5 text-sm font-bold uppercase tracking-wider transition-colors duration-150 ${
                k === kind
                  ? "border-cyan bg-steel text-cyan"
                  : "border-gunmetal text-text-secondary hover:border-cyan hover:text-cyan"
              }`}
              style={DISPLAY_FONT}
            >
              {label}
            </button>
          ))}
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (jumpValid) onOpen(jumpId.trim(), false);
          }}
        >
          <input
            value={jumpId}
            onChange={(e) => setJumpId(e.target.value)}
            inputMode="numeric"
            placeholder="Game ID"
            aria-label="Game ID"
            className="w-40 border border-solid border-gunmetal bg-near-black px-2 py-1.5 text-sm text-text-primary"
            style={MONO_FONT}
          />
          <button
            type="submit"
            disabled={!jumpValid}
            className="border border-solid border-cyan px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-cyan hover:bg-cyan/10 disabled:cursor-not-allowed disabled:opacity-40"
            style={DISPLAY_FONT}
          >
            Open
          </button>
        </form>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-xs uppercase tracking-wider text-text-muted" style={MONO_FONT}>
        <span>{totalLabel}</span>
        <div className="flex items-center gap-2">
          <PagerButton label="Refresh" disabled={isLoading} onClick={onRefresh} />
          <PagerButton label="‹ Newer" disabled={page <= 0} onClick={() => onPageChange(page - 1)} />
          <span>
            Page {pageCount === 0 ? 0 : page + 1} of {pageCount}
          </span>
          <PagerButton label="Older ›" disabled={page >= pageCount - 1} onClick={() => onPageChange(page + 1)} />
        </div>
      </div>

      {isLoading ? (
        <div className="animate-pulse font-mono text-xs tracking-widest text-text-muted">Loading games…</div>
      ) : error ? (
        <div className="font-mono text-sm text-warning-red">{error}</div>
      ) : rows.length === 0 ? (
        <div className="font-mono text-sm text-text-muted">No games on this page.</div>
      ) : (
        <ul className="grid gap-2">
          {rows.map((row) => (
            <GameRow key={row.gameId} row={row} onOpen={onOpen} />
          ))}
        </ul>
      )}

      {note && <p className="font-mono text-[11px] text-text-muted">{note}</p>}
    </div>
  );
}
