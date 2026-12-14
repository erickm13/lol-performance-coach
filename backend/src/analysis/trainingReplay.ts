import { and, asc, desc, eq, sql } from "npm:drizzle-orm@^0.36.0";
import { db } from "../db/client.ts";
import {
  matches,
  playerProfiles,
  riotAccounts,
  trainingReplayEvaluations,
  trainingReplays,
} from "../db/schema.ts";
import {
  getAccountByRiotId,
  getLeagueEntriesByPuuid,
  getMatchById,
  getMatchIdsByPuuid,
  RiotNotFoundError,
  RiotRateLimitError,
  type RiotLeagueEntry,
  type RiotMatch,
  type RiotAccount,
} from "../riot/client.ts";
import {
  buildTrainingMetricSnapshot,
  buildTrainingReview,
  getRankEligibility,
  isTrainingRole,
  planTrainingGoals,
  REQUIRED_TRAINING_MATCHES,
  TRAINING_BENCHMARKS,
  TRAINING_ROLES,
  type RankEligibility,
  type TrainingGoal,
  type TrainingMetricValue,
  type TrainingReviewItem,
  type TrainingRole,
} from "./trainingEvaluationCore.ts";
import type {
  TrainingEvaluationCurrent,
  TrainingEvaluationHistoryItem,
  TrainingEvaluationMatch,
} from "./trainingEvaluation.ts";
import type { TrainingMetricGame } from "./trainingMetricValues.ts";

export const TRAINING_REPLAY_REQUIRED_MATCHES = 30;
export const TRAINING_REPLAY_BLOCK_SIZE = 10;
export const TRAINING_REPLAY_SCAN_LIMIT = 500;
const RIOT_PAGE_SIZE = 100;
const RANKED_SOLO_QUEUE = 420;
const MINIMUM_GAME_SECONDS = 900;

export type TrainingReplayStatus =
  | "collecting"
  | "ready"
  | "insufficient"
  | "failed"
  | "complete";
export type TrainingReplayRoleSource = "profile_primary" | "user_selected";

type ReplayMatchSnapshot = {
  riotMatchId: string;
  playedAt: string;
  durationSeconds: number;
  queueId: number;
  gameVersion: string | null;
  champion: string;
  role: TrainingRole;
  win: boolean;
  participantStats: Record<string, unknown>;
  teamKills: number | null;
  teamDamage: number | null;
};

type ReplayEligibility = RankEligibility | {
  status: "unlinked";
  tier: null;
  targetTier: null;
  message: string;
};

type ReplayBlockDTO = {
  index: 1 | 2 | 3;
  count: number;
  firstPlayedAt: string | null;
  lastPlayedAt: string | null;
  evaluated: boolean;
};

type ReplaySessionDTO = {
  id: string;
  role: TrainingRole;
  roleSource: TrainingReplayRoleSource;
  sourceName: string;
  sourceQueueId: number;
  referenceQueueId: number;
  treatAsSoloQ: boolean;
  sourceTier: string | null;
  evaluationTier: string;
  targetTier: string;
  benchmarkVersion: string;
  sourceHash: string | null;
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
  blocks: ReplayBlockDTO[];
  evaluatedBlocks: number;
  nextBlock: 1 | 2 | 3 | null;
  current: TrainingEvaluationCurrent | null;
  history: TrainingEvaluationHistoryItem[];
  message?: string;
};

export type TrainingReplayDTO = {
  enabled: boolean;
  linked: boolean;
  preferredRole: TrainingRole | null;
  roles: typeof TRAINING_ROLES;
  eligibility?: ReplayEligibility;
  replay: ReplaySessionDTO | null;
  message?: string;
};

export type TrainingReplayDependencies = {
  getSourceAccount: (gameName: string, tagLine: string) => Promise<RiotAccount>;
  getLeagueEntries: (puuid: string) => Promise<RiotLeagueEntry[]>;
  getMatchIds: (
    puuid: string,
    start: number,
    count: number,
    queueId: number,
  ) => Promise<string[]>;
  getMatch: (riotMatchId: string) => Promise<RiotMatch>;
  now: () => Date;
  exportReplay: (value: ReplayExport) => Promise<void>;
};

type ReplayExport = {
  manifest: Record<string, unknown>;
  blocks: Array<Record<string, unknown>>;
  evaluations: Array<Record<string, unknown>>;
};

const fetchWithTimeout: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(10_000) });

async function writeReplayExport(value: ReplayExport): Promise<void> {
  const replayId = String(value.manifest.id ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(replayId)) return;
  const directory = new URL(
    `../../../output/local-runtime/training-replays/${replayId}/`,
    import.meta.url,
  );
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(
    new URL("manifest.json", directory),
    `${JSON.stringify(value.manifest, null, 2)}\n`,
  );
  await Deno.writeTextFile(
    new URL("blocks.json", directory),
    `${JSON.stringify(value.blocks, null, 2)}\n`,
  );
  await Deno.writeTextFile(
    new URL("evaluations.json", directory),
    `${JSON.stringify(value.evaluations, null, 2)}\n`,
  );
}

const DEFAULT_DEPENDENCIES: TrainingReplayDependencies = {
  getSourceAccount: (gameName, tagLine) =>
    getAccountByRiotId(gameName, tagLine, fetchWithTimeout, { bulk: true }),
  getLeagueEntries: (puuid) =>
    getLeagueEntriesByPuuid(puuid, fetchWithTimeout, { bulk: true }),
  getMatchIds: (puuid, start, count, queueId) =>
    getMatchIdsByPuuid(puuid, count, fetchWithTimeout, {
      start,
      queueId,
      bulk: true,
    }),
  getMatch: (riotMatchId) =>
    getMatchById(riotMatchId, fetchWithTimeout, { bulk: true }),
  now: () => new Date(),
  exportReplay: writeReplayExport,
};

type ReplayRow = typeof trainingReplays.$inferSelect;
type EvaluationRow = typeof trainingReplayEvaluations.$inferSelect;

