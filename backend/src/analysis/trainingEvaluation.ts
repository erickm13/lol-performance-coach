import { and, desc, eq, sql } from "npm:drizzle-orm@^0.36.0";
import { db } from "../db/client.ts";
import { matches, riotAccounts, trainingEvaluations } from "../db/schema.ts";
import {
  getLeagueEntriesByPuuid,
  getMatchById,
  getMatchIdsByPuuid,
  type RiotLeagueEntry,
  type RiotMatch,
} from "../riot/client.ts";
import {
  buildTrainingMetricSnapshot,
  buildTrainingReview,
  getRankEligibility,
  normalizePreferredRole,
  planTrainingGoals,
  type RankEligibility,
  REQUIRED_TRAINING_MATCHES,
  selectTrainingWindow,
  TRAINING_BENCHMARKS,
  TRAINING_ROLES,
  type TrainingGoal,
  type TrainingMetricValue,
  type TrainingReviewItem,
  type TrainingRole,
} from "./trainingEvaluationCore.ts";
import type { TrainingMetricGame } from "./trainingMetricValues.ts";

const QUEUE_ID = 420;
const MINIMUM_GAME_SECONDS = 900;
const MAX_HISTORY_IDS_TO_SCAN = 500;
const MATCH_ID_PAGE_SIZE = 100;
const MAX_CONCURRENCY_RESCANS = 3;

export type TrainingEvaluationMatch = {
  riotMatchId: string;
  champion: string;
  role: string;
  playedAt: string;
  durationSeconds: number;
  win: boolean;
};

export type TrainingEvaluationHistoryItem = {
  id: string;
  role: string;
  tier: string;
  targetTier: string;
  createdAt: string;
  matchCount: number;
  goalCount: number;
  metCount: number;
};

export type TrainingEvaluationCurrent = {
  id: string;
  role: string;
  tier: string;
  targetTier: string;
  createdAt: string;
  benchmarkVersion: string;
  previousEvaluationId: string | null;
  metrics: Record<string, TrainingMetricValue>;
  goals: TrainingGoal[];
  review: TrainingReviewItem[];
  matches: TrainingEvaluationMatch[];
};

export type TrainingEvaluationDTO = {
  linked: boolean;
  role: TrainingRole | null;
  preferredRole: TrainingRole | null;
  roles: typeof TRAINING_ROLES;
  eligibility: RankEligibility | {
    status: "unlinked";
    tier: null;
    targetTier: null;
    message: string;
  };
  sample: {
    count: number;
    required: number;
    scanned: number;
    limited: boolean;
    kind: "baseline" | "reevaluation";
  };
  current: TrainingEvaluationCurrent | null;
  history: TrainingEvaluationHistoryItem[];
  outcome:
    | "loaded"
    | "created"
    | "reviewed"
    | "unchanged"
    | "insufficient_matches"
    | "scan_limit";
  message?: string;
};

type RawParticipant = Record<string, unknown> & {
  puuid?: string;
  teamPosition?: string;
  championName?: string;
  teamId?: number;
  win?: boolean;
};

type RawMatchDetail = {
  metadata?: { matchId?: string };
  info: {
    queueId: number;
    gameCreation: number;
    gameDuration: number;
    gameVersion?: string;
    participants: RawParticipant[];
  };
};

export type TrainingEvaluationDependencies = {
  getLeagueEntries: (puuid: string) => Promise<RiotLeagueEntry[]>;
  getMatchIds: (
    puuid: string,
    start: number,
    count: number,
    queueId: number,
  ) => Promise<string[]>;
  getMatch: (riotMatchId: string) => Promise<RiotMatch>;
  now: () => Date;
};

const DEFAULT_DEPENDENCIES: TrainingEvaluationDependencies = {
  getLeagueEntries: (puuid) => getLeagueEntriesByPuuid(puuid),
  getMatchIds: (puuid, start, count, queueId) =>
    getMatchIdsByPuuid(puuid, count, fetch, {
      start,
      queueId,
      bulk: true,
    }),
  getMatch: (riotMatchId) => getMatchById(riotMatchId, fetch, { bulk: true }),
  now: () => new Date(),
};

