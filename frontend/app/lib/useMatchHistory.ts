"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { getBackendUrl } from "./api";
import { apiRequest } from "./useResource";
import {
  isLoadMoreMatchesResponse,
  type HistoryResponse,
  type LoadMoreMatchesResponse,
  type MatchRole,
} from "./matches";

type HistoryFilters = {
  page: number;
  limit: number;
  result: "all" | "win" | "loss";
  queue: "all" | "solo" | "flex" | "normal" | "aram";
  role: MatchRole | "all";
};

type HistoryState = {
  key: string;
  data: HistoryResponse | null;
  loading: boolean;
  error: string | null;
};

type MoreState = {
  loading: boolean;
  error: string | null;
  result: LoadMoreMatchesResponse | null;
};

type ApiFailure = Error & { status?: number; partial?: unknown };

async function requestMoreMatches(): Promise<LoadMoreMatchesResponse> {
  const response = await fetch(`${getBackendUrl()}/riot/matches/load-more`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: 20 }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const failure = new Error(
      payload?.error ?? "No pudimos cargar más partidas. Intenta de nuevo.",
    ) as ApiFailure;
    failure.status = response.status;
    failure.partial = isLoadMoreMatchesResponse(payload)
      ? payload
      : payload?.partial;
    throw failure;
  }
  if (!isLoadMoreMatchesResponse(payload)) {
    throw new Error("El servidor devolvió un resumen de importación inválido.");
  }
  return payload;
}

function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "No pudimos cargar el historial. Intenta de nuevo.";
}

function historyPath(filters: HistoryFilters) {
  const params = new URLSearchParams({
    page: String(filters.page),
    limit: String(filters.limit),
    result: filters.result,
    queue: filters.queue,
    role: filters.role,
  });
  return `/riot/matches?${params.toString()}`;
}

export function useMatchHistory(filters: HistoryFilters) {
  const router = useRouter();
  const key = historyPath(filters);
  const [state, setState] = useState<HistoryState>({
    key,
    data: null,
    loading: true,
    error: null,
  });
  const [revision, setRevision] = useState(0);
  const [more, setMore] = useState<MoreState>({
    loading: false,
    error: null,
    result: null,
  });
  const generation = useRef(0);
  const loadingMore = useRef(false);

  useEffect(() => {
    const requestGeneration = ++generation.current;
    const controller = new AbortController();
    setState((previous) => ({
      key,
      data: previous.key === key ? previous.data : null,
      loading: true,
      error: null,
    }));

    apiRequest<HistoryResponse>(key, { signal: controller.signal }).then(
      (data) => {
        if (
          controller.signal.aborted || generation.current !== requestGeneration
        ) return;
        setState({ key, data, loading: false, error: null });
      },
    ).catch((cause: ApiFailure) => {
      if (
        controller.signal.aborted || generation.current !== requestGeneration
      ) return;
      if (cause.status === 401) {
        router.replace("/login");
        return;
      }
      setState((previous) => ({
        key,
        data: previous.key === key ? previous.data : null,
        loading: false,
        error: errorMessage(cause),
      }));
    });

    return () => controller.abort();
  }, [key, revision, router]);

  const refresh = useCallback(() => {
    setRevision((value) => value + 1);
  }, []);

  const loadMore = useCallback(async () => {
    if (loadingMore.current) return null;
    loadingMore.current = true;
    setMore({ loading: true, error: null, result: null });
    try {
      const result = await requestMoreMatches();
      setMore({ loading: false, error: null, result });
      refresh();
      return result;
    } catch (cause) {
      const failure = cause as ApiFailure;
      if (failure.status === 401) {
        router.replace("/login");
      }
      const partial = isLoadMoreMatchesResponse(failure.partial)
        ? failure.partial
        : null;
      setMore({
        loading: false,
        error: errorMessage(cause),
        result: partial,
      });
      if (partial?.loaded || partial?.partial) refresh();
      return partial;
    } finally {
      loadingMore.current = false;
    }
  }, [refresh, router]);

  const current = state.key === key ? state : null;
  return {
    data: current?.data ?? null,
    loading: current?.loading ?? true,
    error: current?.error ?? null,
    refresh,
    loadMore,
    loadingMore: more.loading,
    loadMoreError: more.error,
    loadMoreResult: more.result,
  };
}
