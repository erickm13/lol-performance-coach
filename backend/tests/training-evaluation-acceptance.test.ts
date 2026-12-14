import { aggregateTrainingMetrics, type TrainingMetricGame } from "../src/analysis/trainingMetricValues.ts";

function assert(condition: unknown, message = "assertion failed"): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(actual: unknown, expected: unknown, message = "values differ"): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const expectedGoals: Record<string, string[]> = {
  TOP: ["csPerMinute", "deathsPer30Minutes", "visionPerMinute", "turretDamagePerMinute"],
  JUNGLE: ["jungleCsPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
  MIDDLE: ["csPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
  BOTTOM: ["csPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
  UTILITY: ["deathsPer30Minutes", "killParticipation", "visionPerMinute", "wardsKilledPerMinute"],
};

function game(
  durationSeconds: number,
  participant: Record<string, unknown>,
  teamKills: number | null,
  teamDamage?: number | null,
): TrainingMetricGame {
  return { durationSeconds, participant, teamKills, teamDamage };
}

Deno.test("training metrics pool deaths over unequal durations and average per-game rates", () => {
  const games = [
    game(600, {
      deaths: 1,
      totalMinionsKilled: 100,
      neutralMinionsKilled: 0,
      kills: 3,
      assists: 5,
      visionScore: 0,
      totalDamageDealtToChampions: 0,
    }, 16, 0),
    game(1800, {
      deaths: 9,
      totalMinionsKilled: 60,
      neutralMinionsKilled: 0,
      kills: 1,
      assists: 3,
      visionScore: 60,
      totalDamageDealtToChampions: 1200,
    }, 8, 2400),
    game(1200, {
      kills: 5,
      assists: 5,
      // Missing visionScore and total damage are unavailable, not zero.
    }, 0, 0),
  ];

  const result = aggregateTrainingMetrics(games);

  // Deaths: 30 * (1 + 9) / (10 + 30) minutes = 7.5; mean per-game rate = 6.
  assertEquals(result.deathsPer30Minutes, { value: 7.5, count: 2 });
  assertEquals(result.csPerMinute, { value: 6, count: 2 });
  assertEquals(result.deathsPerGame, { value: 5, count: 2 });
  assertEquals(result.killParticipation, { value: 0.5, count: 2 });
  assertEquals(result.visionPerMinute, { value: 1, count: 2 });
  assertEquals(result.damagePerMinute, { value: 20, count: 2 });
  assertEquals(result.damageShare, { value: 0.5, count: 1 });
});

Deno.test("zero is a measured value while missing values, zero denominators, and bad durations are excluded", () => {
  const result = aggregateTrainingMetrics([
    game(600, {
      deaths: 0,
      totalMinionsKilled: 0,
      neutralMinionsKilled: 0,
      kills: 0,
      assists: 0,
      visionScore: 0,
      totalDamageDealtToChampions: 0,
    }, 0, 0),
    game(0, {}, null, null),
    game(Number.NaN, {}, null, null),
  ]);

  assertEquals(result.deathsPer30Minutes, { value: 0, count: 1 });
  assertEquals(result.deathsPerGame, { value: 0, count: 1 });
  assertEquals(result.csPerMinute, { value: 0, count: 1 });
  assertEquals(result.visionPerMinute, { value: 0, count: 1 });
  assertEquals(result.killParticipation, { value: null, count: 0 });
  assertEquals(result.damageShare, { value: null, count: 0 });
  assertEquals(result.kda, { value: 0, count: 1 });
});

Deno.test("empty samples return explicit nulls and zero coverage for every catalog metric", async () => {
  const result = aggregateTrainingMetrics([]);
  const catalog = JSON.parse(
    await Deno.readTextFile(new URL("../src/analysis/trainingMetricCatalog.json", import.meta.url)),
  ) as {
    roles: Record<string, { goalMetrics: string[] }>;
    metrics: Record<string, { label: string; unit: string; displayUnit: string; direction: string; displayMultiplier?: number }>;
  };

  assertEquals(Object.keys(result).sort(), Object.keys(catalog.metrics).sort());
  assertEquals(Object.keys(result).length, 24);
  for (const [metricId, aggregate] of Object.entries(result)) {
    assertEquals(aggregate, { value: null, count: 0 }, metricId);
    assert(catalog.metrics[metricId].label.length > 0, `${metricId} has a user label`);
    assert(catalog.metrics[metricId].unit.length > 0, `${metricId} has a canonical unit`);
    assert(catalog.metrics[metricId].displayUnit.length > 0, `${metricId} has a display unit`);
    assert(["higher", "lower", "informational"].includes(catalog.metrics[metricId].direction));
  }
  for (const [role, definition] of Object.entries(catalog.roles)) {
    assertEquals([...definition.goalMetrics].sort(), [...expectedGoals[role]].sort(), `${role} goal whitelist`);
  }
  assertEquals(catalog.metrics.deathsPerGame.direction, "informational");
  assertEquals(catalog.metrics.goldPerMinute.direction, "informational");
  assertEquals("deathsBefore10" in catalog.metrics, false);
  assertEquals("csPerMinute" in catalog.roles.UTILITY.goalMetrics, false);
  assertEquals(catalog.metrics.killParticipation.displayUnit, "%");
  assertEquals(catalog.metrics.killParticipation.displayMultiplier, 100);
  assertEquals(catalog.roles.UTILITY.goalMetrics.includes("csPerMinute"), false);
});
