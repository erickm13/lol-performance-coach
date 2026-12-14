"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest } from "./useResource";
import {
  isTrainingReplay,
  isTrainingReplayResponse,
  type TrainingReplay,
  type TrainingReplayBlockIndex,
  type TrainingReplayResponse,
} from "./trainingReplay";
import { TRAINING_ROLES, type TrainingRole } from "./trainingEvaluation";

type ApiFailure = Error & { status?: number; partial?: unknown };
type ReplayState = {
  data: TrainingReplayResponse | null;
  loading: boolean;
  error: string | null;
};

function failureMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "No pudimos actualizar la prueba histórica. Intenta de nuevo.";
}

function mergeMutationResponse(
  value: unknown,
  previous: TrainingReplayResponse,
): TrainingReplayResponse | null {
  if (isTrainingReplayResponse(value)) return value;
  if (isTrainingReplay(value)) return { ...previous, replay: value };
  return null;
}

export function useTrainingReplay() {
  const router = useRouter();
  const [state, setState] = useState<ReplayState>({
    data: null,
    loading: true,
    error: null,
  });
  const [revision, setRevision] = useState(0);
  const [mutating, setMutating] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const generation = useRef(0);
  const mutationPending = useRef(false);

  useEffect(() => {
    const requestGeneration = ++generation.current;
    const controller = new AbortController();
    setState((previous) => ({
      ...previous,
      loading: true,
      error: null,
    }));
    apiRequest<TrainingReplayResponse>("/riot/training-replay", {
      signal: controller.signal,
    }).then((data) => {
      if (controller.signal.aborted || generation.current !== requestGeneration) {
        return;
      }
      setState({ data, loading: false, error: null });
    }).catch((cause: ApiFailure) => {
      if (controller.signal.aborted || generation.current !== requestGeneration) {
        return;
      }
      if (cause.status === 401) {
        router.replace("/login");
        return;
      }
      setState((previous) => ({
        data: previous.data,
        loading: false,
        error: failureMessage(cause),
      }));
    });
    return () => controller.abort();
  }, [revision, router]);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  const mutate = useCallback(async (
    path: string,
    body: {
      role: TrainingRole;
      source?: { gameName: string; tagLine: string; queueId: 420 | 440 };
      treatAsSoloQ?: true;
    } |
      { block: TrainingReplayBlockIndex },
  ) => {
    if (mutationPending.current || !state.data) return false;
    mutationPending.current = true;
    setMutating(true);
    setMutationError(null);
    const requestGeneration = generation.current;
    try {
      const response = await apiRequest<unknown>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (generation.current !== requestGeneration) return false;
      const next = mergeMutationResponse(response, state.data);
      if (!next) {
        throw new Error("El servidor devolvió un estado de prueba histórica inválido.");
      }
      setState({ data: next, loading: false, error: null });
      return true;
    } catch (cause) {
      const failure = cause as ApiFailure;
      if (generation.current !== requestGeneration) return false;
      if (failure.status === 401) {
        router.replace("/login");
        return false;
      }
      const partial = mergeMutationResponse(failure.partial, state.data);
      if (partial) setState({ data: partial, loading: false, error: null });
      setMutationError(failureMessage(cause));
      // A request can fail after the server commits; reload its idempotent state.
      refresh();
      return false;
    } finally {
      mutationPending.current = false;
      setMutating(false);
    }
  }, [refresh, router, state.data]);

  const prepare = useCallback(async (
    role: TrainingRole,
    source?: { gameName: string; tagLine: string; queueId: 420 | 440 },
    treatAsSoloQ = false,
  ) => {
    const data = state.data;
    const resumeFlex = !source && data?.replay?.sourceQueueId === 440 &&
      data.replay.treatAsSoloQ;
    if (
      !data?.enabled || !data.linked ||
      !TRAINING_ROLES.includes(role) ||
      (source && (!source.gameName.trim() || !source.tagLine.trim() ||
        ![420, 440].includes(source.queueId) ||
        (source.queueId === 440 && !treatAsSoloQ))) ||
      ((data.replay?.role ?? data.preferredRole) &&
        (data.replay?.role ?? data.preferredRole) !== role) ||
      (data.roles.length > 0 &&
        !data.roles.some((available) => available.id === role))
    ) return false;
    return await mutate("/riot/training-replay/prepare", {
      role,
      ...(source
        ? {
          source: {
            gameName: source.gameName.trim(),
            tagLine: source.tagLine.trim(),
            queueId: source.queueId,
          },
        }
        : {}),
      ...((source?.queueId === 440 && treatAsSoloQ) || resumeFlex
        ? { treatAsSoloQ: true as const }
        : {}),
    });
  }, [mutate, state.data]);

  const advance = useCallback(async (block: TrainingReplayBlockIndex) => {
    const replay = state.data?.replay;
    if (
      !replay || replay.status !== "ready" || replay.nextBlock !== block ||
      replay.evaluatedBlocks !== block - 1
    ) return false;
    return await mutate(
      `/riot/training-replay/${encodeURIComponent(replay.id)}/advance`,
      { block },
    );
  }, [mutate, state.data]);

  return {
    data: state.data,
    loading: state.loading,
    error: state.error,
    mutating,
    mutationError,
    prepare,
    advance,
    refresh,
  };
}