type StoredEvaluation = typeof trainingEvaluations.$inferSelect;
type ScannedMatch = {
  id: string;
  detail: RawMatchDetail;
  participant: RawParticipant;
  playedAt: Date;
};

type ScanResult = {
  selected: ScannedMatch[];
  eligibleCount: number;
  scanned: number;
  limited: boolean;
};

type CurrentBoundary = { playedAt: number; riotMatchId: string } | null;

export class TrainingEvaluationRaceError extends Error {}
export class InvalidTrainingMatchError extends Error {}

function compareStoredWindowEnd(
  a: StoredEvaluation,
  b: StoredEvaluation,
): number {
  return b.windowEnd.getTime() - a.windowEnd.getTime() ||
    b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);
}

/** Order rows by the append-only previousEvaluationId chain, including equal-time windows. */
function orderEvaluationChain(
  rows: readonly StoredEvaluation[],
): StoredEvaluation[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const hasChild = new Set(
    rows.flatMap((row) =>
      row.previousEvaluationId ? [row.previousEvaluationId] : []
    ),
  );
  const leaves = rows.filter((row) => !hasChild.has(row.id)).sort(
    compareStoredWindowEnd,
  );
  const ordered: StoredEvaluation[] = [];
  const visited = new Set<string>();
  for (const leaf of leaves) {
    let row: StoredEvaluation | undefined = leaf;
    while (row && !visited.has(row.id)) {
      ordered.push(row);
      visited.add(row.id);
      row = row.previousEvaluationId
        ? byId.get(row.previousEvaluationId)
        : undefined;
    }
  }
  ordered.push(
    ...rows.filter((row) => !visited.has(row.id)).sort(
      compareStoredWindowEnd,
    ),
  );
  return ordered;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseRawMatch(value: unknown): RawMatchDetail | null {
  const root = asRecord(value);
  const info = asRecord(root?.info);
  const participants = info?.participants;
  if (
    typeof info?.queueId !== "number" ||
    typeof info.gameCreation !== "number" ||
    typeof info.gameDuration !== "number" ||
    !Array.isArray(participants)
  ) return null;
  const metadata = asRecord(root?.metadata);
  return {
    ...(typeof metadata?.matchId === "string"
      ? { metadata: { matchId: metadata.matchId } }
      : {}),
    info: {
      queueId: info.queueId,
      gameCreation: info.gameCreation,
      gameDuration: info.gameDuration,
      gameVersion: typeof info.gameVersion === "string"
        ? info.gameVersion
        : undefined,
      participants: participants.flatMap((item) => {
        const participant = asRecord(item);
        return participant ? [participant as RawParticipant] : [];
      }),
    },
  };
}

function storedGoals(row: StoredEvaluation | null): TrainingGoal[] {
  return Array.isArray(row?.goalsSnapshot)
    ? row.goalsSnapshot as unknown as TrainingGoal[]
    : [];
}

function storedMatches(
  row: StoredEvaluation | null,
): TrainingEvaluationMatch[] {
  return Array.isArray(row?.matchesSnapshot)
    ? row.matchesSnapshot as unknown as TrainingEvaluationMatch[]
    : [];
}

function storedMetrics(
  row: StoredEvaluation | null,
): Record<string, TrainingMetricValue> {
  const value = asRecord(row?.metricsSnapshot);
  return value ? value as Record<string, TrainingMetricValue> : {};
}

function currentFromRow(
  row: StoredEvaluation | null,
): TrainingEvaluationCurrent | null {
  if (!row) return null;
  return {
    id: row.id,
    role: row.role,
    tier: row.tier,
    targetTier: row.targetTier,
    createdAt: row.createdAt.toISOString(),
    benchmarkVersion: row.benchmarkVersion,
    previousEvaluationId: row.previousEvaluationId,
    metrics: storedMetrics(row),
    goals: storedGoals(row),
    review: Array.isArray(row.reviewSnapshot)
      ? row.reviewSnapshot as unknown as TrainingReviewItem[]
      : [],
    matches: storedMatches(row),
  };
}

function historyItem(row: StoredEvaluation): TrainingEvaluationHistoryItem {
  const reviews = Array.isArray(row.reviewSnapshot)
    ? row.reviewSnapshot as Array<{ status?: string }>
    : [];
  return {
    id: row.id,
    role: row.role,
    tier: row.tier,
    targetTier: row.targetTier,
    createdAt: row.createdAt.toISOString(),
    matchCount: Array.isArray(row.matchIds) ? row.matchIds.length : 0,
    goalCount: Array.isArray(row.goalsSnapshot) ? row.goalsSnapshot.length : 0,
    metCount: reviews.filter((item) => item.status === "met").length,
  };
}

function messageForOutcome(
  outcome: TrainingEvaluationDTO["outcome"],
  roleLabel: string,
  sampleCount: number,
): string | undefined {
  switch (outcome) {
    case "created":
      return `Creamos tu evaluación inicial de ${roleLabel} con 10 partidas clasificatorias válidas.`;
    case "reviewed":
      return `Revisamos tus objetivos de ${roleLabel} con 10 partidas nuevas.`;
    case "unchanged":
      return sampleCount > 0
        ? `Encontramos ${sampleCount} partidas nuevas de ${roleLabel}; hacen falta 10 para revisar tus objetivos.`
        : `Aún no hay 10 partidas nuevas de ${roleLabel} para revisar tus objetivos.`;
    case "insufficient_matches":
      return `Encontramos ${sampleCount} partidas clasificatorias válidas de ${roleLabel}; hacen falta 10 para crear la evaluación.`;
    case "scan_limit":
      return `Revisamos hasta 500 partidas de historial y no pudimos confirmar una ventana completa de ${roleLabel}. Sincroniza más adelante para continuar.`;
    case "loaded":
      return undefined;
  }
}

function sampleKind(row: StoredEvaluation | null): "baseline" | "reevaluation" {
  return row?.previousEvaluationId ? "reevaluation" : "baseline";
}

export function unlinkedTrainingEvaluation(
  role: TrainingRole | null,
  preferredRole: unknown = null,
): TrainingEvaluationDTO {
  return {
    linked: false,
    role,
    preferredRole: normalizePreferredRole(preferredRole),
    roles: TRAINING_ROLES,
    eligibility: {
      status: "unlinked",
      tier: null,
      targetTier: null,
      message:
        "Vincula una cuenta de Riot para evaluar tu progreso clasificatorio.",
    },
    sample: {
      count: 0,
      required: REQUIRED_TRAINING_MATCHES,
      scanned: 0,
      limited: false,
      kind: "baseline",
    },
    current: null,
    history: [],
    outcome: "loaded",
  };
}

async function listEvaluations(
  riotAccountId: string,
  role: TrainingRole,
): Promise<StoredEvaluation[]> {
  const rows = await db.select().from(trainingEvaluations).where(
    and(
      eq(trainingEvaluations.riotAccountId, riotAccountId),
      eq(trainingEvaluations.role, role),
    ),
  ).orderBy(
    desc(trainingEvaluations.windowEnd),
    desc(trainingEvaluations.createdAt),
    desc(trainingEvaluations.id),
  );
  return orderEvaluationChain(rows);
}

export async function loadTrainingEvaluation(
  riotAccountId: string,
  role: TrainingRole | null,
  preferredRole: unknown = null,
  options: {
    outcome?: TrainingEvaluationDTO["outcome"];
    sample?: Partial<TrainingEvaluationDTO["sample"]>;
    message?: string;
  } = {},
): Promise<TrainingEvaluationDTO> {
  const [account] = await db.select({ soloTier: riotAccounts.soloTier }).from(
    riotAccounts,
  ).where(eq(riotAccounts.id, riotAccountId)).limit(1);
  const eligibility = getRankEligibility(account?.soloTier ?? null);
  const rows = role ? await listEvaluations(riotAccountId, role) : [];
  const latest = rows[0] ?? null;
  const current = currentFromRow(latest);
  const kind = sampleKind(latest);
  const sample = {
    count: latest?.matchIds.length ?? 0,
    required: REQUIRED_TRAINING_MATCHES,
    scanned: 0,
    limited: false,
    kind,
    ...options.sample,
  };
  const roleLabel = role
    ? TRAINING_ROLES.find((item) => item.id === role)?.label ?? role
    : "rol";
  return {
    linked: true,
    role,
    preferredRole: normalizePreferredRole(preferredRole),
    roles: TRAINING_ROLES,
    eligibility,
    sample,
    current,
    history: rows.map(historyItem),
    outcome: options.outcome ?? "loaded",
    ...(options.message ?? messageForOutcome(
        options.outcome ?? "loaded",
        roleLabel,
        sample.count,
      )
      ? {
        message: options.message ?? messageForOutcome(
          options.outcome ?? "loaded",
          roleLabel,
          sample.count,
        ),
      }
      : {}),
  };
}

async function saveSoloRank(
  riotAccountId: string,
  entries: RiotLeagueEntry[],
  now: Date,
): Promise<RankEligibility> {
  if (!Array.isArray(entries)) {
    throw new Error("Riot devolvió una respuesta de clasificación inválida");
  }
  const solo = entries.find((entry) => entry.queueType === "RANKED_SOLO_5x5");
  const tier = solo && typeof solo.tier === "string" &&
      [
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
      ].includes(solo.tier)
    ? solo.tier
    : null;
  await db.update(riotAccounts).set({
    rankUpdatedAt: now,
    soloTier: tier,
    soloRank: tier && typeof solo?.rank === "string" ? solo.rank : null,
    soloLp: tier && Number.isInteger(solo?.leaguePoints)
      ? solo!.leaguePoints
      : null,
    soloWins: tier && Number.isInteger(solo?.wins) ? solo!.wins : null,
    soloLosses: tier && Number.isInteger(solo?.losses) ? solo!.losses : null,
  }).where(eq(riotAccounts.id, riotAccountId));
  return getRankEligibility(tier);
}

function getCurrentBoundary(row: StoredEvaluation | null): CurrentBoundary {
  const windowMatches = storedMatches(row).filter((match) =>
    typeof match.riotMatchId === "string" &&
    typeof match.playedAt === "string" &&
    Number.isFinite(Date.parse(match.playedAt))
  );
  if (windowMatches.length === 0) return null;
  windowMatches.sort((a, b) =>
    Date.parse(a.playedAt) - Date.parse(b.playedAt) ||
    a.riotMatchId.localeCompare(b.riotMatchId)
  );
  const last = windowMatches[windowMatches.length - 1];
  return { playedAt: Date.parse(last.playedAt), riotMatchId: last.riotMatchId };
}

function tupleCompare(
  left: { playedAt: number; riotMatchId: string },
  right: { playedAt: number; riotMatchId: string },
): number {
  return left.playedAt - right.playedAt ||
    left.riotMatchId.localeCompare(right.riotMatchId);
}

async function getCachedOrFetchMatch(
  riotMatchId: string,
  puuid: string,
  dependencies: TrainingEvaluationDependencies,
): Promise<RawMatchDetail | null> {
  const [cached] = await db.select({ rawDetail: matches.rawDetail }).from(
    matches,
  )
    .where(eq(matches.riotMatchId, riotMatchId)).limit(1);
  let detail = parseRawMatch(cached?.rawDetail);
  if (
    detail && (
      (detail.metadata?.matchId !== undefined &&
        detail.metadata.matchId !== riotMatchId) ||
      !detail.info.participants.some((item) => item.puuid === puuid)
    )
  ) {
    // A shared raw cache entry is usable only if both identities match the
    // by-PUUID list request.
    detail = null;
  }
  if (!detail) {
    const fetched = await dependencies.getMatch(riotMatchId);
    detail = parseRawMatch(fetched);
    if (!detail) {
      throw new InvalidTrainingMatchError("Detalle de partida inválido");
    }
    if (
      detail.metadata?.matchId !== undefined &&
      detail.metadata.matchId !== riotMatchId
    ) {
      throw new InvalidTrainingMatchError(
        "Riot devolvió un detalle con otro ID de partida",
      );
    }
    if (!detail.info.participants.some((item) => item.puuid === puuid)) {
      // Do not cache a detail that belongs to another account. The fixture is
      // otherwise structurally valid, so skip this non-eligible history row.
      return null;
    }
    const game = detail.info;
    const gameCreation = new Date(game.gameCreation);
    if (!Number.isFinite(gameCreation.getTime())) {
      throw new InvalidTrainingMatchError("Fecha de partida inválida");
    }
    const values = {
      riotMatchId,
      rawDetail: fetched,
      patchVersion: game.gameVersion ?? null,
      queueId: game.queueId,
      gameCreation,
      gameDurationSeconds: game.gameDuration,
    };
    const [existing] = await db.select({ id: matches.id }).from(matches).where(
      eq(matches.riotMatchId, riotMatchId),
    ).limit(1);
    if (existing) {
      await db.update(matches).set(values).where(eq(matches.id, existing.id));
    } else {
      await db.insert(matches).values(values).onConflictDoNothing({
        target: matches.riotMatchId,
      });
      const [createdOrRaced] = await db.select({ id: matches.id }).from(matches)
        .where(eq(matches.riotMatchId, riotMatchId)).limit(1);
      if (createdOrRaced) {
        await db.update(matches).set(values).where(
          eq(matches.id, createdOrRaced.id),
        );
      }
    }
  }
  return detail;
}

function metricGame(
  detail: RawMatchDetail,
  participant: RawParticipant,
): TrainingMetricGame {
  const team = detail.info.participants.filter((other) =>
    other.teamId === participant.teamId
  );
  const teamKills = team.every((member) => typeof member.kills === "number")
    ? team.reduce((sum, member) => sum + (member.kills as number), 0)
    : null;
  const teamDamage =
    team.every((member) =>
        typeof member.totalDamageDealtToChampions === "number"
      )
      ? team.reduce(
        (sum, member) => sum + (member.totalDamageDealtToChampions as number),
        0,
      )
      : null;
  return {
    durationSeconds: detail.info.gameDuration,
    participant,
    teamKills,
    teamDamage: teamDamage && teamDamage > 0 ? teamDamage : null,
  };
}

async function scanEligibleMatches(
  puuid: string,
  role: TrainingRole,
  previousRows: readonly StoredEvaluation[],
  dependencies: TrainingEvaluationDependencies,
): Promise<ScanResult> {
  const latest = previousRows[0] ?? null;
  const boundary = getCurrentBoundary(latest);
  const usedIds = new Set(
    previousRows.flatMap((row) =>
      Array.isArray(row.matchIds) ? row.matchIds : []
    ),
  );
  const candidates = new Map<string, ScannedMatch>();
  let scanned = 0;
  let start = 0;
  let exhausted = false;
  let stoppedAtBoundary = false;
  let stoppedAtLatestCutoff = false;

  while (scanned < MAX_HISTORY_IDS_TO_SCAN) {
    const pageSize = Math.min(
      MATCH_ID_PAGE_SIZE,
      MAX_HISTORY_IDS_TO_SCAN - scanned,
    );
    const ids = await dependencies.getMatchIds(
      puuid,
      start,
      pageSize,
      QUEUE_ID,
    );
    if (!Array.isArray(ids)) {
      throw new Error("Riot devolvió una lista de partidas inválida");
    }
    if (ids.length === 0) {
      exhausted = true;
      break;
    }

    for (const id of ids) {
      scanned++;
      if (typeof id !== "string" || id.length === 0) continue;
      if (candidates.has(id)) continue;
      const detail = await getCachedOrFetchMatch(id, puuid, dependencies);
      if (!detail) continue;
      const game = detail.info;
      const playedAt = new Date(game.gameCreation);
      if (!Number.isFinite(playedAt.getTime())) {
        throw new InvalidTrainingMatchError("Fecha de partida inválida");
      }
      const order = { playedAt: playedAt.getTime(), riotMatchId: id };

      if (boundary && order.playedAt < boundary.playedAt) {
        stoppedAtBoundary = true;
        break;
      }

      if (!boundary && candidates.size >= REQUIRED_TRAINING_MATCHES) {
        const latestTen = selectTrainingWindow(
          [...candidates.values()],
          "baseline",
        );
        const cutoff = latestTen[0].playedAt.getTime();
        // Continue through the cutoff timestamp so equal-time match IDs are
        // included in stable tie-breaking before the top ten are selected.
        if (playedAt.getTime() < cutoff) {
          stoppedAtLatestCutoff = true;
          break;
        }
      }

      if (boundary && usedIds.has(id)) {
        // The full timestamp tie group is scanned before ending at the current
        // window. This makes the public match ID a deterministic time tie-break.
        continue;
      }

      if (boundary && tupleCompare(order, boundary) <= 0) continue;

      if (
        game.queueId !== QUEUE_ID || game.gameDuration < MINIMUM_GAME_SECONDS
      ) continue;
      const participant = game.participants.find((item) =>
        item.puuid === puuid
      );
      if (!participant || participant.teamPosition !== role) continue;
      candidates.set(id, { id, detail, participant, playedAt });
    }

    if (stoppedAtBoundary || stoppedAtLatestCutoff) break;
    start += ids.length;
    if (ids.length < pageSize) {
      exhausted = true;
      break;
    }
  }

  const limited = scanned >= MAX_HISTORY_IDS_TO_SCAN && !exhausted &&
    !stoppedAtBoundary && !stoppedAtLatestCutoff;
  const kind = boundary ? "reevaluation" : "baseline";
  const selected = boundary
    ? ((stoppedAtBoundary || exhausted) && !limited
      ? selectTrainingWindow([...candidates.values()], kind)
      : [])
    : selectTrainingWindow([...candidates.values()], kind);
  return { selected, eligibleCount: candidates.size, scanned, limited };
}

function windowKey(matchesInWindow: readonly ScannedMatch[]): string {
  return matchesInWindow.map((match) => match.id).join("|");
}

function matchSnapshot(
  match: ScannedMatch,
  role: TrainingRole,
): TrainingEvaluationMatch {
  return {
    riotMatchId: match.id,
    champion: typeof match.participant.championName === "string"
      ? match.participant.championName
      : "Unknown",
    role,
    playedAt: match.playedAt.toISOString(),
    durationSeconds: match.detail.info.gameDuration,
    win: match.participant.win === true,
  };
}

function evaluationValues(input: {
  role: TrainingRole;
  rank: RankEligibility;
  previous: StoredEvaluation | null;
  selected: readonly ScannedMatch[];
  key: string;
  now: Date;
}) {
  const games = input.selected.map((match) =>
    metricGame(match.detail, match.participant)
  );
  const metrics = buildTrainingMetricSnapshot(
    games,
    input.role,
    input.rank.targetTier!,
  );
  const previousGoals = storedGoals(input.previous);
  const review = input.previous
    ? buildTrainingReview(previousGoals, metrics)
    : [];
  const goals = planTrainingGoals({
    role: input.role,
    referenceTier: input.rank.targetTier!,
    currentMetrics: metrics,
    previousGoals,
    review,
    windowKey: input.key,
  });
  const chronologicallyOrdered = [...input.selected].sort((a, b) =>
    a.playedAt.getTime() - b.playedAt.getTime() || a.id.localeCompare(b.id)
  );
  return {
    riotAccountId: input.previous?.riotAccountId,
    role: input.role,
    tier: input.rank.tier!,
    targetTier: input.rank.targetTier!,
    benchmarkVersion: TRAINING_BENCHMARKS.version,
    benchmarkHash: TRAINING_BENCHMARKS.source.contentSha256,
    previousEvaluationId: input.previous?.id ?? null,
    windowKey: input.key,
    windowStart: chronologicallyOrdered[0].playedAt,
    windowEnd:
      chronologicallyOrdered[chronologicallyOrdered.length - 1].playedAt,
    matchIds: chronologicallyOrdered.map((match) => match.id),
    matchesSnapshot: chronologicallyOrdered.map((match) =>
      matchSnapshot(match, input.role)
    ),
    metricsSnapshot: metrics,
    goalsSnapshot: goals,
    reviewSnapshot: review,
    createdAt: input.now,
  };
}

async function commitWindow(input: {
  riotAccountId: string;
  role: TrainingRole;
  observedPreviousId: string | null;
  selected: readonly ScannedMatch[];
  rank: RankEligibility;
  now: Date;
}): Promise<
  | { kind: "created" | "reviewed" | "duplicate"; row: StoredEvaluation }
  | { kind: "stale"; latestId: string | null }
> {
  const key = windowKey(input.selected);
  return await db.transaction(async (tx) => {
    await tx.execute(
      // Serialize cycles per account before re-reading role history.
      // The lock is held only during local database work, never Riot calls.
      sql`
        select id from ${riotAccounts}
        where ${riotAccounts.id} = ${input.riotAccountId}
        for update
      `,
    );
    const queriedRows = await tx.select().from(trainingEvaluations).where(
      and(
        eq(trainingEvaluations.riotAccountId, input.riotAccountId),
        eq(trainingEvaluations.role, input.role),
      ),
    ).orderBy(
      desc(trainingEvaluations.windowEnd),
      desc(trainingEvaluations.createdAt),
      desc(trainingEvaluations.id),
    );
    const rows = orderEvaluationChain(queriedRows);
    const latest = rows[0] ?? null;
    const [alreadyCreated] = await tx.select().from(trainingEvaluations).where(
      and(
        eq(trainingEvaluations.riotAccountId, input.riotAccountId),
        eq(trainingEvaluations.role, input.role),
        eq(trainingEvaluations.windowKey, key),
      ),
    ).limit(1);
    if (alreadyCreated) {
      return { kind: "duplicate", row: latest ?? alreadyCreated };
    }
    if ((latest?.id ?? null) !== input.observedPreviousId) {
      return { kind: "stale", latestId: latest?.id ?? null };
    }
    const usedIds = new Set(
      rows.flatMap((row) => Array.isArray(row.matchIds) ? row.matchIds : []),
    );
    if (input.selected.some((match) => usedIds.has(match.id))) {
      return { kind: "stale", latestId: latest?.id ?? null };
    }

    const values = evaluationValues({
      role: input.role,
      rank: input.rank,
      previous: latest,
      selected: input.selected,
      key,
      now: input.now,
    });
    const [created] = await tx.insert(trainingEvaluations).values({
      ...values,
      riotAccountId: input.riotAccountId,
    }).onConflictDoNothing({
      target: [
        trainingEvaluations.riotAccountId,
        trainingEvaluations.role,
        trainingEvaluations.windowKey,
      ],
    }).returning();
    if (created) {
      return { kind: latest ? "reviewed" : "created", row: created };
    }
    const [raced] = await tx.select().from(trainingEvaluations).where(
      and(
        eq(trainingEvaluations.riotAccountId, input.riotAccountId),
        eq(trainingEvaluations.role, input.role),
        eq(trainingEvaluations.windowKey, key),
      ),
    ).limit(1);
    if (raced) return { kind: "duplicate", row: raced };
    throw new Error("No se pudo guardar la evaluación");
  });
}

async function inspectNoWindow(input: {
  riotAccountId: string;
  role: TrainingRole;
  observedPreviousId: string | null;
}): Promise<{ stale: boolean; latest: StoredEvaluation | null }> {
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`
        select id from ${riotAccounts}
        where ${riotAccounts.id} = ${input.riotAccountId}
        for update
      `,
    );
    const queriedRows = await tx.select().from(trainingEvaluations).where(
      and(
        eq(trainingEvaluations.riotAccountId, input.riotAccountId),
        eq(trainingEvaluations.role, input.role),
      ),
    ).orderBy(
      desc(trainingEvaluations.windowEnd),
      desc(trainingEvaluations.createdAt),
      desc(trainingEvaluations.id),
    );
    const rows = orderEvaluationChain(queriedRows);
    const latest = rows[0] ?? null;
    return {
      stale: (latest?.id ?? null) !== input.observedPreviousId,
      latest,
    };
  });
}

