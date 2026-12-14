import catalogJson from "./trainingMetricCatalog.json" with { type: "json" };
import benchmarkJson from "./data/rankedBenchmarks.json" with { type: "json" };
import {
  aggregateTrainingMetrics,
  type TrainingMetricGame,
} from "./trainingMetricValues.ts";

type MetricCatalogEntry = {
  label: string;
  unit: string;
  displayUnit?: string;
  displayMultiplier?: number;
  direction: "higher" | "lower" | "informational";
  category: string;
  decimals: number;
};

type BenchmarkMetric = {
  count: number;
  referenceValue: number;
  goalEligible: boolean;
};

type BenchmarkBundle = {
  version: string;
  catalogVersion: string;
  source: { contentSha256: string };
  categories: Record<
    string,
    Record<string, {
      metrics: Record<string, BenchmarkMetric>;
    }>
  >;
};

type MetricCatalog = {
  version: string;
  roles: Record<string, { label: string; goalMetrics: string[] }>;
  metrics: Record<string, MetricCatalogEntry>;
};

export const TRAINING_CATALOG = catalogJson as unknown as MetricCatalog;
export const TRAINING_BENCHMARKS = benchmarkJson as unknown as BenchmarkBundle;
export const TRAINING_ROLES = Object.entries(TRAINING_CATALOG.roles).map(
  ([id, role]) => ({ id, label: role.label }),
);
export const REQUIRED_TRAINING_MATCHES = 10;
/** Require at least 8 of the 10 records for an individual metric value. */
export const MINIMUM_METRIC_COVERAGE = 8;

export type TrainingRole = keyof typeof TRAINING_CATALOG.roles;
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

export type TrainingMetricValue = {
  label: string;
  unit: string;
  decimals: number;
  displayMultiplier?: number;
  value: number | null;
  referenceValue: number | null;
  count: number;
  goalEligible: boolean;
};

export type TrainingReviewItem = {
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
  status: "met" | "improved" | "unchanged" | "regressed" | "insufficient_data";
};

export type TrainingWindowCandidate = {
  id: string;
  playedAt: Date | string | number;
};

/** Baselines use the latest ten; later cycles use the oldest ten remaining. */
export function selectTrainingWindow<T extends TrainingWindowCandidate>(
  candidates: readonly T[],
  kind: "baseline" | "reevaluation",
): T[] {
  const ordered = [...candidates].sort((a, b) =>
    new Date(a.playedAt).getTime() - new Date(b.playedAt).getTime() ||
    a.id.localeCompare(b.id)
  );
  return kind === "baseline"
    ? ordered.slice(-REQUIRED_TRAINING_MATCHES)
    : ordered.slice(0, REQUIRED_TRAINING_MATCHES);
}

export const SOLO_TIER_ORDER = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
  "MASTER",
  "GRANDMASTER",
  "CHALLENGER",
] as const;

export type SoloTier = typeof SOLO_TIER_ORDER[number];
export type RankEligibility = {
  status: "eligible" | "coaching" | "unranked";
  tier: SoloTier | null;
  targetTier: SoloTier | null;
  message: string;
};

const TARGET_TIER_BY_RANK: Partial<Record<SoloTier, SoloTier>> = {
  IRON: "BRONZE",
  BRONZE: "SILVER",
  SILVER: "GOLD",
  GOLD: "PLATINUM",
  PLATINUM: "EMERALD",
  EMERALD: "DIAMOND",
};

export function getRankEligibility(rawTier: string | null): RankEligibility {
  const tier = SOLO_TIER_ORDER.find((value) => value === rawTier) ?? null;
  if (!tier || !TARGET_TIER_BY_RANK[tier]) {
    if (
      tier &&
      SOLO_TIER_ORDER.indexOf(tier) >= SOLO_TIER_ORDER.indexOf("DIAMOND")
    ) {
      return {
        status: "coaching",
        tier,
        targetTier: null,
        message:
          "A partir de Diamante, esta evaluación no está disponible. Para seguir avanzando, el siguiente paso requiere coaching con un profesional.",
      };
    }
    return {
      status: "unranked",
      tier: null,
      targetTier: null,
      message:
        "No encontramos un rango de SoloQ para esta cuenta. Necesitas una clasificación Solo/Dúo para comparar tu progreso.",
    };
  }
  return {
    status: "eligible",
    tier,
    targetTier: TARGET_TIER_BY_RANK[tier]!,
    message: `Comparamos tus partidas de ${tier} con la referencia de ${
      TARGET_TIER_BY_RANK[tier]
    }.`,
  };
}

