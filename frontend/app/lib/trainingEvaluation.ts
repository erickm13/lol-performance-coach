export const TRAINING_ROLES = [
  "TOP",
  "JUNGLE",
  "MIDDLE",
  "BOTTOM",
  "UTILITY",
] as const;

export type TrainingRole = (typeof TRAINING_ROLES)[number];
export type TrainingEligibility =
  | "eligible"
  | "coaching"
  | "unranked"
  | "unlinked";
export type TrainingOutcome =
  | "loaded"
  | "created"
  | "reviewed"
  | "unchanged"
  | "insufficient_matches"
  | "scan_limit";
export type TrainingGoalStatus =
  | "met"
  | "improved"
  | "unchanged"
  | "regressed"
  | "insufficient_data";

export type TrainingMetric = {
  label: string;
  unit: string;
  decimals: number;
  displayMultiplier?: number;
  value: number | null;
  referenceValue: number | null;
  count: number;
  goalEligible: boolean;
};

export type TrainingGoal = {
  id: string;
  metricId: string;
  label: string;
  category: string;
  unit: string;
  decimals: number;
  displayMultiplier?: number;
  direction: "higher" | "lower";
  baselineValue: number;
  currentValue: number | null;
  targetValue: number;
  referenceValue: number;
  referenceTier: string;
  carriedOver: boolean;
};

export type TrainingGoalReview = {
  goalId: string;
  metricId: string;
  label: string;
  unit: string;
  decimals: number;
  displayMultiplier?: number;
  direction: "higher" | "lower";
  baselineValue: number;
  previousValue: number | null;
  value: number | null;
  targetValue: number;
  status: TrainingGoalStatus;
};

export type TrainingMatch = {
  id?: string;
  riotMatchId: string;
  champion: string;
  role: TrainingRole;
  playedAt: string;
  durationSeconds: number;
  win: boolean;
};

export type TrainingEvaluation = {
  linked: boolean;
  role: TrainingRole | null;
  preferredRole: TrainingRole | null;
  roles: { id: TrainingRole; label: string }[];
  eligibility: {
    status: TrainingEligibility;
    tier: string | null;
    targetTier: string | null;
    message: string | null;
  };
  sample: {
    count: number;
    required: number;
    scanned: number;
    limited: boolean;
    kind: "baseline" | "reevaluation";
  };
  current: null | {
    id: string;
    role: TrainingRole;
    tier: string;
    targetTier: string;
    createdAt: string;
    benchmarkVersion: string;
    previousEvaluationId: string | null;
    metrics: Record<string, TrainingMetric>;
    goals: TrainingGoal[];
    review: TrainingGoalReview[];
    matches: TrainingMatch[];
  };
  history: {
    id: string;
    role: TrainingRole;
    tier: string;
    targetTier: string;
    createdAt: string;
    matchCount: number;
    goalCount: number;
    metCount: number;
  }[];
  outcome: TrainingOutcome;
  message?: string;
};

const roleFallbacks: Record<TrainingRole, string> = {
  TOP: "Superior (Top)",
  JUNGLE: "Jungla",
  MIDDLE: "Central (Mid)",
  BOTTOM: "Tirador (ADC)",
  UTILITY: "Soporte",
};

const reviewStatusLabels: Record<TrainingGoalStatus, string> = {
  met: "Meta alcanzada",
  improved: "Mejoró",
  unchanged: "Sin cambio",
  regressed: "Retrocedió",
  insufficient_data: "Datos insuficientes",
};

const RANK_LABELS: Record<string, string> = {
  IRON: "Hierro",
  BRONZE: "Bronce",
  SILVER: "Plata",
  GOLD: "Oro",
  PLATINUM: "Platino",
  EMERALD: "Esmeralda",
  DIAMOND: "Diamante",
  MASTER: "Maestro",
  GRANDMASTER: "Gran maestro",
  CHALLENGER: "Retador",
  UNRANKED: "Sin rango",
};
const RANK_TOKEN = /(^|[^A-Z])(GRANDMASTER|CHALLENGER|PLATINUM|EMERALD|DIAMOND|MASTER|BRONZE|SILVER|GOLD|IRON|UNRANKED)(?=$|[^A-Z])/gi;

export function roleLabel(role: TrainingRole, suppliedLabel?: string) {
  // Keep backend catalog labels recognizable while using this app's Spanish lane names.
  return roleFallbacks[role] ?? suppliedLabel ?? role;
}

export function localizeRankLabel(value: string | null | undefined) {
  if (!value) return value ?? "";
  return value.replace(RANK_TOKEN, (_match, prefix: string, tier: string) =>
    `${prefix}${RANK_LABELS[tier.toUpperCase()] ?? tier}`
  );
}

export function formatTrainingValue(
  value: number | null | undefined,
  metric: Pick<TrainingMetric, "unit" | "decimals" | "displayMultiplier">,
) {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "Sin datos";
  }
  const displayValue = value * (metric.displayMultiplier ?? 1);
  const rounded = Number(displayValue.toFixed(Math.max(0, metric.decimals)));
  const localized = new Intl.NumberFormat("es-GT", {
    minimumFractionDigits: 0,
    maximumFractionDigits: Math.max(0, metric.decimals),
  }).format(rounded);
  return metric.unit === "%" ? `${localized}%` : `${localized} ${metric.unit}`.trim();
}

export function goalProgress(goal: Pick<
  TrainingGoal,
  "baselineValue" | "currentValue" | "targetValue" | "direction"
>) {
  const { baselineValue, currentValue, targetValue, direction } = goal;
  if (
    currentValue === null ||
    ![baselineValue, currentValue, targetValue].every(Number.isFinite)
  ) {
    return null;
  }
  const fullChange = direction === "higher"
    ? targetValue - baselineValue
    : baselineValue - targetValue;
  if (fullChange === 0) {
    const reached = direction === "higher"
      ? currentValue >= targetValue
      : currentValue <= targetValue;
    return reached ? 100 : 0;
  }
  const currentChange = direction === "higher"
    ? currentValue - baselineValue
    : baselineValue - currentValue;
  return Math.round(Math.max(0, Math.min(1, currentChange / fullChange)) * 100);
}

export function reviewStatusLabel(status: TrainingGoalStatus) {
  return reviewStatusLabels[status];
}

export function dateLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Fecha desconocida";
  return new Intl.DateTimeFormat("es-GT", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

export function isTrainingEvaluation(value: unknown): value is TrainingEvaluation {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<TrainingEvaluation>;
  return Boolean(
    typeof data.linked === "boolean" &&
      Array.isArray(data.roles) &&
      data.eligibility &&
      data.sample &&
      Array.isArray(data.history) &&
      (data.current === null || typeof data.current === "object"),
  );
}