export class ReplayRoleSelectionError extends Error {}
export class ReplaySourceSelectionError extends Error {}
export class ReplaySourceConflictError extends Error {}
export class ReplaySourceNotFoundError extends Error {}
export class ReplayNotFoundError extends Error {}
export class ReplayNotReadyError extends Error {}
export class ReplayBlockOrderError extends Error {
  nextBlock: number;

  constructor(nextBlock: number) {
    super("Replay blocks must be evaluated in order");
    this.nextBlock = nextBlock;
  }
}
export class TrainingReplayUpstreamError extends Error {
  retryAfterSeconds: number | null;

  constructor(retryAfterSeconds: number | null = null) {
    super("Riot replay collection failed");
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function replayFeatureEnabled(): boolean {
  return Deno.env.get("ENABLE_TRAINING_REPLAY") === "true" &&
    Deno.env.get("DENO_ENV") !== "production";
}

export function trainingReplayDisabledDTO(): TrainingReplayDTO {
  return {
    enabled: false,
    linked: false,
    preferredRole: null,
    roles: TRAINING_ROLES,
    replay: null,
    message: "La repetición histórica está desactivada en este entorno.",
  };
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function matchSnapshots(row: ReplayRow): ReplayMatchSnapshot[] {
  return Array.isArray(row.matchesSnapshot)
    ? row.matchesSnapshot.flatMap((item) => {
      const value = recordValue(item);
      if (
        typeof value.riotMatchId !== "string" ||
        typeof value.playedAt !== "string" ||
        typeof value.durationSeconds !== "number" ||
        typeof value.role !== "string" ||
        !isTrainingRole(value.role)
      ) return [];
      return [value as ReplayMatchSnapshot];
    })
    : [];
}

function metricGame(snapshot: ReplayMatchSnapshot): TrainingMetricGame {
  return {
    durationSeconds: snapshot.durationSeconds,
    participant: snapshot.participantStats,
    teamKills: snapshot.teamKills,
    teamDamage: snapshot.teamDamage,
  };
}

function sortedSnapshots(
  snapshots: readonly ReplayMatchSnapshot[],
): ReplayMatchSnapshot[] {
  return [...snapshots].sort((left, right) =>
    Date.parse(left.playedAt) - Date.parse(right.playedAt) ||
    left.riotMatchId.localeCompare(right.riotMatchId)
  );
}

function replayBlocks(
  row: ReplayRow,
  evaluations: readonly EvaluationRow[],
): ReplayBlockDTO[] {
  const ordered = sortedSnapshots(matchSnapshots(row));
  const evaluated = new Set(evaluations.map((item) => item.blockNumber));
  return [1, 2, 3].map((index) => {
    const start = (index - 1) * TRAINING_REPLAY_BLOCK_SIZE;
    const matchesInBlock = ordered.slice(start, start + TRAINING_REPLAY_BLOCK_SIZE);
    return {
      index: index as 1 | 2 | 3,
      count: matchesInBlock.length,
      firstPlayedAt: matchesInBlock[0]?.playedAt ?? null,
      lastPlayedAt: matchesInBlock[matchesInBlock.length - 1]?.playedAt ?? null,
      evaluated: evaluated.has(index),
    };
  });
}

function storedGoals(row: EvaluationRow | null): TrainingGoal[] {
  return row && Array.isArray(row.goalsSnapshot)
    ? row.goalsSnapshot as unknown as TrainingGoal[]
    : [];
}

function storedMetrics(
  row: EvaluationRow,
): Record<string, TrainingMetricValue> {
  return recordValue(row.metricsSnapshot) as Record<
    string,
    TrainingMetricValue
  >;
}

function storedReview(row: EvaluationRow): TrainingReviewItem[] {
  return Array.isArray(row.reviewSnapshot)
    ? row.reviewSnapshot as unknown as TrainingReviewItem[]
    : [];
}

function evaluationMatches(
  row: EvaluationRow,
  role: TrainingRole,
): TrainingEvaluationMatch[] {
  return Array.isArray(row.matchesSnapshot)
    ? row.matchesSnapshot.flatMap((item) => {
      const value = recordValue(item);
      if (
        typeof value.riotMatchId !== "string" ||
        typeof value.champion !== "string" ||
        typeof value.playedAt !== "string" ||
        typeof value.durationSeconds !== "number" ||
        typeof value.win !== "boolean"
      ) return [];
      return [{
        riotMatchId: value.riotMatchId,
        champion: value.champion,
        role,
        playedAt: value.playedAt,
        durationSeconds: value.durationSeconds,
        win: value.win,
      }];
    })
    : [];
}

function evaluationCurrent(
  row: EvaluationRow | null,
  previous: EvaluationRow | null,
  role: TrainingRole,
): TrainingEvaluationCurrent | null {
  if (!row) return null;
  return {
    id: row.id,
    role,
    tier: row.tier,
    targetTier: row.targetTier,
    createdAt: row.createdAt.toISOString(),
    benchmarkVersion: row.benchmarkVersion,
    previousEvaluationId: previous?.id ?? null,
    metrics: storedMetrics(row),
    goals: storedGoals(row),
    review: storedReview(row),
    matches: evaluationMatches(row, role),
  };
}

function historyItem(
  row: EvaluationRow,
  role: TrainingRole,
): TrainingEvaluationHistoryItem {
  return {
    id: row.id,
    role,
    tier: row.tier,
    targetTier: row.targetTier,
    createdAt: row.createdAt.toISOString(),
    matchCount: Array.isArray(row.matchIds) ? row.matchIds.length : 0,
    goalCount: Array.isArray(row.goalsSnapshot) ? row.goalsSnapshot.length : 0,
    metCount: storedReview(row).filter((item) => item.status === "met").length,
  };
}

async function getSessionDTO(
  row: ReplayRow,
  evaluations?: EvaluationRow[],
): Promise<ReplaySessionDTO> {
  const rows = evaluations ?? await db.select().from(trainingReplayEvaluations)
    .where(eq(trainingReplayEvaluations.replayId, row.id))
    .orderBy(asc(trainingReplayEvaluations.blockNumber));
  const latest = rows[rows.length - 1] ?? null;
  const previous = rows.length > 1 ? rows[rows.length - 2] : null;
  const nextBlock = (row.status === "ready" || row.status === "complete") &&
      rows.length < 3
    ? ((rows.length + 1) as 1 | 2 | 3)
    : null;
  const accepted = matchSnapshots(row).length;
  return {
    id: row.id,
    role: row.role as TrainingRole,
    roleSource: row.roleSource as TrainingReplayRoleSource,
    sourceName: row.sourceName,
    sourceQueueId: row.sourceQueueId,
    referenceQueueId: row.referenceQueueId,
    treatAsSoloQ: row.treatAsSoloQ,
    sourceTier: row.sourceTier,
    evaluationTier: row.evaluationTier,
    targetTier: row.targetTier,
    benchmarkVersion: row.benchmarkVersion,
    sourceHash: row.sourceHash,
    createdAt: row.createdAt.toISOString(),
    status: row.status as TrainingReplayStatus,
    collection: {
      accepted,
      required: TRAINING_REPLAY_REQUIRED_MATCHES,
      scanned: row.scanned,
      limit: TRAINING_REPLAY_SCAN_LIMIT,
      missing: Math.max(0, TRAINING_REPLAY_REQUIRED_MATCHES - accepted),
      rejected: recordValue(row.rejected) as Record<string, number>,
      ...(row.message ? { message: row.message } : {}),
    },
    blocks: replayBlocks(row, rows),
    evaluatedBlocks: rows.length,
    nextBlock,
    current: evaluationCurrent(latest, previous, row.role as TrainingRole),
    history: rows.map((item) => historyItem(item, row.role as TrainingRole)),
    ...(row.message ? { message: row.message } : {}),
  };
}

function unlinkedEligibility(): ReplayEligibility {
  return {
    status: "unlinked",
    tier: null,
    targetTier: null,
    message: "Vincula una cuenta de Riot para preparar la repetición histórica.",
  };
}

async function loadReplayRow(
  userId: string,
  replayId: string,
): Promise<ReplayRow | null> {
  const [row] = await db.select({ replay: trainingReplays }).from(
    trainingReplays,
  ).innerJoin(riotAccounts, eq(riotAccounts.id, trainingReplays.riotAccountId))
    .where(and(
      eq(riotAccounts.userId, userId),
      eq(trainingReplays.id, replayId),
    )).limit(1);
  return row?.replay ?? null;
}

async function loadUserReplayState(
  userId: string,
  requestedRole: TrainingRole | null,
  selectedReplayId?: string,
): Promise<TrainingReplayDTO> {
  const [account] = await db.select({
    id: riotAccounts.id,
    cachedTier: riotAccounts.soloTier,
    preferredRole: playerProfiles.primaryRole,
  }).from(riotAccounts).leftJoin(
    playerProfiles,
    eq(playerProfiles.userId, riotAccounts.userId),
  ).where(eq(riotAccounts.userId, userId)).limit(1);
  const preferredRole = account?.preferredRole &&
      isTrainingRole(account.preferredRole)
    ? account.preferredRole
    : null;
  if (!account) {
    return {
      enabled: true,
      linked: false,
      preferredRole,
      roles: TRAINING_ROLES,
      eligibility: unlinkedEligibility(),
      replay: null,
      message: "Vincula una cuenta de Riot para preparar la repetición histórica.",
    };
  }
  const role = requestedRole ?? preferredRole;
  const where = selectedReplayId
    ? and(
      eq(trainingReplays.riotAccountId, account.id),
      eq(trainingReplays.id, selectedReplayId),
    )
    : role
    ? and(
      eq(trainingReplays.riotAccountId, account.id),
      eq(trainingReplays.role, role),
    )
    : eq(trainingReplays.riotAccountId, account.id);
  const [row] = await db.select().from(trainingReplays).where(where)
    .orderBy(desc(trainingReplays.createdAt), desc(trainingReplays.id)).limit(1);
  return {
    enabled: true,
    linked: true,
    preferredRole,
    roles: TRAINING_ROLES,
    eligibility: getRankEligibility(row?.sourceTier ?? account.cachedTier),
    replay: row ? await getSessionDTO(row) : null,
    ...(!row && !role
      ? { message: "Elige un rol para preparar la repetición histórica." }
      : {}),
    ...(row?.message ? { message: row.message } : {}),
  };
}

export async function getTrainingReplay(
  userId: string,
  requestedRole: unknown,
): Promise<TrainingReplayDTO> {
  if (!replayFeatureEnabled()) return trainingReplayDisabledDTO();
  if (requestedRole !== undefined && !isTrainingRole(requestedRole)) {
    throw new ReplayRoleSelectionError("Role is invalid");
  }
  return await loadUserReplayState(
    userId,
    requestedRole === undefined ? null : requestedRole,
  );
}

function getSoloRank(
  entries: readonly RiotLeagueEntry[],
  sourceQueueId: number,
): string | null {
  const queueType = sourceQueueId === 440
    ? "RANKED_FLEX_SR"
    : "RANKED_SOLO_5x5";
  const solo = entries.find((entry) => entry.queueType === queueType);
  return typeof solo?.tier === "string" ? solo.tier : null;
}

function evaluationForTier(
  sourceTier: string | null,
): { eligibility: RankEligibility; evaluationTier: string } | null {
  const evaluationTier = sourceTier;
  if (!evaluationTier) return null;
  const eligibility = getRankEligibility(evaluationTier);
  return eligibility.status === "eligible"
    ? { eligibility, evaluationTier }
    : null;
}

async function latestReplay(
  riotAccountId: string,
  role: TrainingRole,
  sourceName?: string,
  sourceQueueId?: number,
): Promise<ReplayRow | null> {
  const conditions = [
    eq(trainingReplays.riotAccountId, riotAccountId),
    eq(trainingReplays.role, role),
  ];
  if (sourceName !== undefined) conditions.push(eq(trainingReplays.sourceName, sourceName));
  if (sourceQueueId !== undefined) conditions.push(eq(trainingReplays.sourceQueueId, sourceQueueId));
  const [row] = await db.select().from(trainingReplays).where(and(
    ...conditions,
  )).orderBy(desc(trainingReplays.createdAt), desc(trainingReplays.id)).limit(1);
  return row ?? null;
}

async function getOrCreateReplay(input: {
  riotAccountId: string;
  role: TrainingRole;
  roleSource: TrainingReplayRoleSource;
  sourceName: string;
  sourcePuuid: string;
  sourceQueueId: number;
  treatAsSoloQ: boolean;
  sourceTier: string | null;
  evaluationTier: string;
  targetTier: string;
  now: Date;
}): Promise<ReplayRow> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`
      select id from ${riotAccounts}
      where ${riotAccounts.id} = ${input.riotAccountId}
      for update
    `);
    const [existing] = await tx.select().from(trainingReplays).where(and(
      eq(trainingReplays.riotAccountId, input.riotAccountId),
      eq(trainingReplays.role, input.role),
      eq(trainingReplays.sourceName, input.sourceName),
      eq(trainingReplays.sourceQueueId, input.sourceQueueId),
    )).orderBy(desc(trainingReplays.createdAt), desc(trainingReplays.id)).limit(1);
    if (existing) return existing;
    const [created] = await tx.insert(trainingReplays).values({
      riotAccountId: input.riotAccountId,
      role: input.role,
      roleSource: input.roleSource,
      sourceName: input.sourceName,
      sourcePuuid: input.sourcePuuid,
      sourceQueueId: input.sourceQueueId,
      referenceQueueId: RANKED_SOLO_QUEUE,
      treatAsSoloQ: input.treatAsSoloQ,
      sourceTier: input.sourceTier,
      evaluationTier: input.evaluationTier,
      targetTier: input.targetTier,
      benchmarkVersion: TRAINING_BENCHMARKS.version,
      benchmarkHash: TRAINING_BENCHMARKS.source.contentSha256,
      status: "collecting",
      matchesSnapshot: [],
      scanned: 0,
      nextStart: 0,
      exhausted: false,
      rejected: {},
      createdAt: input.now,
      updatedAt: input.now,
    }).returning();
    if (!created) throw new Error("Could not create replay session");
    return created;
  });
}