export function isTrainingRole(value: unknown): value is TrainingRole {
  return typeof value === "string" &&
    Object.hasOwn(TRAINING_CATALOG.roles, value);
}

export function normalizePreferredRole(value: unknown): TrainingRole | null {
  return isTrainingRole(value) ? value : null;
}

function benchmarkFor(tier: string, role: string) {
  return TRAINING_BENCHMARKS.categories[tier]?.[role] ?? null;
}

/** Build frozen per-window values and reference metadata from the peer-owned formula module. */
export function buildTrainingMetricSnapshot(
  games: readonly TrainingMetricGame[],
  role: TrainingRole,
  referenceTier: string,
): Record<string, TrainingMetricValue> {
  const aggregate = aggregateTrainingMetrics(games);
  const reference = benchmarkFor(referenceTier, role);
  const snapshot: Record<string, TrainingMetricValue> = {};

  for (const [metricId, metadata] of Object.entries(TRAINING_CATALOG.metrics)) {
    const measured = aggregate[metricId] ?? { value: null, count: 0 };
    const benchmark = reference?.metrics[metricId];
    const value = measured.count >= MINIMUM_METRIC_COVERAGE
      ? measured.value
      : null;
    snapshot[metricId] = {
      label: metadata.label,
      unit: metadata.displayUnit ?? metadata.unit,
      decimals: metadata.decimals,
      ...(metadata.displayMultiplier !== undefined
        ? { displayMultiplier: metadata.displayMultiplier }
        : {}),
      value,
      referenceValue: benchmark?.referenceValue ?? null,
      count: measured.count,
      goalEligible: Boolean(
        benchmark?.goalEligible && value !== null &&
          metadata.direction !== "informational",
      ),
    };
  }
  return snapshot;
}

function isGoal(value: unknown): value is TrainingGoal {
  if (!value || typeof value !== "object") return false;
  const goal = value as Partial<TrainingGoal>;
  return typeof goal.id === "string" && typeof goal.metricId === "string" &&
    (goal.direction === "higher" || goal.direction === "lower") &&
    typeof goal.baselineValue === "number" &&
    typeof goal.targetValue === "number" &&
    typeof goal.referenceValue === "number" &&
    typeof goal.referenceTier === "string";
}

function hasReachedTarget(
  direction: "higher" | "lower",
  value: number,
  target: number,
): boolean {
  return direction === "higher" ? value >= target : value <= target;
}

function metricImproved(
  direction: "higher" | "lower",
  current: number,
  previous: number,
): boolean {
  return direction === "higher" ? current > previous : current < previous;
}

export function reviewTrainingGoals(
  previousGoals: readonly unknown[],
  currentMetrics: Record<string, TrainingMetricValue>,
): TrainingReviewItem[] {
  return previousGoals.filter(isGoal).map((goal) => {
    const current = currentMetrics[goal.metricId]?.value ?? null;
    let status: TrainingReviewItem["status"];
    if (current === null || goal.currentValue === null) {
      status = "insufficient_data";
    } else if (hasReachedTarget(goal.direction, current, goal.targetValue)) {
      status = "met";
    } else if (
      goal.currentValue !== null &&
      metricImproved(goal.direction, current, goal.currentValue)
    ) {
      status = "improved";
    } else if (current === goal.currentValue) {
      status = "unchanged";
    } else {
      status = "regressed";
    }
    const metadata = TRAINING_CATALOG.metrics[goal.metricId];
    return {
      goalId: goal.id,
      metricId: goal.metricId,
      label: metadata?.label ?? goal.label,
      unit: metadata?.displayUnit ?? metadata?.unit ?? goal.unit,
      decimals: metadata?.decimals ?? goal.decimals,
      ...(metadata?.displayMultiplier !== undefined
        ? { displayMultiplier: metadata.displayMultiplier }
        : goal.displayMultiplier !== undefined
        ? { displayMultiplier: goal.displayMultiplier }
        : {}),
      direction: goal.direction,
      baselineValue: goal.baselineValue,
      previousValue: goal.currentValue,
      value: current,
      targetValue: goal.targetValue,
      status,
    };
  });
}

