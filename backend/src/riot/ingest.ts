import { and, desc, eq, isNotNull, sql } from "npm:drizzle-orm@^0.36.0";
import { db } from "../db/client.ts";
import {
  ingestionJobs,
  matchMetrics,
  matchParticipants,
  matchHistoryCursors,
  matchTeammates,
  matches,
  riotAccounts,
} from "../db/schema.ts";
import {
  countDeathsBefore10,
  getAccountByRiotId,
  getLeagueEntriesByPuuid,
  getMatchById,
  getMatchIdsByPuuid,
  getMatchTimeline,
  getSummonerByPuuid,
  RiotRateLimitError,
  type RiotMatch,
  type RiotMatchTimeline,
} from "./client.ts";
import { saveWeaknesses } from "../analysis/weaknesses.ts";

/**
 * La detección de debilidades es un enriquecimiento best-effort encima de un
 * sync que ya salió bien — no parte del contrato de link/sync. Si falla, se
 * loguea y se sigue: dejarla propagar hacía que `mapRiotError` cayera en su
 * rama genérica y le dijera al usuario "No pudimos conectar con Riot" cuando
 * Riot había funcionado perfecto y las partidas ya estaban guardadas.
 */
async function saveWeaknessesBestEffort(riotAccountId: string): Promise<void> {
  try {
    await saveWeaknesses(riotAccountId);
  } catch (err) {
    console.error(
      `Falló la detección de debilidades para la cuenta ${riotAccountId}:`,
      err,
    );
  }
}

async function getSoloRank(puuid: string) {
  const entries = await getLeagueEntriesByPuuid(puuid);
  const solo = entries.find((e) => e.queueType === "RANKED_SOLO_5x5");
  if (!solo) {
    return {
      rankUpdatedAt: new Date(),
      soloTier: null,
      soloRank: null,
      soloLp: null,
      soloWins: null,
      soloLosses: null,
    };
  }
  return {
    rankUpdatedAt: new Date(),
    soloTier: solo.tier,
    soloRank: solo.rank,
    soloLp: solo.leaguePoints,
    soloWins: solo.wins,
    soloLosses: solo.losses,
  };
}

const MATCHES_TO_FETCH = 10;
const TEAMMATE_RANK_TTL_MS = 6 * 60 * 60 * 1000;
const teammateRankCache = new Map<
  string,
  { soloTier: string | null; expiresAt: number }
>();
const teammateRankRequests = new Map<string, Promise<string | null>>();

export async function getCachedTeammateSoloTier(puuid: string): Promise<string | null> {
  const cached = teammateRankCache.get(puuid);
  if (cached && cached.expiresAt > Date.now()) return cached.soloTier;

  const pending = teammateRankRequests.get(puuid);
  if (pending) return await pending;

  const request = getLeagueEntriesByPuuid(puuid)
    .then((entries) =>
      entries.find((entry) => entry.queueType === "RANKED_SOLO_5x5")?.tier ?? null
    )
    .catch((err) => {
      console.warn(`No se pudo consultar el rango de un compañero de Riot: ${err}`);
      return null;
    })
    .then((soloTier) => {
      teammateRankCache.set(puuid, {
        soloTier,
        // Evita repetir consultas; si Riot falla, reintenta después de 5 minutos.
        expiresAt: Date.now() + (soloTier ? TEAMMATE_RANK_TTL_MS : 5 * 60 * 1000),
      });
      return soloTier;
    })
    .finally(() => teammateRankRequests.delete(puuid));

  teammateRankRequests.set(puuid, request);
  return await request;
}

export class AlreadyLinkedError extends Error {}
export class PuuidTakenError extends Error {}
export class NotLinkedError extends Error {}

const accountHistoryTails = new Map<string, Promise<void>>();

async function withAccountHistoryLock<T>(
  riotAccountId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = accountHistoryTails.get(riotAccountId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => release = resolve);
  const tail = previous.then(() => current);
  accountHistoryTails.set(riotAccountId, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (accountHistoryTails.get(riotAccountId) === tail) {
      accountHistoryTails.delete(riotAccountId);
    }
  }
}

export class InvalidRiotHistoryMatchError extends Error {}

function isOwnedRiotDetail(
  detail: RiotMatch | null,
  riotMatchId: string,
  puuid: string,
): detail is RiotMatch {
  return Boolean(
    detail && detail.metadata?.matchId === riotMatchId &&
      Array.isArray(detail.info?.participants) &&
      detail.info.participants.some((participant) => participant.puuid === puuid),
  );
}

