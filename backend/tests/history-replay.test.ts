// Riot mocks keep the async signature of the real dependencies.
// deno-lint-ignore-file require-await
import "./test_setup.ts";
import { assert, assertEquals, assertExists } from "jsr:@std/assert@^1.0.0";
import { count, eq, inArray } from "npm:drizzle-orm@^0.36.0";
import { app } from "../src/app.ts";
import { signSessionToken } from "../src/auth/jwt.ts";
import {
  advanceTrainingReplay,
  prepareTrainingReplay,
  ReplayBlockOrderError,
  ReplaySourceConflictError,
  TrainingReplayUpstreamError,
  type TrainingReplayDependencies,
} from "../src/analysis/trainingReplay.ts";
import { db } from "../src/db/client.ts";
import {
  matchHistoryCursors,
  matchMetrics,
  matchParticipants,
  matchTeammates,
  matches,
  playerProfiles,
  riotAccounts,
  trainingEvaluations,
  trainingReplayEvaluations,
  trainingReplays,
  users,
} from "../src/db/schema.ts";
import {
  HistoryImportUpstreamError,
  loadMoreRiotHistory,
  shiftHistoryCursorForNewHeadMatches,
  type HistoryImportDependencies,
} from "../src/riot/ingest.ts";
import type {
  RiotAccount,
  RiotMatch,
  RiotMatchParticipant,
} from "../src/riot/client.ts";

type Owner = {
  userId: string;
  accountId: string;
  puuid: string;
  cookie: string;
};

type DetailOptions = {
  index: number;
  queueId?: number;
  role?: string;
  duration?: number;
};

async function createOwner(input: {
  puuid?: string;
  primaryRole?: string | null;
} = {}): Promise<Owner> {
  const [user] = await db.insert(users).values({
    email: `history-replay-${crypto.randomUUID()}@example.com`,
    passwordHash: "unused-for-history-replay-test",
  }).returning();
  const puuid = input.puuid ?? `owner-${crypto.randomUUID()}`;
  const [account] = await db.insert(riotAccounts).values({
    userId: user.id,
    puuid,
    summonerName: "History tester",
    tagLine: "TEST",
    region: "LAN",
  }).returning();
  if (input.primaryRole !== undefined && input.primaryRole !== null) {
    await db.insert(playerProfiles).values({
      userId: user.id,
      primaryRole: input.primaryRole,
    });
  }
  return {
    userId: user.id,
    accountId: account.id,
    puuid,
    cookie: `session=${await signSessionToken(user.id)}`,
  };
}

function makeDetail(
  puuid: string,
  riotMatchId: string,
  options: DetailOptions,
): RiotMatch {
  const own: RiotMatchParticipant = {
    participantId: 1,
    puuid,
    riotIdGameName: "Replay source",
    riotIdTagline: "LAN",
    profileIcon: 1,
    championName: "Aatrox",
    teamPosition: options.role ?? "TOP",
    teamId: 100,
    win: options.index % 2 === 0,
    kills: 5,
    deaths: 4,
    assists: 8,
    totalMinionsKilled: 190,
    neutralMinionsKilled: 12,
    visionScore: 42,
    goldEarned: 12_000,
    totalDamageDealtToChampions: 17_000,
    damageDealtToTurrets: 3_000,
    wardsKilled: 4,
    wardsPlaced: 12,
    visionWardsBoughtInGame: 2,
    totalDamageTaken: 20_000,
    totalHeal: 600,
    totalHealsOnTeammates: 100,
    totalDamageShieldedOnTeammates: 50,
    timeCCingOthers: 40,
    dragonKills: 0,
    baronKills: 0,
    turretKills: 1,
    inhibitorKills: 0,
  };
  const allies = [3, 4, 2, 1].map((kills, index) => ({
    ...own,
    participantId: index + 2,
    puuid: `${puuid}-ally-${options.index}-${index}`,
    teamPosition: ["JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"][index],
    kills,
    totalDamageDealtToChampions: 5_000 + index * 500,
  }));
  const enemies = Array.from({ length: 5 }, (_, index) => ({
    ...own,
    participantId: index + 6,
    puuid: `${puuid}-enemy-${options.index}-${index}`,
    teamId: 200,
  }));
  return {
    metadata: { matchId: riotMatchId },
    info: {
      mapId: 11,
      gameVersion: "16.1.1",
      queueId: options.queueId ?? 420,
      gameCreation: Date.UTC(2026, 0, 1) + options.index * 86_400_000,
      gameDuration: options.duration ?? 1_800,
      participants: [own, ...allies, ...enemies],
    },
  };
}