function hexDigest(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((value) =>
    value.toString(16).padStart(2, "0")
  ).join("");
}

async function replaySourceHash(
  row: ReplayRow,
  snapshots: readonly ReplayMatchSnapshot[],
): Promise<string> {
  const source = JSON.stringify({
    replayId: row.id,
    sourceName: row.sourceName,
    sourceQueueId: row.sourceQueueId,
    referenceQueueId: row.referenceQueueId,
    treatAsSoloQ: row.treatAsSoloQ,
    sourceTier: row.sourceTier,
    evaluationTier: row.evaluationTier,
    targetTier: row.targetTier,
    role: row.role,
    roleSource: row.roleSource,
    benchmarkVersion: row.benchmarkVersion,
    benchmarkHash: row.benchmarkHash,
    matches: snapshots,
  });
  return hexDigest(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)),
  );
}

async function persistCollectionStep(input: {
  replayId: string;
  expectedStart: number;
  rejectedReason?: string;
  acceptedMatch?: ReplayMatchSnapshot;
  now: Date;
}): Promise<{ advanced: boolean; row: ReplayRow | null }> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`
      select id from ${trainingReplays}
      where ${trainingReplays.id} = ${input.replayId}
      for update
    `);
    const [row] = await tx.select().from(trainingReplays).where(
      eq(trainingReplays.id, input.replayId),
    ).limit(1);
    if (!row || row.nextStart !== input.expectedStart) {
      return { advanced: false, row: row ?? null };
    }
    const snapshots = matchSnapshots(row);
    const accepted = input.acceptedMatch &&
        !snapshots.some((item) => item.riotMatchId === input.acceptedMatch!.riotMatchId)
      ? [...snapshots, input.acceptedMatch]
      : snapshots;
    const rejected = recordValue(row.rejected) as Record<string, number>;
    if (input.rejectedReason) {
      rejected[input.rejectedReason] = (rejected[input.rejectedReason] ?? 0) + 1;
    }
    let ordered = sortedSnapshots(accepted);
    let status = row.status;
    let sourceHash = row.sourceHash;
    let message = row.message;
    if (ordered.length >= TRAINING_REPLAY_REQUIRED_MATCHES) {
      ordered = ordered.slice(-TRAINING_REPLAY_REQUIRED_MATCHES);
      status = "ready";
      message = null;
      sourceHash = await replaySourceHash(row, ordered);
    }
    const [updated] = await tx.update(trainingReplays).set({
      matchesSnapshot: ordered,
      scanned: row.scanned + 1,
      nextStart: input.expectedStart + 1,
      exhausted: false,
      rejected,
      status,
      sourceHash,
      message,
      updatedAt: input.now,
    }).where(eq(trainingReplays.id, row.id)).returning();
    return { advanced: true, row: updated ?? null };
  });
}