/**
 * Persist one verified Riot detail atomically. The advisory lock also protects
 * the legacy participant table, which intentionally has no account/match unique
 * constraint and may already contain duplicate historical rows.
 */
async function persistOwnedMatch(
  riotAccountId: string,
  puuid: string,
  riotMatchId: string,
  detail: RiotMatch,
  timeline: RiotMatchTimeline | null = null,
): Promise<boolean> {
  if (!isOwnedRiotDetail(detail, riotMatchId, puuid)) {
    throw new InvalidRiotHistoryMatchError(
      "Riot match identity did not match the requested account",
    );
  }
  const participant = detail.info.participants.find((item) =>
    item.puuid === puuid
  )!;
  if (!Number.isFinite(detail.info.gameCreation) ||
    !Number.isFinite(detail.info.gameDuration) || detail.info.gameDuration <= 0) {
    throw new InvalidRiotHistoryMatchError("Riot match metadata is invalid");
  }

  return await db.transaction(async (tx) => {
    await tx.execute(sql`
      select pg_advisory_xact_lock(
        hashtext(${riotAccountId}),
        hashtext(${riotMatchId})
      )
    `);
    let [matchRow] = await tx.select().from(matches)
      .where(eq(matches.riotMatchId, riotMatchId)).limit(1);
    if (!matchRow) {
      await tx.insert(matches).values({
        riotMatchId,
        rawDetail: detail,
        ...(timeline ? { rawTimeline: timeline } : {}),
        patchVersion: detail.info.gameVersion,
        queueId: detail.info.queueId,
        gameCreation: new Date(detail.info.gameCreation),
        gameDurationSeconds: detail.info.gameDuration,
      }).onConflictDoNothing({ target: matches.riotMatchId });
      [matchRow] = await tx.select().from(matches)
        .where(eq(matches.riotMatchId, riotMatchId)).limit(1);
    }
    if (!matchRow) throw new Error("Could not persist the Riot match row");

    // A verified cache entry is shared by match ID. Fill only empty cache slots;
    // never replace a payload another request already stored.
    const cacheUpdate: Partial<typeof matches.$inferInsert> = {};
    if (!isOwnedRiotDetail(
      matchRow.rawDetail as RiotMatch | null,
      riotMatchId,
      puuid,
    )) cacheUpdate.rawDetail = detail;
    if (!matchRow.rawTimeline && timeline) cacheUpdate.rawTimeline = timeline;
    if (Object.keys(cacheUpdate).length > 0) {
      await tx.update(matches).set(cacheUpdate).where(eq(matches.id, matchRow.id));
    }

    const [existingParticipant] = await tx.select({
      id: matchParticipants.id,
    }).from(matchParticipants).where(and(
      eq(matchParticipants.matchId, matchRow.id),
      eq(matchParticipants.riotAccountId, riotAccountId),
    )).limit(1);
    if (existingParticipant) return false;

    const csTotal = participant.totalMinionsKilled +
      participant.neutralMinionsKilled;
    const minutes = detail.info.gameDuration / 60;
    const team = detail.info.participants.filter((item) =>
      item.teamId === participant.teamId
    );
    const teamKills = team.reduce((sum, item) => sum + item.kills, 0);
    const participantRows = await tx.insert(matchParticipants).values({
      matchId: matchRow.id,
      riotAccountId,
      puuid,
      champion: participant.championName,
      role: participant.teamPosition || null,
      teamId: participant.teamId,
      win: participant.win,
      kills: participant.kills,
      deaths: participant.deaths,
      assists: participant.assists,
      csTotal,
      visionScore: participant.visionScore,
      goldTotal: participant.goldEarned,
      damageTotal: participant.totalDamageDealtToChampions,
      rawStats: participant,
    }).returning({ id: matchParticipants.id });
    const participantRow = participantRows[0];
    if (!participantRow) throw new Error("Could not persist the Riot participant");

    const deathsBefore10 = timeline
      ? countDeathsBefore10(timeline, participant.participantId)
      : null;
    await tx.insert(matchMetrics).values({
      matchParticipantId: participantRow.id,
      csPerMin: csTotal / minutes,
      kda: (participant.kills + participant.assists) /
        Math.max(participant.deaths, 1),
      visionScorePerMin: participant.visionScore / minutes,
      deathsBefore10,
      goldPerMin: participant.goldEarned / minutes,
      damagePerMin: participant.totalDamageDealtToChampions / minutes,
      killParticipation: teamKills > 0
        ? (participant.kills + participant.assists) / teamKills
        : 0,
    });

    const teammates = team.filter((item) => item.puuid !== puuid);
    if (teammates.length > 0) {
      await tx.insert(matchTeammates).values(teammates.map((item) => ({
        matchParticipantId: participantRow.id,
        puuid: item.puuid,
        summonerName: item.riotIdGameName || "Invocador",
        profileIconId: item.profileIcon ?? null,
        win: item.win,
      })));
    }
    return true;
  });
}