async function seedStoredHistory(
  owner: Owner,
  id: string,
  detail: RiotMatch,
): Promise<void> {
  const [match] = await db.insert(matches).values({
    riotMatchId: id,
    rawDetail: detail,
    patchVersion: detail.info.gameVersion,
    queueId: detail.info.queueId,
    gameCreation: new Date(detail.info.gameCreation),
    gameDurationSeconds: detail.info.gameDuration,
  }).returning();
  const participant = detail.info.participants.find((item) =>
    item.puuid === owner.puuid
  )!;
  const [storedParticipant] = await db.insert(matchParticipants).values({
    matchId: match.id,
    riotAccountId: owner.accountId,
    puuid: owner.puuid,
    champion: participant.championName,
    role: participant.teamPosition,
    teamId: participant.teamId,
    win: participant.win,
    kills: participant.kills,
    deaths: participant.deaths,
    assists: participant.assists,
    csTotal: participant.totalMinionsKilled + participant.neutralMinionsKilled,
    visionScore: participant.visionScore,
    goldTotal: participant.goldEarned,
    damageTotal: participant.totalDamageDealtToChampions,
    rawStats: participant,
  }).returning();
  await db.insert(matchMetrics).values({
    matchParticipantId: storedParticipant.id,
    csPerMin: 6,
    kda: 3.25,
    visionScorePerMin: 1.4,
    deathsBefore10: null,
    goldPerMin: 400,
    damagePerMin: 566,
    killParticipation: 0.5,
  });
}


function withHistoryDependencies(input: {
  puuid: string;
  ids: string[];
  details: Map<string, RiotMatch>;
  starts?: number[];
  getMatch?: (id: string) => Promise<RiotMatch>;
}): HistoryImportDependencies {
  return {
    getMatchIds: async (puuid, start, count) => {
      assertEquals(puuid, input.puuid);
      input.starts?.push(start);
      return input.ids.slice(start, start + count);
    },
    getMatch: async (id) => {
      if (input.getMatch) return await input.getMatch(id);
      const detail = input.details.get(id);
      assertExists(detail, `unexpected Riot match ${id}`);
      return detail;
    },
  };
}

function withReplayEnvironment<T>(run: () => Promise<T>): Promise<T> {
  const previousEnabled = Deno.env.get("ENABLE_TRAINING_REPLAY");
  const previousEnvironment = Deno.env.get("DENO_ENV");
  Deno.env.set("ENABLE_TRAINING_REPLAY", "true");
  Deno.env.delete("DENO_ENV");
  return run().finally(() => {
    if (previousEnabled === undefined) Deno.env.delete("ENABLE_TRAINING_REPLAY");
    else Deno.env.set("ENABLE_TRAINING_REPLAY", previousEnabled);
    if (previousEnvironment === undefined) Deno.env.delete("DENO_ENV");
    else Deno.env.set("DENO_ENV", previousEnvironment);
  });
}