async function markReplayExhausted(
  replayId: string,
  expectedStart: number,
  now: Date,
): Promise<ReplayRow | null> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`
      select id from ${trainingReplays}
      where ${trainingReplays.id} = ${replayId}
      for update
    `);
    const [row] = await tx.select().from(trainingReplays).where(
      eq(trainingReplays.id, replayId),
    ).limit(1);
    if (!row || row.nextStart !== expectedStart) return row ?? null;
    const accepted = matchSnapshots(row).length;
    const message = accepted < TRAINING_REPLAY_REQUIRED_MATCHES
      ? `Encontramos ${accepted} de 30 partidas válidas en el historial disponible.`
      : null;
    const [updated] = await tx.update(trainingReplays).set({
      exhausted: true,
      status: accepted === TRAINING_REPLAY_REQUIRED_MATCHES
        ? "ready"
        : "insufficient",
      message,
      updatedAt: now,
    }).where(eq(trainingReplays.id, row.id)).returning();
    return updated ?? null;
  });
}

async function markReplayScanLimit(
  replayId: string,
  now: Date,
): Promise<ReplayRow | null> {
  const [row] = await db.update(trainingReplays).set({
    status: "insufficient",
    message: "La búsqueda alcanzó el límite de 500 partidas para esta preparación.",
    updatedAt: now,
  }).where(eq(trainingReplays.id, replayId)).returning();
  return row ?? null;
}