const HISTORY_BACKFILL_LIMIT = 20;
const HISTORY_PAGE_SIZE = 100;
const HISTORY_SCAN_LIMIT = 500;

async function ingestMatchesLocked(riotAccountId: string, puuid: string) {
  const [job] = await db
    .insert(ingestionJobs)
    .values({
      riotAccountId,
      status: "running",
      matchesRequested: MATCHES_TO_FETCH,
      startedAt: new Date(),
    })
    .returning();

  let processed = 0;
  let newlyStored = 0;
  let jobError: string | null = null;

  try {
    const matchIds = await getMatchIdsByPuuid(puuid, MATCHES_TO_FETCH);

    for (const riotMatchId of matchIds) {
      const [matchRow] = await db
        .select()
        .from(matches)
        .where(eq(matches.riotMatchId, riotMatchId))
        .limit(1);

      if (matchRow) {
        const [existingParticipant] = await db
          .select()
          .from(matchParticipants)
          .where(
            and(
              eq(matchParticipants.matchId, matchRow.id),
              eq(matchParticipants.riotAccountId, riotAccountId),
            ),
          )
          .limit(1);
        if (existingParticipant) {
          processed++;
          continue;
        }
      }

      const detail = await getMatchById(riotMatchId);
      const participant = detail.info.participants.find((p) =>
        p.puuid === puuid
      );
      if (!participant) {
        processed++;
        continue;
      }

      let timeline: RiotMatchTimeline | null = null;
      try {
        timeline = await getMatchTimeline(riotMatchId);
      } catch {
        timeline = null;
      }
      if (await persistOwnedMatch(riotAccountId, puuid, riotMatchId, detail, timeline)) {
        newlyStored++;
      }

      processed++;
    }
  } catch (err) {
    jobError = err instanceof RiotRateLimitError
      ? `Rate limit alcanzado — se guardaron ${processed} de ${MATCHES_TO_FETCH} partidas`
      : err instanceof Error
      ? err.message
      : String(err);
  }

  await shiftHistoryCursorForNewHeadMatches(riotAccountId, newlyStored);

  await db
    .update(ingestionJobs)
    .set({
      status: jobError ? "error" : "done",
      matchesIngested: processed,
      finishedAt: new Date(),
      error: jobError,
    })
    .where(eq(ingestionJobs.id, job.id));

  return { processed, partial: !!jobError, error: jobError };
}

async function ingestMatches(riotAccountId: string, puuid: string) {
  return await withAccountHistoryLock(riotAccountId, () =>
    ingestMatchesLocked(riotAccountId, puuid)
  );
}

/** Keep the offset anchored after newly synced games at Riot's newest-first head. */
export async function shiftHistoryCursorForNewHeadMatches(
  riotAccountId: string,
  newlyStored: number,
): Promise<void> {
  if (!Number.isInteger(newlyStored) || newlyStored <= 0) return;
  await db.update(matchHistoryCursors).set({
    nextStart: sql`${matchHistoryCursors.nextStart} + ${newlyStored}`,
    exhausted: false,
    updatedAt: new Date(),
  }).where(eq(matchHistoryCursors.riotAccountId, riotAccountId));
}

export class HistoryImportUpstreamError extends Error {
  retryAfterSeconds: number | null;
  progress: HistoryImportResult | null;

  constructor(
    retryAfterSeconds: number | null = null,
    progress: HistoryImportResult | null = null,
  ) {
    super("Riot history import failed");
    this.retryAfterSeconds = retryAfterSeconds;
    this.progress = progress;
  }
}

export type HistoryImportDependencies = {
  getMatchIds: (
    puuid: string,
    start: number,
    count: number,
  ) => Promise<string[]>;
  getMatch: (riotMatchId: string) => Promise<RiotMatch>;
};

