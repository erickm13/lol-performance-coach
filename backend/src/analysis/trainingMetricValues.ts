/** Pure aggregation for the canonical training metric catalog.
 *
 * Callers provide participant stats from the full raw participant payload.
 * Team totals are explicit input fields so this module does not mutate or
 * infer teammates from a partial player snapshot.
 */

export type TrainingMetricGame = {
  durationSeconds: number;
  participant: Record<string, unknown>;
  teamKills: number | null;
  teamDamage?: number | null;
};

export type TrainingMetricAggregate = {
  value: number | null;
  count: number;
};

const METRIC_IDS = [
  "csPerMinute",
  "jungleCsPerMinute",
  "deathsPer30Minutes",
  "deathsPerGame",
  "killParticipation",
  "visionPerMinute",
  "wardsKilledPerMinute",
  "turretDamagePerMinute",
  "damagePerMinute",
  "goldPerMinute",
  "kda",
  "damagePerGame",
  "damageShare",
  "damageTakenPerMinute",
  "healingPerMinute",
  "healingToTeammatesPerMinute",
  "shieldingToTeammatesPerMinute",
  "crowdControlTimePerMinute",
  "wardsPlacedPerMinute",
  "controlWardsPerGame",
  "dragonKillsPerGame",
  "baronKillsPerGame",
  "turretKillsPerGame",
  "inhibitorKillsPerGame",
] as const;

type MetricId = (typeof METRIC_IDS)[number];
type MetricValues = Record<MetricId, number | null>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundSix(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function participantNumber(participant: Record<string, unknown>, key: string): number | null {
  return finiteNumber(participant[key]);
}

function ratePerMinute(
  participant: Record<string, unknown>,
  key: string,
  minutes: number | null,
): number | null {
  const amount = participantNumber(participant, key);
  return amount !== null && minutes !== null ? amount / minutes : null;
}

function perGame(participant: Record<string, unknown>, key: string): number | null {
  return participantNumber(participant, key);
}

function metricValues(game: TrainingMetricGame): MetricValues {
  const participant = game.participant;
  const durationSeconds = finiteNumber(game.durationSeconds);
  const minutes = durationSeconds !== null && durationSeconds > 0
    ? durationSeconds / 60
    : null;
  const totalMinions = participantNumber(participant, "totalMinionsKilled");
  const neutralMinions = participantNumber(participant, "neutralMinionsKilled");
  const kills = participantNumber(participant, "kills");
  const deaths = participantNumber(participant, "deaths");
  const assists = participantNumber(participant, "assists");
  const teamKills = finiteNumber(game.teamKills);
  const teamDamage = finiteNumber(game.teamDamage);
  const damage = participantNumber(participant, "totalDamageDealtToChampions");
  const visionScore = participantNumber(participant, "visionScore");
  const goldEarned = participantNumber(participant, "goldEarned");
  const killParticipation = kills !== null && assists !== null && teamKills !== null && teamKills !== 0
    ? roundSix((kills + assists) / teamKills)
    : null;
  const death30 = deaths !== null && minutes !== null
    ? (30 * deaths) / minutes
    : null;
  const csPerMinute = totalMinions !== null && neutralMinions !== null && minutes !== null
    ? roundSix((totalMinions + neutralMinions) / minutes)
    : null;
  const visionPerMinute = visionScore !== null && minutes !== null
    ? roundSix(visionScore / minutes)
    : null;
  const goldPerMinute = goldEarned !== null && minutes !== null
    ? roundSix(goldEarned / minutes)
    : null;
  const kda = kills !== null && deaths !== null && assists !== null
    ? roundSix((kills + assists) / Math.max(1, deaths))
    : null;
  const damageShare = damage !== null && teamDamage !== null && teamDamage > 0
    ? damage / teamDamage
    : null;

  return {
    csPerMinute,
    jungleCsPerMinute: ratePerMinute(participant, "neutralMinionsKilled", minutes),
    deathsPer30Minutes: death30,
    deathsPerGame: deaths,
    killParticipation,
    visionPerMinute,
    wardsKilledPerMinute: ratePerMinute(participant, "wardsKilled", minutes),
    turretDamagePerMinute: ratePerMinute(participant, "damageDealtToTurrets", minutes),
    damagePerMinute: ratePerMinute(participant, "totalDamageDealtToChampions", minutes),
    goldPerMinute,
    kda,
    damagePerGame: damage,
    damageShare,
    damageTakenPerMinute: ratePerMinute(participant, "totalDamageTaken", minutes),
    healingPerMinute: ratePerMinute(participant, "totalHeal", minutes),
    healingToTeammatesPerMinute: ratePerMinute(participant, "totalHealsOnTeammates", minutes),
    shieldingToTeammatesPerMinute: ratePerMinute(participant, "totalDamageShieldedOnTeammates", minutes),
    crowdControlTimePerMinute: ratePerMinute(participant, "timeCCingOthers", minutes),
    wardsPlacedPerMinute: ratePerMinute(participant, "wardsPlaced", minutes),
    controlWardsPerGame: perGame(participant, "visionWardsBoughtInGame"),
    dragonKillsPerGame: perGame(participant, "dragonKills"),
    baronKillsPerGame: perGame(participant, "baronKills"),
    turretKillsPerGame: perGame(participant, "turretKills"),
    inhibitorKillsPerGame: perGame(participant, "inhibitorKills"),
  };
}

/**
 * Aggregate valid metric samples. Deaths/30 uses the pooled rate
 * 30 * sum(deaths) / sum(durationMinutes); every other metric uses the
 * arithmetic mean of per-game values. Missing values are excluded, while zero
 * remains a valid observation.
 */
export function aggregateTrainingMetrics(
  games: readonly TrainingMetricGame[],
): Record<string, TrainingMetricAggregate> {
  const samples = Object.fromEntries(
    METRIC_IDS.map((metricId) => [metricId, [] as number[]]),
  ) as Record<MetricId, number[]>;
  let pooledDeaths = 0;
  let pooledMinutes = 0;
  let pooledDeathCount = 0;

  for (const game of games) {
    const values = metricValues(game);
    for (const metricId of METRIC_IDS) {
      if (metricId === "deathsPer30Minutes") continue;
      const value = values[metricId];
      if (value !== null && Number.isFinite(value)) samples[metricId].push(value);
    }

    const deaths = participantNumber(game.participant, "deaths");
    const durationSeconds = finiteNumber(game.durationSeconds);
    if (deaths !== null && durationSeconds !== null && durationSeconds > 0) {
      pooledDeaths += deaths;
      pooledMinutes += durationSeconds / 60;
      pooledDeathCount += 1;
    }
  }

  const result: Record<string, TrainingMetricAggregate> = {};
  for (const metricId of METRIC_IDS) {
    if (metricId === "deathsPer30Minutes") {
      result[metricId] = {
        value: pooledMinutes > 0 ? roundSix((30 * pooledDeaths) / pooledMinutes) : null,
        count: pooledDeathCount,
      };
      continue;
    }
    const values = samples[metricId];
    const average = values.length > 0
      ? roundSix(values.reduce((total, value) => total + value, 0) / values.length)
      : null;
    result[metricId] = { value: average, count: values.length };
  }
  return result;
}