function makeReplayDependencies(input: {
  puuid: string;
  ids: string[];
  details: Map<string, RiotMatch>;
  exports: unknown[];
  failAt?: string;
  calls?: { source: number; league: number; detail: number; starts: number[] };
}): TrainingReplayDependencies {
  const calls = input.calls ?? { source: 0, league: 0, detail: 0, starts: [] };
  return {
    getSourceAccount: async (gameName, tagLine): Promise<RiotAccount> => {
      calls.source++;
      return { puuid: input.puuid, gameName, tagLine };
    },
    getLeagueEntries: async (puuid) => {
      calls.league++;
      assertEquals(puuid, input.puuid);
      return [
        {
          queueType: "RANKED_FLEX_SR",
          tier: "GOLD",
          rank: "II",
          leaguePoints: 40,
          wins: 30,
          losses: 24,
        },
        {
          queueType: "RANKED_SOLO_5x5",
          tier: "DIAMOND",
          rank: "IV",
          leaguePoints: 0,
          wins: 1,
          losses: 1,
        },
      ];
    },
    getMatchIds: async (puuid, start, count, queueId) => {
      assertEquals(puuid, input.puuid);
      assertEquals(queueId, 440);
      calls.starts.push(start);
      return input.ids.slice(start, start + count);
    },
    getMatch: async (id) => {
      calls.detail++;
      if (id === input.failAt) throw new Error("fixture Riot outage");
      const detail = input.details.get(id);
      assertExists(detail, `unexpected replay match ${id}`);
      return detail;
    },
    now: () => new Date("2026-12-13T12:00:00.000Z"),
    exportReplay: (value) => {
      input.exports.push(value);
      return Promise.resolve();
    },
  };
}

Deno.test("history load-more imports older mixed queues with a persisted gap-safe cursor", async () => {
  const owner = await createOwner();
  const prefix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const details = new Map<string, RiotMatch>();
  const chronologicalIds = Array.from({ length: 55 }, (_, index) =>
    `LA1_MORE_${prefix}_${String(index).padStart(3, "0")}`
  );
  const apiIds = [...chronologicalIds].reverse();
  chronologicalIds.forEach((id, index) => {
    details.set(id, makeDetail(owner.puuid, id, {
      index,
      queueId: [420, 440, 450, 400][index % 4],
    }));
  });
  for (const id of apiIds.slice(0, 10)) {
    await seedStoredHistory(owner, id, details.get(id)!);
  }

  const unauthorized = await app.request("/riot/matches/load-more", {
    method: "POST",
  });
  assertEquals(unauthorized.status, 401);
  const invalidCount = await app.request("/riot/matches/load-more", {
    method: "POST",
    headers: { cookie: owner.cookie, "content-type": "application/json" },
    body: JSON.stringify({ count: 21 }),
  });
  assertEquals(invalidCount.status, 400);
  const invalidRole = await app.request("/riot/matches?role=MID", {
    headers: { cookie: owner.cookie },
  });
  assertEquals(invalidRole.status, 400);

  const firstStarts: number[] = [];
  const first = await loadMoreRiotHistory(
    owner.userId,
    20,
    withHistoryDependencies({
      puuid: owner.puuid,
      ids: apiIds,
      details,
      starts: firstStarts,
    }),
  );
  assertEquals(firstStarts, [0]);
  assertEquals(first.loaded, 20);
  assertEquals(first.alreadyStored, 10);
  assertEquals(first.scanned, 30);
  assertEquals(first.hasMore, true);
  assertEquals(first.storedTotal, 30);
  const [cursorAfterFirst] = await db.select().from(matchHistoryCursors).where(
    eq(matchHistoryCursors.riotAccountId, owner.accountId),
  );
  assertEquals(cursorAfterFirst.nextStart, 30);

  const newestId = `LA1_MORE_${prefix}_NEW`;
  const newestDetail = makeDetail(owner.puuid, newestId, {
    index: 60,
    queueId: 420,
  });
  details.set(newestId, newestDetail);
  await seedStoredHistory(owner, newestId, newestDetail);
  await shiftHistoryCursorForNewHeadMatches(owner.accountId, 1);
  const idsAfterSync = [newestId, ...apiIds];
  const secondStarts: number[] = [];
  const second = await loadMoreRiotHistory(
    owner.userId,
    20,
    withHistoryDependencies({
      puuid: owner.puuid,
      ids: idsAfterSync,
      details,
      starts: secondStarts,
    }),
  );
  assertEquals(secondStarts, [31]);
  assertEquals(second.loaded, 20);
  assertEquals(second.alreadyStored, 0);
  assertEquals(second.scanned, 20);
  assertEquals(second.hasMore, true);
  assertEquals(second.storedTotal, 51);

  const third = await loadMoreRiotHistory(
    owner.userId,
    20,
    withHistoryDependencies({
      puuid: owner.puuid,
      ids: idsAfterSync,
      details,
    }),
  );
  assertEquals(third.loaded, 5);
  assertEquals(third.hasMore, false);
  assertEquals(third.storedTotal, 56);

  const participants = await db.select().from(matchParticipants).where(
    eq(matchParticipants.riotAccountId, owner.accountId),
  );
  assertEquals(participants.length, 56);
  const metricRows = await db.select().from(matchMetrics).where(
    inArray(matchMetrics.matchParticipantId, participants.map((item) => item.id)),
  );
  assertEquals(metricRows.length, 56);
  // Imported history skips timelines, and the seeded rows have none either.
  assertEquals(metricRows.filter((item) => item.deathsBefore10 === null).length, 56);
  const teammateRows = await db.select().from(matchTeammates).where(
    inArray(matchTeammates.matchParticipantId, participants.map((item) => item.id)),
  );
  // Only the 45 imported matches store teammates; seeded rows have none.
  assertEquals(teammateRows.length, 45 * 4);
  const rawRows = await db.select({ queueId: matches.queueId, rawTimeline: matches.rawTimeline })
    .from(matches).innerJoin(
      matchParticipants,
      eq(matchParticipants.matchId, matches.id),
    ).where(eq(matchParticipants.riotAccountId, owner.accountId));
  assert(rawRows.some((row) => row.queueId === 440));
  assert(rawRows.some((row) => row.queueId === 450));
  assertEquals(rawRows.filter((row) => row.rawTimeline === null).length, 56);
});