async function markReplayFailure(
  replayId: string,
  now: Date,
): Promise<void> {
  await db.update(trainingReplays).set({
    status: "failed",
    message: "Riot interrumpió la recopilación. Puedes reintentar para continuar.",
    updatedAt: now,
  }).where(eq(trainingReplays.id, replayId));
}

function cachedReplayDetail(
  value: unknown,
  riotMatchId: string,
  puuid: string,
): RiotMatch | null {
  const detail = value && typeof value === "object"
    ? value as RiotMatch
    : null;
  return detail && detail.metadata?.matchId === riotMatchId &&
      Array.isArray(detail.info?.participants) &&
      detail.info.participants.some((item) => item.puuid === puuid)
    ? detail
    : null;
}

async function getReplayMatchDetail(
  riotMatchId: string,
  puuid: string,
  dependencies: TrainingReplayDependencies,
): Promise<{ detail: RiotMatch | null; rejected?: string }> {
  const [cached] = await db.select({ rawDetail: matches.rawDetail }).from(
    matches,
  ).where(eq(matches.riotMatchId, riotMatchId)).limit(1);
  const cachedDetail = cachedReplayDetail(cached?.rawDetail, riotMatchId, puuid);
  if (cachedDetail) return { detail: cachedDetail };

  let detail: RiotMatch;
  try {
    detail = await dependencies.getMatch(riotMatchId);
  } catch (error) {
    if (error instanceof RiotNotFoundError) {
      return { detail: null, rejected: "riot_unavailable" };
    }
    throw error;
  }
  if (detail?.metadata?.matchId !== riotMatchId) {
    return { detail: null, rejected: "identity_mismatch" };
  }
  if (!Array.isArray(detail.info?.participants)) {
    return { detail: null, rejected: "invalid_detail" };
  }
  if (!detail.info.participants.some((participant) => participant.puuid === puuid)) {
    return { detail: null, rejected: "account_mismatch" };
  }
  return { detail };
}

function metricSnapshotForMatch(
  riotMatchId: string,
  detail: RiotMatch,
  role: TrainingRole,
  puuid: string,
  sourceQueueId: number,
): ReplayMatchSnapshot | null {
  const participant = detail.info.participants.find((item) =>
    item.puuid === puuid
  );
  if (!participant) return null;
  if (
    detail.info.queueId !== sourceQueueId ||
    detail.info.gameDuration < MINIMUM_GAME_SECONDS
  ) return null;
  if (participant.teamPosition !== role) return null;
  const playedAt = new Date(detail.info.gameCreation);
  if (!Number.isFinite(playedAt.getTime())) return null;
  const teammates = detail.info.participants.filter((item) =>
    item.teamId === participant.teamId
  );
  const teamKills = teammates.every((item) => Number.isFinite(item.kills))
    ? teammates.reduce((sum, item) => sum + item.kills, 0)
    : null;
  const teamDamage = teammates.every((item) =>
      Number.isFinite(item.totalDamageDealtToChampions)
    )
    ? teammates.reduce(
      (sum, item) => sum + item.totalDamageDealtToChampions,
      0,
    )
    : null;
  const { puuid: _privatePuuid, ...participantStats } = participant;
  return {
    riotMatchId,
    playedAt: playedAt.toISOString(),
    durationSeconds: detail.info.gameDuration,
    queueId: detail.info.queueId,
    gameVersion: detail.info.gameVersion ?? null,
    champion: participant.championName,
    role,
    win: participant.win,
    participantStats: participantStats as unknown as Record<string, unknown>,
    teamKills,
    teamDamage: teamDamage !== null && teamDamage > 0 ? teamDamage : null,
  };
}

async function exportSession(
  row: ReplayRow,
  evaluations: readonly EvaluationRow[] = [],
  exporter: TrainingReplayDependencies["exportReplay"] = writeReplayExport,
): Promise<void> {
  const ordered = sortedSnapshots(matchSnapshots(row));
  const blocks = [0, 1, 2].map((blockIndex) => ({
    index: blockIndex + 1,
    matches: ordered.slice(
      blockIndex * TRAINING_REPLAY_BLOCK_SIZE,
      (blockIndex + 1) * TRAINING_REPLAY_BLOCK_SIZE,
    ),
  }));
  await exporter({
    manifest: {
      id: row.id,
      role: row.role,
      roleSource: row.roleSource,
      sourceName: row.sourceName,
      sourceQueueId: row.sourceQueueId,
      referenceQueueId: row.referenceQueueId,
      treatAsSoloQ: row.treatAsSoloQ,
      sourceTier: row.sourceTier,
      evaluationTier: row.evaluationTier,
      targetTier: row.targetTier,
      benchmarkVersion: row.benchmarkVersion,
      benchmarkHash: row.benchmarkHash,
      sourceHash: row.sourceHash,
      createdAt: row.createdAt.toISOString(),
      status: row.status,
      accepted: ordered.length,
      scanned: row.scanned,
      rejected: recordValue(row.rejected),
    },
    blocks,
    evaluations: evaluations.map((item) => ({
      block: item.blockNumber,
      createdAt: item.createdAt.toISOString(),
      matchIds: item.matchIds,
      tier: item.tier,
      targetTier: item.targetTier,
      metrics: item.metricsSnapshot,
      goals: item.goalsSnapshot,
      review: item.reviewSnapshot,
    })),
  });
}