const fetchHistoryWithTimeout: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(10_000) });

const DEFAULT_HISTORY_IMPORT_DEPENDENCIES: HistoryImportDependencies = {
  getMatchIds: (puuid, start, count) =>
    getMatchIdsByPuuid(puuid, count, fetchHistoryWithTimeout, {
      start,
      bulk: true,
    }),
  getMatch: (riotMatchId) =>
    getMatchById(riotMatchId, fetchHistoryWithTimeout, { bulk: true }),
};

export type HistoryImportResult = {
  loaded: number;
  alreadyStored: number;
  scanned: number;
  hasMore: boolean;
  storedTotal: number;
  message?: string;
  partial?: boolean;
};

const historyImports = new Map<string, Promise<HistoryImportResult>>();

async function ensureHistoryCursor(riotAccountId: string) {
  await db.insert(matchHistoryCursors).values({ riotAccountId })
    .onConflictDoNothing({ target: matchHistoryCursors.riotAccountId });
  const [cursor] = await db.select().from(matchHistoryCursors).where(
    eq(matchHistoryCursors.riotAccountId, riotAccountId),
  ).limit(1);
  if (!cursor) throw new Error("History cursor could not be initialized");
  return cursor;
}

async function countStoredHistory(riotAccountId: string): Promise<number> {
  const rows = await db.select({ riotMatchId: matches.riotMatchId })
    .from(matchParticipants).innerJoin(
      matches,
      eq(matches.id, matchParticipants.matchId),
    ).where(eq(matchParticipants.riotAccountId, riotAccountId));
  return new Set(rows.map((row) => row.riotMatchId)).size;
}

async function setHistoryCursor(input: {
  riotAccountId: string;
  expectedStart: number;
  nextStart: number;
  exhausted?: boolean;
}): Promise<boolean> {
  const updated = await db.update(matchHistoryCursors).set({
    nextStart: input.nextStart,
    ...(input.exhausted === undefined ? {} : { exhausted: input.exhausted }),
    updatedAt: new Date(),
  }).where(and(
    eq(matchHistoryCursors.riotAccountId, input.riotAccountId),
    eq(matchHistoryCursors.nextStart, input.expectedStart),
  )).returning({ nextStart: matchHistoryCursors.nextStart });
  return updated.length > 0;
}

async function storedMatchIds(riotAccountId: string): Promise<Set<string>> {
  const rows = await db.select({ riotMatchId: matches.riotMatchId })
    .from(matchParticipants).innerJoin(
      matches,
      eq(matches.id, matchParticipants.matchId),
    ).where(eq(matchParticipants.riotAccountId, riotAccountId));
  return new Set(rows.map((row) => row.riotMatchId));
}

async function getVerifiedHistoryDetail(
  riotMatchId: string,
  puuid: string,
  dependencies: HistoryImportDependencies,
): Promise<RiotMatch | null> {
  const [cached] = await db.select({ rawDetail: matches.rawDetail }).from(
    matches,
  ).where(eq(matches.riotMatchId, riotMatchId)).limit(1);
  const cachedDetail = cached?.rawDetail as RiotMatch | null | undefined;
  if (isOwnedRiotDetail(cachedDetail ?? null, riotMatchId, puuid)) {
    return cachedDetail ?? null;
  }
  const detail = await dependencies.getMatch(riotMatchId);
  if (!detail || detail.metadata?.matchId !== riotMatchId) {
    throw new InvalidRiotHistoryMatchError(
      "Riot returned a different match identity",
    );
  }
  if (!Array.isArray(detail.info?.participants)) {
    throw new InvalidRiotHistoryMatchError("Riot match detail is invalid");
  }
  return detail.info.participants.some((participant) => participant.puuid === puuid)
    ? detail
    : null;
}

