import type {
  TrainingEvaluation,
  TrainingRole,
} from "./trainingEvaluation";

export type TrainingReplayBlockIndex = 1 | 2 | 3;
export type TrainingReplayStatus =
  | "collecting"
  | "ready"
  | "insufficient"
  | "failed"
  | "complete";
export type TrainingReplayRoleSource = "profile_primary" | "user_selected";

export type TrainingReplayBlock = {
  index: TrainingReplayBlockIndex;
  count: number;
  firstPlayedAt: string | null;
  lastPlayedAt: string | null;
  evaluated: boolean;
};

export type TrainingReplay = {
  id: string;
  role: TrainingRole;
  roleSource: TrainingReplayRoleSource;
  sourceName: string;
  sourceQueueId: 420 | 440;
  referenceQueueId: 420;
  treatAsSoloQ: boolean;
  sourceTier: string | null;
  evaluationTier: string;
  targetTier: string;
  benchmarkVersion: string;
  createdAt: string;
  status: TrainingReplayStatus;
  collection: {
    accepted: number;
    required: 30;
    scanned: number;
    limit: 500;
    missing: number;
    rejected: Record<string, number>;
    message?: string;
  };
  blocks: TrainingReplayBlock[];
  evaluatedBlocks: number;
  nextBlock: TrainingReplayBlockIndex | null;
  current: TrainingEvaluation["current"];
  history: TrainingEvaluation["history"];
  message?: string;
};

export type TrainingReplayResponse = {
  enabled: boolean;
  linked: boolean;
  preferredRole: TrainingRole | null;
  linkedSource?: {
    gameName: string;
    tagLine: string;
    queueId: 420;
  } | null;
  roles: TrainingEvaluation["roles"];
  eligibility?: TrainingEvaluation["eligibility"];
  replay: TrainingReplay | null;
  message?: string;
};

export function isTrainingReplayResponse(
  value: unknown,
): value is TrainingReplayResponse {
  if (!value || typeof value !== "object") return false;
  const response = value as Partial<TrainingReplayResponse>;
  return typeof response.enabled === "boolean" &&
    typeof response.linked === "boolean" &&
    Array.isArray(response.roles) &&
    (response.preferredRole === null ||
      typeof response.preferredRole === "string") &&
    (response.replay === null || typeof response.replay === "object");
}

export function isTrainingReplay(value: unknown): value is TrainingReplay {
  if (!value || typeof value !== "object") return false;
  const replay = value as Partial<TrainingReplay>;
  return typeof replay.id === "string" &&
    typeof replay.role === "string" &&
    typeof replay.status === "string" &&
    replay.collection !== undefined &&
    Array.isArray(replay.blocks) &&
    typeof replay.evaluatedBlocks === "number" &&
    Array.isArray(replay.history);
}

export function replayBlockLabel(index: TrainingReplayBlockIndex) {
  return `Bloque ${index} de 3`;
}

export function replayQueueLabel(queueId: number) {
  return queueId === 440
    ? "Clasificatoria Flexible"
    : "Clasificatoria Solo/Dúo";
}