Deno.test("history load-more preserves partial progress and concurrent retries do not double insert", async () => {
  const owner = await createOwner();
  const prefix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const ids = Array.from({ length: 35 }, (_, index) =>
    `LA1_PARTIAL_${prefix}_${String(index).padStart(3, "0")}`
  ).reverse();
  const details = new Map(ids.map((id, apiIndex) => [
    id,
    makeDetail(owner.puuid, id, { index: ids.length - apiIndex }),
  ]));
  let attempts = 0;
  let failed: unknown;
  try {
    await loadMoreRiotHistory(owner.userId, 20, withHistoryDependencies({
      puuid: owner.puuid,
      ids,
      details,
      getMatch: async (id) => {
        attempts++;
        if (attempts === 4) throw new Error("temporary Riot outage");
        return details.get(id)!;
      },
    }));
  } catch (error) {
    failed = error;
  }
  assert(failed instanceof HistoryImportUpstreamError);
  assertEquals(failed.progress?.loaded, 3);
  assertEquals(failed.progress?.scanned, 3);
  assertEquals(failed.progress?.partial, true);
  const [cursor] = await db.select().from(matchHistoryCursors).where(
    eq(matchHistoryCursors.riotAccountId, owner.accountId),
  );
  assertEquals(cursor.nextStart, 3);

  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => release = resolve);
  const isWaiting = new Promise<void>((resolve) => started = resolve);
  let first = true;
  const concurrentDependencies = withHistoryDependencies({
    puuid: owner.puuid,
    ids,
    details,
    getMatch: async (id) => {
      if (first) {
        first = false;
        started();
        await waiting;
      }
      return details.get(id)!;
    },
  });
  const one = loadMoreRiotHistory(owner.userId, 20, concurrentDependencies);
  await isWaiting;
  const two = loadMoreRiotHistory(owner.userId, 20, concurrentDependencies);
  release();
  const [oneResult, twoResult] = await Promise.all([one, two]);
  assertEquals(oneResult.loaded, 20);
  assertEquals(twoResult, oneResult);
  const participants = await db.select().from(matchParticipants).where(
    eq(matchParticipants.riotAccountId, owner.accountId),
  );
  assertEquals(participants.length, 23);
  const uniqueMatches = new Set(participants.map((item) => item.matchId));
  assertEquals(uniqueMatches.size, 23);
});