async function collectReplay(
  initial: ReplayRow,
  dependencies: TrainingReplayDependencies,
): Promise<ReplayRow> {
  let row = initial;
  let start = row.nextStart;
  while (
    row.status === "collecting" || row.status === "failed"
  ) {
    const accepted = matchSnapshots(row);
    if (accepted.length >= TRAINING_REPLAY_REQUIRED_MATCHES) break;
    if (row.exhausted) {
      row = await markReplayExhausted(row.id, start, dependencies.now()) ?? row;
      break;
    }
    if (row.scanned >= TRAINING_REPLAY_SCAN_LIMIT) {
      row = await markReplayScanLimit(row.id, dependencies.now()) ?? row;
      break;
    }

    const pageSize = Math.min(
      RIOT_PAGE_SIZE,
      TRAINING_REPLAY_SCAN_LIMIT - row.scanned,
    );
    let ids: string[];
    try {
      ids = await dependencies.getMatchIds(
        row.sourcePuuid,
        start,
        pageSize,
        row.sourceQueueId,
      );
      if (!Array.isArray(ids)) throw new Error("Invalid Riot match ID page");
    } catch (error) {
      await markReplayFailure(row.id, dependencies.now());
      throw new TrainingReplayUpstreamError(
        error instanceof RiotRateLimitError ? error.retryAfterSeconds : null,
      );
    }
    if (ids.length === 0) {
      row = await markReplayExhausted(row.id, start, dependencies.now()) ?? row;
      break;
    }

    let consumedPage = 0;
    for (const riotMatchId of ids) {
      const current = await db.select().from(trainingReplays).where(
        eq(trainingReplays.id, row.id),
      ).limit(1);
      row = current[0] ?? row;
      if (matchSnapshots(row).length >= TRAINING_REPLAY_REQUIRED_MATCHES) break;
      if (row.nextStart !== start) {
        start = row.nextStart;
        break;
      }

      let acceptedMatch: ReplayMatchSnapshot | undefined;
      let rejectedReason: string | undefined;
      if (typeof riotMatchId !== "string" || !riotMatchId) {
        rejectedReason = "invalid_match_id";
      } else {
        try {
          const fetched = await getReplayMatchDetail(
            riotMatchId,
            row.sourcePuuid,
            dependencies,
          );
          rejectedReason = fetched.rejected;
          if (fetched.detail) {
            const candidate = metricSnapshotForMatch(
              riotMatchId,
              fetched.detail,
              row.role as TrainingRole,
              row.sourcePuuid,
              row.sourceQueueId,
            );
            if (candidate) {
              acceptedMatch = candidate;
            } else {
              const participant = fetched.detail.info.participants.find((item) =>
                item.puuid === row.sourcePuuid
              );
              rejectedReason = fetched.detail.info.queueId !== row.sourceQueueId
                ? "wrong_queue"
                : fetched.detail.info.gameDuration < MINIMUM_GAME_SECONDS
                ? "short_game_or_remake"
                : participant?.teamPosition !== row.role
                ? "wrong_role"
                : "invalid_match";
            }
          }
        } catch (error) {
          if (error instanceof RiotNotFoundError) {
            rejectedReason = "riot_unavailable";
          } else {
            await markReplayFailure(row.id, dependencies.now());
            throw new TrainingReplayUpstreamError(
              error instanceof RiotRateLimitError
                ? error.retryAfterSeconds
                : null,
            );
          }
        }
      }

      const step = await persistCollectionStep({
        replayId: row.id,
        expectedStart: start,
        ...(rejectedReason ? { rejectedReason } : {}),
        ...(acceptedMatch ? { acceptedMatch } : {}),
        now: dependencies.now(),
      });
      if (!step.advanced) {
        if (!step.row) throw new ReplayNotFoundError("Replay no longer exists");
        row = step.row;
        start = row.nextStart;
        break;
      }
      if (!step.row) throw new Error("Replay progress did not persist");
      row = step.row;
      start++;
      consumedPage++;
      if (row.status === "ready") break;
    }

    if (
      consumedPage === ids.length && ids.length < pageSize &&
      row.nextStart === start
    ) {
      row = await markReplayExhausted(row.id, start, dependencies.now()) ?? row;
      break;
    }
    if (row.status === "ready" || row.nextStart >= TRAINING_REPLAY_SCAN_LIMIT) {
      if (row.status !== "ready") {
        row = await markReplayScanLimit(row.id, dependencies.now()) ?? row;
      }
      break;
    }
    if (consumedPage === 0) {
      if (row.status === "collecting") continue;
      break;
    }
  }

  const [latest] = await db.select().from(trainingReplays).where(
    eq(trainingReplays.id, row.id),
  ).limit(1);
  row = latest ?? row;
  if (row.status === "ready" || row.status === "insufficient") {
    await exportSession(row, [], dependencies.exportReplay);
  }
  return row;
}

const prepareRequests = new Map<string, Promise<TrainingReplayDTO>>();

type ReplaySourceInput = {
  gameName: string;
  tagLine: string;
  queueId: 420 | 440;
};

function parseReplaySource(value: unknown): ReplaySourceInput | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ReplaySourceSelectionError("The replay source is invalid");
  }
  const source = value as Record<string, unknown>;
  if (
    typeof source.gameName !== "string" ||
    typeof source.tagLine !== "string" ||
    source.gameName.trim().length < 1 || source.gameName.trim().length > 120 ||
    source.tagLine.trim().length < 1 || source.tagLine.trim().length > 64 ||
    (source.queueId !== 420 && source.queueId !== 440)
  ) {
    throw new ReplaySourceSelectionError("The replay source is invalid");
  }
  return {
    gameName: source.gameName.trim(),
    tagLine: source.tagLine.trim(),
    queueId: source.queueId,
  };
}

