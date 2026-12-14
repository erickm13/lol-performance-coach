import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMatchHistory } from "../app/lib/useMatchHistory";
import type { HistoryResponse, LoadMoreMatchesResponse } from "../app/lib/matches";

function historyResponse(storedTotal: number): HistoryResponse {
  return {
    matches: [],
    linked: true,
    storedTotal,
    summary: {
      wins: 0,
      losses: 0,
      winRate: 0,
      averageKda: null,
      averageCsPerMin: null,
      metricsCount: 0,
    },
    pagination: { page: 1, limit: 20, total: 0, pages: 0 },
  };
}

function importResult(storedTotal: number): LoadMoreMatchesResponse {
  return {
    loaded: 1,
    alreadyStored: 2,
    scanned: 4,
    hasMore: true,
    storedTotal,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

const filters = {
  page: 1,
  limit: 20,
  result: "all" as const,
  queue: "all" as const,
  role: "all" as const,
};

describe("useMatchHistory", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requests a 20-row page with canonical role and existing server filters", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(historyResponse(4)));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useMatchHistory({ ...filters, role: "TOP" }));

    await waitFor(() => expect(result.current.data).not.toBeNull());
    const request = new URL(String(fetchMock.mock.calls[0][0]));
    expect(request.pathname).toBe("/riot/matches");
    expect(request.searchParams.get("page")).toBe("1");
    expect(request.searchParams.get("limit")).toBe("20");
    expect(request.searchParams.get("result")).toBe("all");
    expect(request.searchParams.get("queue")).toBe("all");
    expect(request.searchParams.get("role")).toBe("TOP");
  });

  it("posts a bounded 20-match request and refreshes the read-only result", async () => {
    let reads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return jsonResponse(importResult(2));
      reads++;
      return jsonResponse(historyResponse(reads === 1 ? 1 : 2));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useMatchHistory(filters));
    await waitFor(() => expect(result.current.data?.storedTotal).toBe(1));

    await act(async () => {
      await result.current.loadMore();
    });
    await waitFor(() => expect(result.current.data?.storedTotal).toBe(2));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(String(post?.[0])).toBe("http://localhost:8000/riot/matches/load-more");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ count: 20 });
    expect(post?.[1]?.credentials).toBe("include");
    expect(result.current.loadMoreResult?.loaded).toBe(1);
  });

  it("retains old results and refreshes from partial progress on upstream failure", async () => {
    let reads = 0;
    const partial = { ...importResult(2), message: "La carga quedó parcial.", partial: true };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return jsonResponse({ error: "Riot interrumpió la carga.", ...partial }, 503);
      }
      reads++;
      return jsonResponse(historyResponse(reads === 1 ? 1 : 2));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useMatchHistory(filters));
    await waitFor(() => expect(result.current.data?.storedTotal).toBe(1));

    await act(async () => {
      await result.current.loadMore();
    });
    await waitFor(() => expect(result.current.data?.storedTotal).toBe(2));
    expect(result.current.loadMoreError).toBe("Riot interrumpió la carga.");
    expect(result.current.loadMoreResult).toMatchObject({
      loaded: 1,
      storedTotal: 2,
      partial: true,
    });
  });

  it("ignores a delayed response after the role filter changes", async () => {
    let releaseStale: ((value: Response) => void) | undefined;
    const staleResponse = new Promise<Response>((resolve) => {
      releaseStale = resolve;
    });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get("role") === "all") return staleResponse;
      return jsonResponse(historyResponse(5));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result, rerender } = renderHook(
      ({ role }: { role: "all" | "TOP" }) =>
        useMatchHistory({ ...filters, role }),
      { initialProps: { role: "all" as "all" | "TOP" } },
    );
    rerender({ role: "TOP" });
    await waitFor(() => expect(result.current.data?.storedTotal).toBe(5));
    await act(async () => {
      releaseStale?.(await jsonResponse(historyResponse(99)));
    });
    expect(result.current.data?.storedTotal).toBe(5);
  });
});