Deno.test("historical replay keeps the external Flex queue and rank snapshots isolated", async () => {
  await withReplayEnvironment(async () => {
    const owner = await createOwner();
    const sourcePuuid = `source-${crypto.randomUUID()}`;
    const prefix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    const ids = Array.from({ length: 37 }, (_, index) =>
      `LA1_REPLAY_${prefix}_${String(index).padStart(3, "0")}`
    ).reverse();
    const details = new Map<string, RiotMatch>();
    ids.forEach((id, apiIndex) => {
      const index = ids.length - apiIndex - 1;
      const rejected = index >= 35
        ? { queueId: 420 }
        : index >= 33
        ? { queueId: 440, duration: 800 }
        : index >= 31
        ? { queueId: 440, role: "JUNGLE" }
        : { queueId: 440 };
      details.set(id, makeDetail(sourcePuuid, id, { index, ...rejected }));
    });
    const exports: unknown[] = [];
    const calls = { source: 0, league: 0, detail: 0, starts: [] as number[] };
    const dependencies = makeReplayDependencies({
      puuid: sourcePuuid,
      ids,
      details,
      exports,
      calls,
    });
    const body = {
      role: "TOP",
      source: { gameName: "jeangelos", tagLine: "LAN", queueId: 440 },
      treatAsSoloQ: true,
    };
    const prepared = await prepareTrainingReplay(owner.userId, body, dependencies);
    const replay = prepared.replay;
    assertExists(replay);
    assertEquals(prepared.preferredRole, null);
    assertEquals(prepared.roles.map((role) => role.id), [
      "TOP",
      "JUNGLE",
      "MIDDLE",
      "BOTTOM",
      "UTILITY",
    ]);
    assertEquals(replay.role, "TOP");
    assertEquals(replay.roleSource, "user_selected");
    assertEquals(replay.sourceName, "jeangelos#LAN");
    assertEquals(replay.sourceQueueId, 440);
    assertEquals(replay.referenceQueueId, 420);
    assertEquals(replay.treatAsSoloQ, true);
    assertEquals(replay.sourceTier, "GOLD");
    assertEquals(replay.evaluationTier, "GOLD");
    assertEquals(replay.targetTier, "PLATINUM");
    assertEquals(replay.status, "ready");
    assertEquals(replay.collection.accepted, 30);
    assertEquals(replay.collection.scanned, 36);
    assertEquals(replay.collection.rejected, {
      wrong_queue: 2,
      short_game_or_remake: 2,
      wrong_role: 2,
    });
    assertEquals(replay.blocks.map((block) => block.count), [10, 10, 10]);
    assertEquals(replay.blocks[0].firstPlayedAt, new Date(Date.UTC(2026, 0, 1) + 1 * 86_400_000).toISOString());
    assertEquals(replay.blocks[2].lastPlayedAt, new Date(Date.UTC(2026, 0, 1) + 30 * 86_400_000).toISOString());
    assertEquals(replay.nextBlock, 1);
    assertExists(replay.sourceHash);
    assertEquals(calls.source, 1);
    assertEquals(calls.league, 1);
    assertEquals(calls.detail, 36);

    const [storedReplay] = await db.select().from(trainingReplays).where(
      eq(trainingReplays.id, replay.id),
    );
    assertEquals(storedReplay.sourcePuuid, sourcePuuid);
    assertEquals(storedReplay.sourceQueueId, 440);
    const [normalMatchCount] = await db.select({ total: count() }).from(
      matchParticipants,
    ).where(eq(matchParticipants.riotAccountId, owner.accountId));
    assertEquals(normalMatchCount.total, 0);
    const [normalEvaluationCount] = await db.select({ total: count() }).from(
      trainingEvaluations,
    ).where(eq(trainingEvaluations.riotAccountId, owner.accountId));
    assertEquals(normalEvaluationCount.total, 0);
    const profile = await db.select().from(playerProfiles).where(
      eq(playerProfiles.userId, owner.userId),
    );
    assertEquals(profile.length, 0);
    assertEquals(exports.length, 1);
    const exportText = JSON.stringify(exports[0]);
    assertEquals(exportText.includes(sourcePuuid), false);
    assertEquals(exportText.includes("passwordHash"), false);
    assertEquals(exportText.includes("example.com"), false);
    assertEquals((exports[0] as { blocks: Array<{ matches: unknown[] }> }).blocks.map((block) => block.matches.length), [10, 10, 10]);

    const resumed = await prepareTrainingReplay(
      owner.userId,
      { role: "TOP" },
      dependencies,
    );
    assertEquals(resumed.replay?.id, replay.id);
    assertEquals(calls.source, 1);
    assertEquals(calls.league, 1);
    assertEquals(calls.detail, 36);

    let conflict: unknown;
    try {
      await prepareTrainingReplay(owner.userId, {
        role: "TOP",
        source: { gameName: "other", tagLine: "LAN", queueId: 420 },
      }, dependencies);
    } catch (error) {
      conflict = error;
    }
    assert(conflict instanceof ReplaySourceConflictError);
    assertEquals(calls.source, 1);
    const [afterConflict] = await db.select({ total: count() }).from(
      trainingReplays,
    ).where(eq(trainingReplays.riotAccountId, owner.accountId));
    assertEquals(afterConflict.total, 1);

    let outOfOrder: unknown;
    try {
      await advanceTrainingReplay(
        owner.userId,
        replay.id,
        2,
        new Date("2026-12-13T12:00:00.000Z"),
        (value) => {
          exports.push(value);
          return Promise.resolve();
        },
      );
    } catch (error) {
      outOfOrder = error;
    }
    assert(outOfOrder instanceof ReplayBlockOrderError);
    assertEquals(outOfOrder.nextBlock, 1);

    const blockOne = await advanceTrainingReplay(
      owner.userId,
      replay.id,
      1,
      new Date("2026-12-13T12:00:00.000Z"),
      (value) => {
          exports.push(value);
          return Promise.resolve();
        },
    );
    assertEquals(blockOne.replay?.evaluatedBlocks, 1);
    assertEquals(blockOne.replay?.current?.matches[0].riotMatchId, replay.blocks[0].count === 10
      ? (storedReplay.matchesSnapshot[0] as { riotMatchId: string }).riotMatchId
      : "");
    const duplicateBlockOne = await advanceTrainingReplay(
      owner.userId,
      replay.id,
      1,
      new Date("2026-12-13T12:00:00.000Z"),
      (value) => {
          exports.push(value);
          return Promise.resolve();
        },
    );
    assertEquals(duplicateBlockOne.replay?.evaluatedBlocks, 1);
    const [afterBlockOne] = await db.select({ total: count() }).from(
      trainingReplayEvaluations,
    ).where(eq(trainingReplayEvaluations.replayId, replay.id));
    assertEquals(afterBlockOne.total, 1);

    const advanceTwo = () => advanceTrainingReplay(
      owner.userId,
      replay.id,
      2,
      new Date("2026-12-13T12:00:00.000Z"),
      (value) => {
          exports.push(value);
          return Promise.resolve();
        },
    );
    const [blockTwoA, blockTwoB] = await Promise.all([advanceTwo(), advanceTwo()]);
    assertEquals(blockTwoA.replay?.evaluatedBlocks, 2);
    assertEquals(blockTwoB.replay?.evaluatedBlocks, 2);
    const blockThree = await advanceTrainingReplay(
      owner.userId,
      replay.id,
      3,
      new Date("2026-12-13T12:00:00.000Z"),
      (value) => {
          exports.push(value);
          return Promise.resolve();
        },
    );
    assertEquals(blockThree.replay?.status, "complete");
    assertEquals(blockThree.replay?.evaluatedBlocks, 3);
    const [evalCount] = await db.select({ total: count() }).from(
      trainingReplayEvaluations,
    ).where(eq(trainingReplayEvaluations.replayId, replay.id));
    assertEquals(evalCount.total, 3);
    const [normalEvalsAfter] = await db.select({ total: count() }).from(
      trainingEvaluations,
    ).where(eq(trainingEvaluations.riotAccountId, owner.accountId));
    assertEquals(normalEvalsAfter.total, 0);
  });
});