async function findReplayForSource(
  riotAccountId: string,
  role: TrainingRole,
  sourceName: string,
  sourceQueueId: number,
): Promise<ReplayRow | null> {
  const rows = await db.select().from(trainingReplays).where(and(
    eq(trainingReplays.riotAccountId, riotAccountId),
    eq(trainingReplays.role, role),
    eq(trainingReplays.sourceQueueId, sourceQueueId),
  )).orderBy(desc(trainingReplays.createdAt), desc(trainingReplays.id));
  const canonical = sourceName.toLocaleLowerCase();
  return rows.find((row) => row.sourceName.toLocaleLowerCase() === canonical) ??
    null;
}

export async function prepareTrainingReplay(
  userId: string,
  input: {
    role: unknown;
    source?: unknown;
    treatAsSoloQ?: unknown;
  },
  dependencies: TrainingReplayDependencies = DEFAULT_DEPENDENCIES,
): Promise<TrainingReplayDTO> {
  if (!replayFeatureEnabled()) throw new ReplayNotFoundError("Not found");
  if (!isTrainingRole(input.role)) {
    throw new ReplayRoleSelectionError("Choose a valid role");
  }
  const role = input.role;
  const sourceInput = parseReplaySource(input.source);
  if (input.treatAsSoloQ !== undefined && typeof input.treatAsSoloQ !== "boolean") {
    throw new ReplaySourceSelectionError("treatAsSoloQ must be a boolean");
  }
  const requestedQueueId = sourceInput?.queueId ?? 420;
  const treatAsSoloQ = input.treatAsSoloQ === true;
  if (
    requestedQueueId === 440 && !treatAsSoloQ ||
    requestedQueueId === 420 && treatAsSoloQ ||
    requestedQueueId === 440 && !sourceInput
  ) {
    throw new ReplaySourceSelectionError(
      "Flex queue requires explicit treatAsSoloQ confirmation.",
    );
  }
  const [account] = await db.select({
    id: riotAccounts.id,
    puuid: riotAccounts.puuid,
    sourceName: riotAccounts.summonerName,
    sourceTag: riotAccounts.tagLine,
    preferredRole: playerProfiles.primaryRole,
    cachedTier: riotAccounts.soloTier,
  }).from(riotAccounts).leftJoin(
    playerProfiles,
    eq(playerProfiles.userId, riotAccounts.userId),
  ).where(eq(riotAccounts.userId, userId)).limit(1);
  if (!account) {
    return {
      enabled: true,
      linked: false,
      preferredRole: null,
      roles: TRAINING_ROLES,
      eligibility: unlinkedEligibility(),
      replay: null,
      message: "Vincula una cuenta de Riot para preparar la repetición histórica.",
    };
  }
  const profileRole = account.preferredRole && isTrainingRole(account.preferredRole)
    ? account.preferredRole
    : null;
  const roleSource: TrainingReplayRoleSource = !sourceInput && profileRole === role
    ? "profile_primary"
    : "user_selected";
  const sourceRequestKey = sourceInput
    ? `${sourceInput.gameName.toLocaleLowerCase()}#${sourceInput.tagLine.toLocaleLowerCase()}:${sourceInput.queueId}`
    : "linked-default";
  const key = `${account.id}:${role}:${sourceRequestKey}`;
  const pending = prepareRequests.get(key);
  if (pending) return await pending;

  const request = (async () => {
    let row: ReplayRow | null = null;
    if (sourceInput) {
      const requestedName = `${sourceInput.gameName}#${sourceInput.tagLine}`;
      row = await findReplayForSource(
        account.id,
        role,
        requestedName,
        sourceInput.queueId,
      );
      const latest = await latestReplay(account.id, role);
      if (latest && !row) {
        throw new ReplaySourceConflictError(
          "Esta repetición ya tiene otra fuente y no se puede reemplazar.",
        );
      }
    } else {
      row = await latestReplay(account.id, role);
    }

    if (profileRole && profileRole !== role && !row && !sourceInput) {
      throw new ReplayRoleSelectionError(
        "La repetición nueva usa el rol principal de tu perfil.",
      );
    }

    if (row) {
      if (row.status === "ready" || row.status === "complete" ||
        row.status === "insufficient" || row.exhausted ||
        row.scanned >= TRAINING_REPLAY_SCAN_LIMIT) {
        return await loadUserReplayState(userId, role, row.id);
      }
    } else {
      let sourceAccount: RiotAccount = {
        puuid: account.puuid,
        gameName: account.sourceName,
        tagLine: account.sourceTag,
      };
      if (sourceInput) {
        try {
          sourceAccount = await dependencies.getSourceAccount(
            sourceInput.gameName,
            sourceInput.tagLine,
          );
        } catch (error) {
          if (error instanceof RiotNotFoundError) {
            throw new ReplaySourceNotFoundError("Riot source was not found");
          }
          throw new TrainingReplayUpstreamError(
            error instanceof RiotRateLimitError ? error.retryAfterSeconds : null,
          );
        }
      }
      const sourceQueueId = sourceInput?.queueId ?? 420;
      let entries: RiotLeagueEntry[];
      try {
        entries = await dependencies.getLeagueEntries(sourceAccount.puuid);
      } catch (error) {
        throw new TrainingReplayUpstreamError(
          error instanceof RiotRateLimitError ? error.retryAfterSeconds : null,
        );
      }
      const sourceTier = getSoloRank(entries, sourceQueueId);
      const selection = evaluationForTier(sourceTier);
      if (!selection) {
        const eligibility = getRankEligibility(sourceTier);
        return {
          enabled: true,
          linked: true,
          preferredRole: profileRole,
          roles: TRAINING_ROLES,
          eligibility,
          replay: null,
          message: eligibility.message,
        };
      }
      row = await getOrCreateReplay({
        riotAccountId: account.id,
        role,
        roleSource,
        sourceName: `${sourceAccount.gameName}#${sourceAccount.tagLine}`,
        sourcePuuid: sourceAccount.puuid,
        sourceQueueId,
        treatAsSoloQ,
        sourceTier,
        evaluationTier: selection.evaluationTier,
        targetTier: selection.eligibility.targetTier!,
        now: dependencies.now(),
      });
      if (row.status === "ready" || row.status === "complete" ||
        row.status === "insufficient" || row.exhausted) {
        return await loadUserReplayState(userId, role, row.id);
      }
    }

    try {
      row = await collectReplay(row, dependencies);
    } catch (error) {
      const [latest] = await db.select().from(trainingReplays).where(
        eq(trainingReplays.id, row.id),
      ).limit(1);
      if (latest) await exportSession(latest, [], dependencies.exportReplay);
      throw error;
    }
    return await loadUserReplayState(userId, role, row.id);
  })().finally(() => prepareRequests.delete(key));
  prepareRequests.set(key, request);
  return await request;
}

