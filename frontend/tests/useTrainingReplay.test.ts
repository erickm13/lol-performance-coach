import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTrainingReplay } from "../app/lib/useTrainingReplay";
import type { TrainingReplay, TrainingReplayResponse } from "../app/lib/trainingReplay";
import type { TrainingEvaluation } from "../app/lib/trainingEvaluation";

const roles: TrainingEvaluation["roles"] = [
  { id: "TOP", label: "Superior" },
  { id: "JUNGLE", label: "Jungla" },
  { id: "MIDDLE", label: "Central" },
  { id: "BOTTOM", label: "Tirador" },
  { id: "UTILITY", label: "Soporte" },
];

function replay(overrides: Partial<TrainingReplay> = {}): TrainingReplay {
  return {
    id: "replay-local-1",
    role: "TOP",
    roleSource: "user_selected",
    sourceName: "Demo#LAN",
    sourceQueueId: 420,
    referenceQueueId: 420,
    treatAsSoloQ: false,
    sourceTier: "GOLD",
    evaluationTier: "GOLD",
    targetTier: "PLATINUM",
    benchmarkVersion: "bench-v1",
    createdAt: "2026-12-13T12:00:00.000Z",
    status: "ready",
    collection: {
      accepted: 30,
      required: 30,
      scanned: 40,
      limit: 500,
      missing: 0,
      rejected: {},
    },
    blocks: [1, 2, 3].map((index) => ({
      index: index as 1 | 2 | 3,
      count: 10,
      firstPlayedAt: "2026-11-01T12:00:00.000Z",
      lastPlayedAt: "2026-11-02T12:00:00.000Z",
      evaluated: index === 1,
    })),
    evaluatedBlocks: 1,
    nextBlock: 2,
    current: null,
    history: [],
    ...overrides,
  };
}

function metadata(overrides: Partial<TrainingReplayResponse> = {}): TrainingReplayResponse {
  return {
    enabled: true,
    linked: true,
    preferredRole: null,
    roles,
    linkedSource: null,
    replay: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

describe("useTrainingReplay API contract", () => {
  beforeEach(() => vi.clearAllMocks());

  it("gets replay metadata without a role override or Riot lookup request", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(metadata()));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useTrainingReplay());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "http://localhost:8000/riot/training-replay",
    );
    expect(result.current.data?.preferredRole).toBeNull();
  });

  it("sends Flex as the actual source queue and requires explicit Solo/Duo-reference consent", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-replay") && init?.method !== "POST") {
        return jsonResponse(metadata());
      }
      return jsonResponse(metadata({ replay: replay({
        sourceQueueId: 440,
        treatAsSoloQ: true,
      }) }));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useTrainingReplay());
    await waitFor(() => expect(result.current.data).not.toBeNull());

    await act(async () => {
      await result.current.prepare("TOP", {
        gameName: "DemoPlayer",
        tagLine: "LAN",
        queueId: 440,
      }, false);
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);

    await act(async () => {
      await result.current.prepare("TOP", {
        gameName: "DemoPlayer",
        tagLine: "LAN",
        queueId: 440,
      }, true);
    });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      role: "TOP",
      source: { gameName: "DemoPlayer", tagLine: "LAN", queueId: 440 },
      treatAsSoloQ: true,
    });
  });

  it("uses the server-owned linked source when Solo/Duo source fields are omitted", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-replay") && init?.method !== "POST") {
        return jsonResponse(metadata({ preferredRole: "TOP" }));
      }
      return jsonResponse(metadata({ preferredRole: "TOP", replay: replay() }));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useTrainingReplay());
    await waitFor(() => expect(result.current.data).not.toBeNull());

    await act(async () => {
      await result.current.prepare("TOP");
    });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ role: "TOP" });
  });

  it("resumes a prepared Flex source with its saved adaptation consent", async () => {
    const savedReplay = replay({ sourceQueueId: 440, treatAsSoloQ: true });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-replay") && init?.method !== "POST") {
        return jsonResponse(metadata({ replay: savedReplay }));
      }
      return jsonResponse(metadata({ replay: savedReplay }));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useTrainingReplay());
    await waitFor(() => expect(result.current.data?.replay).not.toBeNull());

    await act(async () => {
      await result.current.prepare("TOP");
    });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      role: "TOP",
      treatAsSoloQ: true,
    });
  });

  it("rejects out-of-order blocks and advances only the expected index", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-replay") && init?.method !== "POST") {
        return jsonResponse(metadata({ replay: replay({
          evaluatedBlocks: 0,
          nextBlock: 1,
          blocks: [1, 2, 3].map((index) => ({
            index: index as 1 | 2 | 3,
            count: 10,
            firstPlayedAt: null,
            lastPlayedAt: null,
            evaluated: false,
          })),
        }) }));
      }
      return jsonResponse(metadata({ replay: replay({ evaluatedBlocks: 1, nextBlock: 2 }) }));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { result } = renderHook(() => useTrainingReplay());
    await waitFor(() => expect(result.current.data?.replay).not.toBeNull());

    await act(async () => {
      expect(await result.current.advance(2)).toBe(false);
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);

    await act(async () => {
      expect(await result.current.advance(1)).toBe(true);
    });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(String(post?.[0])).toBe(
      "http://localhost:8000/riot/training-replay/replay-local-1/advance",
    );
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ block: 1 });
  });
});