Deno.test("replay collection stores partial failures and resumes without replacing the source", async () => {
  await withReplayEnvironment(async () => {
    const owner = await createOwner({ primaryRole: "MIDDLE" });
    const sourcePuuid = `source-${crypto.randomUUID()}`;
    const prefix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    const ids = Array.from({ length: 35 }, (_, index) =>
      `LA1_RETRY_${prefix}_${String(index).padStart(3, "0")}`
    ).reverse();
    const details = new Map(ids.map((id, apiIndex) => [
      id,
      makeDetail(sourcePuuid, id, { index: ids.length - apiIndex, queueId: 440 }),
    ]));
    const exports: unknown[] = [];
    const calls = { source: 0, league: 0, detail: 0, starts: [] as number[] };
    const failing = makeReplayDependencies({
      puuid: sourcePuuid,
      ids,
      details,
      exports,
      failAt: ids[3],
      calls,
    });
    let failure: unknown;
    try {
      await prepareTrainingReplay(owner.userId, {
        role: "TOP",
        source: { gameName: "jeangelos", tagLine: "LAN", queueId: 440 },
        treatAsSoloQ: true,
      }, failing);
    } catch (error) {
      failure = error;
    }
    assert(failure instanceof TrainingReplayUpstreamError);
    const [partial] = await db.select().from(trainingReplays).where(
      eq(trainingReplays.riotAccountId, owner.accountId),
    );
    assertExists(partial);
    assertEquals(partial.status, "failed");
    assertEquals((partial.matchesSnapshot as unknown[]).length, 3);
    assertEquals(partial.nextStart, 3);
    assertEquals(partial.sourceQueueId, 440);
    assertEquals(partial.treatAsSoloQ, true);
    assertEquals((exports[0] as { manifest: { accepted: number } }).manifest.accepted, 3);

    const resumeCalls = { source: 0, league: 0, detail: 0, starts: [] as number[] };
    const resumed = await prepareTrainingReplay(owner.userId, { role: "TOP" }, makeReplayDependencies({
      puuid: sourcePuuid,
      ids,
      details,
      exports,
      calls: resumeCalls,
    }));
    assertEquals(resumed.replay?.id, partial.id);
    assertEquals(resumed.replay?.status, "ready");
    assertEquals(resumed.replay?.sourceQueueId, 440);
    assertEquals(resumeCalls.source, 0);
    assertEquals(resumeCalls.league, 0);
    assertEquals(resumeCalls.starts[0], 3);
    assertEquals(new Set(resumed.replay?.blocks.flatMap((block) => block.count ? [block.firstPlayedAt] : [])).size, 3);

    let explicitRoleAllowed: unknown;
    try {
      const otherOwner = await createOwner({ primaryRole: "MIDDLE" });
      const otherSourcePuuid = `external-${crypto.randomUUID()}`;
      const otherIds = Array.from({ length: 30 }, (_, index) =>
        `LA1_EXTERNAL_${prefix}_${String(index).padStart(3, "0")}`
      ).reverse();
      const otherDetails = new Map(otherIds.map((id, apiIndex) => [
        id,
        makeDetail(otherSourcePuuid, id, { index: 30 - apiIndex, queueId: 440 }),
      ]));
      const selected = await prepareTrainingReplay(otherOwner.userId, {
        role: "TOP",
        source: { gameName: "jeangelos", tagLine: "LAN", queueId: 440 },
        treatAsSoloQ: true,
      }, makeReplayDependencies({
        puuid: otherSourcePuuid,
        ids: otherIds,
        details: otherDetails,
        exports: [],
      }));
      explicitRoleAllowed = selected.replay;
    } catch (error) {
      explicitRoleAllowed = error;
    }
    assert(!(explicitRoleAllowed instanceof Error));
    assertEquals((explicitRoleAllowed as { role: string }).role, "TOP");
  });
});