function relativeImprovementGap(
  direction: "higher" | "lower",
  value: number,
  referenceValue: number,
): number {
  const improvement = direction === "higher"
    ? referenceValue - value
    : value - referenceValue;
  if (improvement <= 0) return 0;
  // A zero reference has no safe percentage denominator; use the absolute gap.
  return Math.abs(referenceValue) < 1e-9
    ? improvement
    : improvement / Math.abs(referenceValue);
}

function roundsToDisplay(value: number, metric: MetricCatalogEntry): number {
  const displayValue = value * (metric.displayMultiplier ?? 1);
  return Number(displayValue.toFixed(metric.decimals));
}

/** Carry unmet targets unchanged, then add at most one new target per category. */
export function planTrainingGoals(input: {
  role: TrainingRole;
  referenceTier: string;
  currentMetrics: Record<string, TrainingMetricValue>;
  previousGoals?: readonly unknown[];
  review?: readonly TrainingReviewItem[];
  windowKey: string;
}): TrainingGoal[] {
  const previousGoals = (input.previousGoals ?? []).filter(isGoal);
  const reviewByGoalId = new Map(
    (input.review ?? []).map((item) => [item.goalId, item]),
  );
  const carried = previousGoals.flatMap((goal) => {
    const review = reviewByGoalId.get(goal.id);
    if (review?.status === "met") return [];
    const value = input.currentMetrics[goal.metricId]?.value ?? null;
    return [{ ...goal, currentValue: value, carriedOver: true }];
  });

  const occupiedCategories = new Set(
    carried.map((goal) => goal.category),
  );
  const candidates: Array<{ goal: TrainingGoal; gap: number }> = [];
  for (const metricId of TRAINING_CATALOG.roles[input.role].goalMetrics) {
    const metadata = TRAINING_CATALOG.metrics[metricId];
    const measured = input.currentMetrics[metricId];
    if (
      !metadata || metadata.direction === "informational" || !measured ||
      !measured.goalEligible || measured.value === null ||
      measured.referenceValue === null
    ) continue;
    const gap = relativeImprovementGap(
      metadata.direction,
      measured.value,
      measured.referenceValue,
    );
    if (gap < 0.1) continue;
    const targetValue = measured.value +
      (measured.referenceValue - measured.value) / 2;
    if (
      roundsToDisplay(measured.value, metadata) ===
        roundsToDisplay(targetValue, metadata)
    ) continue;
    candidates.push({
      gap,
      goal: {
        id: `${metricId}:${input.windowKey}`,
        metricId,
        label: metadata.label,
        category: metadata.category,
        unit: metadata.displayUnit ?? metadata.unit,
        decimals: metadata.decimals,
        ...(metadata.displayMultiplier !== undefined
          ? { displayMultiplier: metadata.displayMultiplier }
          : {}),
        direction: metadata.direction,
        baselineValue: measured.value,
        currentValue: measured.value,
        targetValue,
        referenceValue: measured.referenceValue,
        referenceTier: input.referenceTier,
        carriedOver: false,
      },
    });
  }
  candidates.sort((a, b) =>
    b.gap - a.gap || a.goal.metricId.localeCompare(b.goal.metricId)
  );

  const goals = [...carried];
  for (const candidate of candidates) {
    if (goals.length >= 5) break;
    if (occupiedCategories.has(candidate.goal.category)) continue;
    goals.push(candidate.goal);
    occupiedCategories.add(candidate.goal.category);
  }
  return goals;
}

export function buildTrainingReview(
  previousGoals: readonly unknown[],
  currentMetrics: Record<string, TrainingMetricValue>,
): TrainingReviewItem[] {
  return reviewTrainingGoals(previousGoals, currentMetrics);
}

export function toTrainingMetricGames(
  values: readonly {
    durationSeconds: number;
    participant: Record<string, unknown>;
    teamKills: number | null;
    teamDamage?: number | null;
  }[],
): TrainingMetricGame[] {
  return values.map((value) => ({ ...value }));
}