/** Create one append-only baseline/review window after fetching Riot data outside the transaction. */
export async function createTrainingEvaluation(
  riotAccountId: string,
  role: TrainingRole,
  preferredRole: unknown = null,
  dependencies: TrainingEvaluationDependencies = DEFAULT_DEPENDENCIES,
): Promise<TrainingEvaluationDTO> {
  const [account] = await db.select({
    puuid: riotAccounts.puuid,
  }).from(riotAccounts).where(eq(riotAccounts.id, riotAccountId)).limit(1);
  if (!account) return unlinkedTrainingEvaluation(role, preferredRole);

  const rankEntries = await dependencies.getLeagueEntries(account.puuid);
  const rank = await saveSoloRank(
    riotAccountId,
    rankEntries,
    dependencies.now(),
  );
  if (rank.status !== "eligible") {
    return await loadTrainingEvaluation(riotAccountId, role, preferredRole, {
      outcome: "loaded",
    });
  }

  for (let rescan = 0; rescan < MAX_CONCURRENCY_RESCANS; rescan++) {
    const previousRows = await listEvaluations(riotAccountId, role);
    const previous = previousRows[0] ?? null;
    const scan = await scanEligibleMatches(
      account.puuid,
      role,
      previousRows,
      dependencies,
    );
    if (scan.selected.length === REQUIRED_TRAINING_MATCHES) {
      const result = await commitWindow({
        riotAccountId,
        role,
        observedPreviousId: previous?.id ?? null,
        selected: scan.selected,
        rank,
        now: dependencies.now(),
      });
      if (result.kind === "stale") continue;
      const kind = result.kind === "created"
        ? "created"
        : result.kind === "reviewed"
        ? "reviewed"
        : "unchanged";
      const roleLabel = TRAINING_ROLES.find((item) =>
        item.id === role
      )?.label ?? role;
      return await loadTrainingEvaluation(riotAccountId, role, preferredRole, {
        outcome: kind,
        sample: {
          count: REQUIRED_TRAINING_MATCHES,
          scanned: scan.scanned,
          limited: false,
          kind: result.row.previousEvaluationId ? "reevaluation" : "baseline",
        },
        message: kind === "created"
          ? `Creamos tu evaluación inicial de ${roleLabel} con 10 partidas clasificatorias válidas.`
          : kind === "reviewed"
          ? `Revisamos tus objetivos de ${roleLabel} con 10 partidas nuevas.`
          : `Esa ventana de ${roleLabel} ya fue evaluada; se conservó una sola evaluación.`,
      });
    }

    const check = await inspectNoWindow({
      riotAccountId,
      role,
      observedPreviousId: previous?.id ?? null,
    });
    if (check.stale) continue;
    const roleLabel = TRAINING_ROLES.find((item) => item.id === role)?.label ??
      role;
    const current = check.latest;
    const outcome: TrainingEvaluationDTO["outcome"] = scan.limited
      ? "scan_limit"
      : current
      ? "unchanged"
      : "insufficient_matches";
    const message = messageForOutcome(outcome, roleLabel, scan.eligibleCount);
    return await loadTrainingEvaluation(riotAccountId, role, preferredRole, {
      outcome,
      sample: {
        count: scan.eligibleCount,
        scanned: scan.scanned,
        limited: scan.limited,
        kind: current ? "reevaluation" : "baseline",
      },
      message,
    });
  }
  throw new TrainingEvaluationRaceError(
    "La ventana cambió varias veces durante la evaluación",
  );
}
