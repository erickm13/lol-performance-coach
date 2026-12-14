"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest } from "./useResource";
import {
  isTrainingEvaluation,
  type TrainingEvaluation,
  type TrainingRole,
} from "./trainingEvaluation";

type RequestedResult = {
  role: TrainingRole | null;
  data: TrainingEvaluation;
};
type RequestError = { role: TrainingRole | null; message: string };
type RequestFailure = Error & {
  status?: number;
  partial?: unknown;
};

function keepCurrent(
  incoming: TrainingEvaluation,
  previous: RequestedResult | null,
  role: TrainingRole,
) {
  if (
    incoming.current || previous?.role !== role || !previous.data.current ||
    previous.data.current.role !== role
  ) return incoming;
  return { ...incoming, current: previous.data.current };
}

function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "No pudimos cargar la evaluación. Intenta de nuevo.";
}

export function useTrainingEvaluation(role: TrainingRole | null) {
  const router = useRouter();
  const [metadata, setMetadata] = useState<TrainingEvaluation | null>(null);
  const [result, setResult] = useState<RequestedResult | null>(null);
  const [loadingState, setLoadingState] = useState<{
    role: TrainingRole | null;
    loading: boolean;
  }>({ role: null, loading: true });
  const [error, setError] = useState<RequestError | null>(null);
  const [evaluating, setEvaluating] = useState(false);
  const [mutationError, setMutationError] = useState<RequestError | null>(null);
  const [notice, setNotice] = useState<RequestError | null>(null);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const evaluatingRef = useRef(false);

  useEffect(() => {
    const requestGeneration = ++generation.current;
    const controller = new AbortController();
    setLoadingState({ role, loading: true });
    setError(null);
    setMutationError(null);
    setNotice(null);

    const query = role ? `?role=${encodeURIComponent(role)}` : "";
    apiRequest<TrainingEvaluation>(
      `/riot/training-evaluation${query}`,
      { signal: controller.signal },
    ).then((data) => {
      if (controller.signal.aborted || generation.current !== requestGeneration) {
        return;
      }
      setMetadata(data);
      setResult({ role, data });
      setLoadingState({ role, loading: false });
    }).catch((cause: RequestFailure) => {
      if (controller.signal.aborted || generation.current !== requestGeneration) {
        return;
      }
      if (cause.status === 401) {
        router.replace("/login");
        return;
      }
      setError({ role, message: errorMessage(cause) });
      setLoadingState({ role, loading: false });
    });

    return () => {
      controller.abort();
    };
  }, [role, revision, router]);

  const evaluate = useCallback(async () => {
    if (!role || evaluatingRef.current) return;
    evaluatingRef.current = true;
    setEvaluating(true);
    setError(null);
    setMutationError(null);
    setNotice(null);
    const requestGeneration = generation.current;
    try {
      const data = await apiRequest<TrainingEvaluation>(
        "/riot/training-evaluation",
        {
          method: "POST",
          body: JSON.stringify({ role }),
        },
      );
      if (generation.current !== requestGeneration) return;
      setMetadata(data);
      setResult((previous) => ({
        role,
        data: keepCurrent(data, previous, role),
      }));
      if (data.message) {
        setNotice({ role, message: data.message });
      }
    } catch (cause) {
      const failure = cause as RequestFailure;
      if (generation.current !== requestGeneration) return;
      if (failure.status === 401) {
        router.replace("/login");
        return;
      }
      if (isTrainingEvaluation(failure.partial)) {
        const partial = failure.partial;
        setMetadata(partial);
        setResult((previous) => ({
          role,
          data: keepCurrent(partial, previous, role),
        }));
      }
      setMutationError({ role, message: errorMessage(cause) });
      setNotice({
        role,
        message: "Conservamos tu evaluación anterior si ya tenías una guardada.",
      });
    } finally {
      if (generation.current === requestGeneration) {
        evaluatingRef.current = false;
        setEvaluating(false);
      }
    }
  }, [role, router]);

  const retry = useCallback(() => {
    setRevision((value) => value + 1);
  }, []);

  return {
    metadata,
    data: result?.role === role ? result.data : null,
    loading: loadingState.role === role
      ? loadingState.loading
      : true,
    error: error?.role === role ? error.message : null,
    evaluating,
    mutationError: mutationError?.role === role
      ? mutationError.message
      : null,
    notice: notice?.role === role ? notice.message : null,
    evaluate,
    retry,
  };
}