async function importHistoryLocked(
  riotAccountId: string,
  puuid: string,
  requestedCount: number,
  dependencies: HistoryImportDependencies,
): Promise<HistoryImportResult> {
  const cursor = await ensureHistoryCursor(riotAccountId);
  let start = cursor.nextStart;
  let exhausted = cursor.exhausted;
  const knownIds = await storedMatchIds(riotAccountId);
  let loaded = 0;
  let alreadyStored = 0;
  let scanned = 0;
  let skippedIdentity = 0;
  let message: string | undefined;

  try {
    while (!exhausted && loaded < requestedCount && scanned < HISTORY_SCAN_LIMIT) {
    const pageSize = Math.min(HISTORY_PAGE_SIZE, HISTORY_SCAN_LIMIT - scanned);
    const pageStart = start;
    let ids: string[];
    try {
      ids = await dependencies.getMatchIds(puuid, start, pageSize);
      if (!Array.isArray(ids)) throw new Error("Invalid Riot match ID list");
    } catch (error) {
      throw new HistoryImportUpstreamError(
        error instanceof RiotRateLimitError ? error.retryAfterSeconds : null,
      );
    }

    if (ids.length === 0) {
      exhausted = true;
      await setHistoryCursor({
        riotAccountId,
        expectedStart: start,
        nextStart: start,
        exhausted: true,
      });
      break;
    }

    let processedPageIds = 0;
    for (const riotMatchId of ids) {
      if (scanned >= HISTORY_SCAN_LIMIT || loaded >= requestedCount) break;
      const offset = start;
      scanned++;
      processedPageIds++;

      if (typeof riotMatchId !== "string" || riotMatchId.length === 0) {
        skippedIdentity++;
        await setHistoryCursor({
          riotAccountId,
          expectedStart: offset,
          nextStart: offset + 1,
          exhausted: false,
        });
        start = offset + 1;
        continue;
      }

      if (knownIds.has(riotMatchId)) {
        alreadyStored++;
        await setHistoryCursor({
          riotAccountId,
          expectedStart: offset,
          nextStart: offset + 1,
          exhausted: false,
        });
        start = offset + 1;
        continue;
      }

      let detail: RiotMatch | null;
      try {
        detail = await getVerifiedHistoryDetail(
          riotMatchId,
          puuid,
          dependencies,
        );
      } catch (error) {
        if (error instanceof InvalidRiotHistoryMatchError) {
          skippedIdentity++;
          await setHistoryCursor({
            riotAccountId,
            expectedStart: offset,
            nextStart: offset + 1,
            exhausted: false,
          });
          start = offset + 1;
          continue;
        }
        // The cursor stays on this match so a retry fetches it again; it was
        // not scanned yet.
        scanned--;
        processedPageIds--;
        throw new HistoryImportUpstreamError(
          error instanceof RiotRateLimitError ? error.retryAfterSeconds : null,
        );
      }

      if (!detail) {
        skippedIdentity++;
        await setHistoryCursor({
          riotAccountId,
          expectedStart: offset,
          nextStart: offset + 1,
          exhausted: false,
        });
        start = offset + 1;
        continue;
      }

      const inserted = await persistOwnedMatch(
        riotAccountId,
        puuid,
        riotMatchId,
        detail,
      );
      if (inserted) {
        loaded++;
        knownIds.add(riotMatchId);
      } else {
        alreadyStored++;
        knownIds.add(riotMatchId);
      }
      await setHistoryCursor({
        riotAccountId,
        expectedStart: offset,
        nextStart: offset + 1,
        exhausted: false,
      });
      start = offset + 1;
    }

    if (
      processedPageIds === ids.length && ids.length < pageSize &&
      start === pageStart + processedPageIds
    ) {
      exhausted = true;
      await setHistoryCursor({
        riotAccountId,
        expectedStart: start,
        nextStart: start,
        exhausted: true,
      });
    }
    if (processedPageIds === 0) break;
    }
  } catch (error) {
    if (!(error instanceof HistoryImportUpstreamError)) throw error;
    const storedTotal = await countStoredHistory(riotAccountId);
    throw new HistoryImportUpstreamError(error.retryAfterSeconds, {
      loaded,
      alreadyStored,
      scanned,
      hasMore: true,
      storedTotal,
      message: "Riot interrumpió la carga. Puedes volver a intentarlo.",
      partial: true,
    });
  }

  if (!exhausted && scanned >= HISTORY_SCAN_LIMIT) {
    message = "Se revisaron 500 identificadores; vuelve a cargar para continuar.";
  } else if (skippedIdentity > 0) {
    message = "Riot devolvió algunas partidas que no se pudieron vincular a esta cuenta.";
  }
  const storedTotal = await countStoredHistory(riotAccountId);
  return {
    loaded,
    alreadyStored,
    scanned,
    hasMore: !exhausted,
    storedTotal,
    ...(message ? { message } : {}),
  };
}