async function evaluationValues(input: {
  replay: ReplayRow;
  blockNumber: 1 | 2 | 3;
  selected: readonly ReplayMatchSnapshot[];
  previous: EvaluationRow | null;
  now: Date;
}) {
  const selected = sortedSnapshots(input.selected);
  const metricGames = selected.map(metricGame);
  const metrics = buildTrainingMetricSnapshot(
    metricGames,
    input.replay.role as TrainingRole,
    input.replay.evaluationTier,
  );
  const previousGoals = storedGoals(input.previous);
  const review = input.previous ? buildTrainingReview(previousGoals, metrics) : [];
  const windowKey = `historical-replay:${input.replay.id}:block-${input.blockNumber}:${selected.map((item) => item.riotMatchId).join("|")}`;
  const goals = planTrainingGoals({
    role: input.replay.role as TrainingRole,
    referenceTier: input.replay.evaluationTier,
    currentMetrics: metrics,
    previousGoals,
    review,
    windowKey,
  });
  return {
    replayId: input.replay.id,
    blockNumber: input.blockNumber,
    tier: input.replay.evaluationTier,
    targetTier: input.replay.targetTier!,
    benchmarkVersion: input.replay.benchmarkVersion,
    benchmarkHash: input.replay.benchmarkHash,
    windowKey,
    windowStart: new Date(selected[0].playedAt),
    windowEnd: new Date(selected[selected.length - 1].playedAt),
    matchIds: selected.map((item) => item.riotMatchId),
    matchesSnapshot: selected.map((item) => ({
      riotMatchId: item.riotMatchId,
      champion: item.champion,
      role: item.role,
      playedAt: item.playedAt,
      durationSeconds: item.durationSeconds,
      win: item.win,
    })),
    metricsSnapshot: metrics,
    goalsSnapshot: goals,
    reviewSnapshot: review,
    createdAt: input.now,
  };
}

export async function advanceTrainingReplay(
  userId: string,
  replayId: string,
  blockNumber: unknown,
  now = new Date(),
  exporter: TrainingReplayDependencies["exportReplay"] = writeReplayExport,
): Promise<TrainingReplayDTO> {
  if (!replayFeatureEnabled()) throw new ReplayNotFoundError("Not found");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(replayId)) {
    throw new ReplayNotFoundError("Replay not found");
  }
  if (blockNumber !== 1 && blockNumber !== 2 && blockNumber !== 3) {
    throw new ReplayBlockOrderError(1);
  }
  const row = await loadReplayRow(userId, replayId);
  if (!row) throw new ReplayNotFoundError("Replay not found");
  const block = blockNumber as 1 | 2 | 3;
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      select id from ${trainingReplays}
      where ${trainingReplays.id} = ${replayId}
      for update
    `);
    const [current] = await tx.select().from(trainingReplays).where(
      eq(trainingReplays.id, replayId),
    ).limit(1);
    if (!current) throw new ReplayNotFoundError("Replay not found");
    const currentEvaluations = await tx.select().from(
      trainingReplayEvaluations,
    ).where(eq(trainingReplayEvaluations.replayId, replayId))
      .orderBy(asc(trainingReplayEvaluations.blockNumber));
    const existing = currentEvaluations.find((item) => item.blockNumber === block);
    if (existing) return;
    const expectedBlock = currentEvaluations.length + 1;
    if (block > expectedBlock) throw new ReplayBlockOrderError(expectedBlock);
    if (block < expectedBlock) throw new ReplayBlockOrderError(expectedBlock);
    const snapshots = sortedSnapshots(matchSnapshots(current));
    if (
      current.status !== "ready" && current.status !== "complete" ||
      snapshots.length !== TRAINING_REPLAY_REQUIRED_MATCHES
    ) throw new ReplayNotReadyError("Thirty eligible matches are required");

    const selected = snapshots.slice(
      (block - 1) * TRAINING_REPLAY_BLOCK_SIZE,
      block * TRAINING_REPLAY_BLOCK_SIZE,
    );
    if (selected.length !== TRAINING_REPLAY_BLOCK_SIZE) {
      throw new ReplayNotReadyError("Replay block is incomplete");
    }
    const previous = currentEvaluations.find((item) =>
      item.blockNumber === block - 1
    ) ?? null;
    const values = await evaluationValues({
      replay: current,
      blockNumber: block,
      selected,
      previous,
      now,
    });
    await tx.insert(trainingReplayEvaluations).values(values)
      .onConflictDoNothing({
        target: [
          trainingReplayEvaluations.replayId,
          trainingReplayEvaluations.blockNumber,
        ],
      });
    if (block === 3) {
      await tx.update(trainingReplays).set({
        status: "complete",
        updatedAt: now,
      }).where(eq(trainingReplays.id, replayId));
    }
  });

  const latest = await loadReplayRow(userId, replayId);
  if (!latest) throw new ReplayNotFoundError("Replay not found");
  const evaluations = await db.select().from(trainingReplayEvaluations).where(
    eq(trainingReplayEvaluations.replayId, replayId),
  ).orderBy(asc(trainingReplayEvaluations.blockNumber));
  await exportSession(latest, evaluations, exporter);
  const state = await loadUserReplayState(userId, latest.role as TrainingRole);
  return state;
}
