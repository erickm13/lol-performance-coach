import { assertEquals } from "jsr:@std/assert@^1.0.0";
import {
  getRankEligibility,
  planTrainingGoals,
  reviewTrainingGoals,
  selectTrainingWindow,
  type TrainingGoal,
  type TrainingMetricValue,
} from "../src/analysis/trainingEvaluationCore.ts";

function metric(
  value: number | null,
  referenceValue: number | null,
  goalEligible = true,
): TrainingMetricValue {
  return {
    label: "métrica",
    unit: "unidad",
    decimals: 2,
    value,
    referenceValue,
    count: value === null ? 0 : 10,
    goalEligible,
  };
}

Deno.test("rango de SoloQ elige el siguiente tier sin inventar rango", () => {
  assertEquals(getRankEligibility("IRON").targetTier, "BRONZE");
  assertEquals(getRankEligibility("EMERALD").targetTier, "DIAMOND");
  assertEquals(getRankEligibility("DIAMOND").status, "coaching");
  assertEquals(getRankEligibility("MASTER").status, "coaching");
  assertEquals(getRankEligibility(null).status, "unranked");
  assertEquals(getRankEligibility("UNRANKED").tier, null);
});

Deno.test("ventana inicial toma las diez más recientes y la siguiente las diez más antiguas", () => {
  const candidates = Array.from({ length: 25 }, (_, index) => ({
    id: `NA1_${String(index).padStart(3, "0")}`,
    playedAt: new Date(Date.UTC(2026, 0, index + 1)),
  }));
  assertEquals(
    selectTrainingWindow(candidates, "baseline").map((item) => item.id),
    candidates.slice(15).map((item) => item.id),
  );
  assertEquals(
    selectTrainingWindow(candidates.slice(0, 15), "reevaluation").map((item) =>
      item.id
    ),
    candidates.slice(0, 10).map((item) => item.id),
  );
});

Deno.test("empates de fecha usan el ID público como desempate estable", () => {
  const sameTime = new Date("2026-12-01T00:00:00.000Z");
  const candidates = [
    { id: "NA1_C", playedAt: sameTime },
    { id: "NA1_A", playedAt: sameTime },
    { id: "NA1_B", playedAt: sameTime },
  ];
  assertEquals(
    selectTrainingWindow(candidates, "reevaluation").map((item) => item.id),
    ["NA1_A", "NA1_B", "NA1_C"],
  );
});

Deno.test("objetivos eligen el mayor gap por categoría y aplican el multiplicador visual una vez", () => {
  const goals = planTrainingGoals({
    role: "UTILITY",
    referenceTier: "SILVER",
    windowKey: "window-1",
    currentMetrics: {
      deathsPer30Minutes: metric(10, 5),
      killParticipation: metric(0.1, 0.3),
      visionPerMinute: metric(0.3, 0.5),
      wardsKilledPerMinute: metric(0.01, 0.1),
    },
  });
  assertEquals(goals.length, 3);
  assertEquals(new Set(goals.map((goal) => goal.category)).size, goals.length);
  const visionGoal = goals.find((goal) => goal.category === "vision");
  assertEquals(visionGoal?.metricId, "wardsKilledPerMinute");
  const participationGoal = goals.find((goal) =>
    goal.metricId === "killParticipation"
  );
  assertEquals(participationGoal?.unit, "%");
  assertEquals(participationGoal?.displayMultiplier, 100);
  assertEquals(participationGoal?.targetValue, 0.2);
});

Deno.test("los objetivos no incluyen brechas no adversas ni metas iguales al redondear", () => {
  const goals = planTrainingGoals({
    role: "UTILITY",
    referenceTier: "SILVER",
    windowKey: "window-2",
    currentMetrics: {
      deathsPer30Minutes: metric(3, 5),
      killParticipation: metric(0.31, 0.3),
      visionPerMinute: metric(0.5, 0.5),
      wardsKilledPerMinute: metric(0.001, 0.0012),
    },
  });
  assertEquals(goals, []);
});

Deno.test("la revisión distingue objetivo cumplido, avance y datos insuficientes", () => {
  const previous: TrainingGoal[] = [
    {
      id: "deathsPer30Minutes:old",
      metricId: "deathsPer30Minutes",
      label: "Deaths per 30 minutes",
      category: "survivability",
      unit: "deaths/30 minutes",
      decimals: 2,
      direction: "lower",
      baselineValue: 10,
      currentValue: 9,
      targetValue: 7.5,
      referenceValue: 5,
      referenceTier: "SILVER",
      carriedOver: false,
    },
    {
      id: "visionPerMinute:old",
      metricId: "visionPerMinute",
      label: "Vision score per minute",
      category: "vision",
      unit: "vision-score/minute",
      decimals: 2,
      direction: "higher",
      baselineValue: 0.3,
      currentValue: 0.4,
      targetValue: 0.6,
      referenceValue: 0.9,
      referenceTier: "SILVER",
      carriedOver: false,
    },
    {
      id: "killParticipation:old",
      metricId: "killParticipation",
      label: "Kill participation",
      category: "teamplay",
      unit: "%",
      decimals: 2,
      displayMultiplier: 100,
      direction: "higher",
      baselineValue: 0.1,
      currentValue: 0.2,
      targetValue: 0.25,
      referenceValue: 0.4,
      referenceTier: "SILVER",
      carriedOver: false,
    },
  ];
  const review = reviewTrainingGoals(previous, {
    deathsPer30Minutes: metric(7, 5),
    visionPerMinute: metric(null, 0.9),
    killParticipation: metric(0.2, 0.4),
  });
  assertEquals(review.map((item) => item.status), [
    "met",
    "insufficient_data",
    "unchanged",
  ]);
});

Deno.test("los objetivos pendientes conservan baseline, target y tier de referencia al cambiar de rango", () => {
  const oldGoal: TrainingGoal = {
    id: "deathsPer30Minutes:window-1",
    metricId: "deathsPer30Minutes",
    label: "Deaths per 30 minutes",
    category: "survivability",
    unit: "deaths/30 minutes",
    decimals: 2,
    direction: "lower",
    baselineValue: 10,
    currentValue: 9,
    targetValue: 7.5,
    referenceValue: 5,
    referenceTier: "SILVER",
    carriedOver: false,
  };
  const metrics = {
    deathsPer30Minutes: metric(8, 4),
    killParticipation: metric(0.1, 0.4),
    visionPerMinute: metric(0.3, 0.8),
    damagePerMinute: metric(100, 500),
  };
  const review = reviewTrainingGoals([oldGoal], metrics);
  const goals = planTrainingGoals({
    role: "MIDDLE",
    referenceTier: "GOLD",
    currentMetrics: metrics,
    previousGoals: [oldGoal],
    review,
    windowKey: "window-2",
  });
  const carried = goals.find((goal) => goal.id === oldGoal.id);
  assertEquals(carried?.carriedOver, true);
  assertEquals(carried?.baselineValue, oldGoal.baselineValue);
  assertEquals(carried?.targetValue, oldGoal.targetValue);
  assertEquals(carried?.referenceValue, oldGoal.referenceValue);
  assertEquals(carried?.referenceTier, "SILVER");
  assertEquals(goals.some((goal) => goal.category === "survivability"), true);
  assertEquals(
    goals.filter((goal) => goal.category === "survivability").length,
    1,
  );
});