/** Import a bounded page of older Riot matches for the user's linked account. */
export async function loadMoreRiotHistory(
  userId: string,
  requestedCount = HISTORY_BACKFILL_LIMIT,
  dependencies: HistoryImportDependencies = DEFAULT_HISTORY_IMPORT_DEPENDENCIES,
): Promise<HistoryImportResult> {
  if (!Number.isInteger(requestedCount) || requestedCount < 1 ||
    requestedCount > HISTORY_BACKFILL_LIMIT) {
    throw new RangeError("History import count must be between 1 and 20");
  }
  const [account] = await db.select({ id: riotAccounts.id, puuid: riotAccounts.puuid })
    .from(riotAccounts).where(eq(riotAccounts.userId, userId)).limit(1);
  if (!account) throw new NotLinkedError("No Riot account is linked");

  const key = `${account.id}:${requestedCount}`;
  const inFlight = historyImports.get(key);
  if (inFlight) return await inFlight;
  const request = withAccountHistoryLock(account.id, () =>
    importHistoryLocked(account.id, account.puuid, requestedCount, dependencies)
  ).finally(() => historyImports.delete(key));
  historyImports.set(key, request);
  return await request;
}

export async function linkRiotAccount(
  userId: string,
  gameName: string,
  tagLine: string,
) {
  const [existing] = await db
    .select()
    .from(riotAccounts)
    .where(eq(riotAccounts.userId, userId))
    .limit(1);
  if (existing) {
    throw new AlreadyLinkedError("Ya tenés una cuenta de Riot vinculada");
  }

  const account = await getAccountByRiotId(gameName, tagLine);

  const [taken] = await db
    .select()
    .from(riotAccounts)
    .where(eq(riotAccounts.puuid, account.puuid))
    .limit(1);
  if (taken) {
    throw new PuuidTakenError("Esa cuenta de Riot ya está vinculada a otro usuario");
  }

  const summoner = await getSummonerByPuuid(account.puuid);
  const soloRank = await getSoloRank(account.puuid);

  const [riotAccount] = await db
    .insert(riotAccounts)
    .values({
      userId,
      puuid: account.puuid,
      summonerName: account.gameName,
      tagLine: account.tagLine,
      region: "LAN",
      profileIconId: summoner.profileIconId,
      summonerLevel: summoner.summonerLevel,
      ...soloRank,
    })
    .returning();

  const result = await ingestMatches(riotAccount.id, account.puuid);
  await saveWeaknessesBestEffort(riotAccount.id);

  return {
    account: riotAccount,
    ingested: result.processed,
    partial: result.partial,
  };
}

export async function syncRiotAccount(userId: string) {
  const [riotAccount] = await db
    .select()
    .from(riotAccounts)
    .where(eq(riotAccounts.userId, userId))
    .limit(1);
  if (!riotAccount) {
    throw new NotLinkedError("No tenés una cuenta de Riot vinculada");
  }

  const summoner = await getSummonerByPuuid(riotAccount.puuid);
  const soloRank = await getSoloRank(riotAccount.puuid);
  const [updatedAccount] = await db
    .update(riotAccounts)
    .set({
      profileIconId: summoner.profileIconId,
      summonerLevel: summoner.summonerLevel,
      ...soloRank,
    })
    .where(eq(riotAccounts.id, riotAccount.id))
    .returning();

  const result = await ingestMatches(riotAccount.id, riotAccount.puuid);
  await saveWeaknessesBestEffort(riotAccount.id);

  return {
    account: updatedAccount,
    ingested: result.processed,
    partial: result.partial,
  };
}

export async function getStoredRiotAccount(userId: string) {
  const [riotAccount] = await db
    .select()
    .from(riotAccounts)
    .where(eq(riotAccounts.userId, userId))
    .limit(1);
  if (!riotAccount) return null;

  const participants = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.riotAccountId, riotAccount.id));

  const combined = [];
  for (const p of participants) {
    const [m] = await db
      .select({ id: matches.id, riotMatchId: matches.riotMatchId, patchVersion: matches.patchVersion,
        queueId: matches.queueId, gameCreation: matches.gameCreation, gameDurationSeconds: matches.gameDurationSeconds })
      .from(matches)
      .where(eq(matches.id, p.matchId))
      .limit(1);
    const [metrics] = await db
      .select()
      .from(matchMetrics)
      .where(eq(matchMetrics.matchParticipantId, p.id))
      .limit(1);
    combined.push({ ...p, match: m, metrics });
  }

  combined.sort((a, b) =>
    (b.match?.gameCreation.getTime() ?? 0) -
    (a.match?.gameCreation.getTime() ?? 0)
  );

  const [championStats, recentTeammates, [lastSuccessfulSync]] = await Promise.all([
    getChampionStats(riotAccount.id),
    getRecentTeammates(riotAccount.id),
    db.select({ finishedAt: ingestionJobs.finishedAt })
      .from(ingestionJobs)
      .where(and(
        eq(ingestionJobs.riotAccountId, riotAccount.id),
        eq(ingestionJobs.status, "done"),
        isNotNull(ingestionJobs.finishedAt),
      ))
      .orderBy(desc(ingestionJobs.finishedAt))
      .limit(1),
  ]);

  return {
    account: riotAccount,
    matches: combined.slice(0, MATCHES_TO_FETCH),
    championStats,
    recentTeammates,
    lastSyncedAt: lastSuccessfulSync?.finishedAt ?? null,
  };
}

export async function getChampionStats(riotAccountId: string) {
  const participants = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.riotAccountId, riotAccountId));

  const byChampion = new Map<string, {
    champion: string;
    games: number;
    wins: number;
    killsSum: number;
    deathsSum: number;
    assistsSum: number;
    kdaSum: number;
  }>();

  for (const p of participants) {
    const entry = byChampion.get(p.champion) ?? {
      champion: p.champion,
      games: 0,
      wins: 0,
      killsSum: 0,
      deathsSum: 0,
      assistsSum: 0,
      kdaSum: 0,
    };
    entry.games++;
    if (p.win) entry.wins++;
    entry.killsSum += p.kills;
    entry.deathsSum += p.deaths;
    entry.assistsSum += p.assists;

    const [metrics] = await db
      .select()
      .from(matchMetrics)
      .where(eq(matchMetrics.matchParticipantId, p.id))
      .limit(1);
    entry.kdaSum += metrics?.kda ??
      (p.kills + p.assists) / Math.max(p.deaths, 1);

    byChampion.set(p.champion, entry);
  }

  return [...byChampion.values()]
    .map((c) => ({
      champion: c.champion,
      games: c.games,
      winRate: Math.round((c.wins / c.games) * 100),
      avgKills: c.killsSum / c.games,
      avgDeaths: c.deathsSum / c.games,
      avgAssists: c.assistsSum / c.games,
      avgKda: c.kdaSum / c.games,
    }))
    .sort((a, b) => b.games - a.games);
}

export async function getRecentTeammates(riotAccountId: string) {
  const participants = await db
    .select({ id: matchParticipants.id })
    .from(matchParticipants)
    .where(eq(matchParticipants.riotAccountId, riotAccountId));

  const byTeammate = new Map<
    string,
    {
      puuid: string;
      summonerName: string;
      profileIconId: number | null;
      games: number;
      wins: number;
    }
  >();

  for (const p of participants) {
    const teammates = await db
      .select()
      .from(matchTeammates)
      .where(eq(matchTeammates.matchParticipantId, p.id));

    for (const t of teammates) {
      const entry = byTeammate.get(t.puuid) ?? {
        puuid: t.puuid,
        summonerName: t.summonerName,
        profileIconId: t.profileIconId,
        games: 0,
        wins: 0,
      };
      if (entry.profileIconId == null && t.profileIconId != null) {
        entry.profileIconId = t.profileIconId;
      }
      entry.games++;
      if (t.win) entry.wins++;
      byTeammate.set(t.puuid, entry);
    }
  }

  const sortedTeammates = [...byTeammate.values()]
    .map((t) => ({ ...t, winRate: Math.round((t.wins / t.games) * 100) }))
    .sort((a, b) => b.games - a.games);

  // La tabla muestra siete jugadores; consulta solo esos PUUID y conserva sus rangos en caché.
  const topTeammates = await Promise.all(
    sortedTeammates.slice(0, 7).map(async (teammate) => ({
      ...teammate,
      soloTier: await getCachedTeammateSoloTier(teammate.puuid),
    })),
  );
  const topByPuuid = new Map(topTeammates.map((teammate) => [teammate.puuid, teammate]));

  return sortedTeammates.map((teammate) =>
    topByPuuid.get(teammate.puuid) ?? { ...teammate, soloTier: null }
  );
}
