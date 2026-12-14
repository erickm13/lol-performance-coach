import "./test_setup.ts";
import { assert, assertEquals } from "jsr:@std/assert@^1.0.0";
import { eq } from "npm:drizzle-orm@^0.36.0";
import { db } from "../src/db/client.ts";
import { riotAccounts, trainingEvaluations, users } from "../src/db/schema.ts";
import { signSessionToken } from "../src/auth/jwt.ts";
import { createTrainingEvaluation } from "../src/analysis/trainingEvaluation.ts";
import type { TrainingEvaluationDependencies } from "../src/analysis/trainingEvaluation.ts";
import type { RiotLeagueEntry, RiotMatch } from "../src/riot/client.ts";
import { app } from "../src/app.ts";

type TestAccount = { cookie: string; accountId: string; puuid: string };

async function createAccount(): Promise<TestAccount> {
  const [user] = await db.insert(users).values({
    email: `training-evaluation-${crypto.randomUUID()}@example.com`,
    passwordHash: "unused",
  }).returning();
  const puuid = `puuid-${crypto.randomUUID()}`;
  const [account] = await db.insert(riotAccounts).values({
    userId: user.id,
    puuid,
    summonerName: "Evaluation tester",
    tagLine: "0000",
    region: "LAN",
  }).returning();
  return {
    cookie: `session=${await signSessionToken(user.id)}`,
    accountId: account.id,
    puuid,
  };
}

function makeDetail(
  puuid: string,
  index: number,
  sameTimestamp = false,
): RiotMatch {
  const teammates = [
    { kills: 3, damage: 7_500 },
    { kills: 4, damage: 8_000 },
    { kills: 2, damage: 6_500 },
    { kills: 1, damage: 5_000 },
  ];
  const player = {
    participantId: 1,
    puuid,
    riotIdGameName: "Evaluation tester",
    profileIcon: 1,
    championName: "Ahri",
    teamPosition: "MIDDLE",
    teamId: 100,
    win: index % 2 === 0,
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
  const allied = teammates.map((teammate, teammateIndex) => ({
    ...player,
    participantId: teammateIndex + 2,
    puuid: `${puuid}-ally-${teammateIndex}`,
    teamPosition: ["TOP", "JUNGLE", "BOTTOM", "UTILITY"][teammateIndex],
    kills: teammate.kills,
    totalDamageDealtToChampions: teammate.damage,
  }));
  const enemy = Array.from({ length: 5 }, (_, enemyIndex) => ({
    ...player,
    participantId: enemyIndex + 6,
    puuid: `${puuid}-enemy-${enemyIndex}`,
    teamId: 200,
  }));
  return {
    info: {
      gameVersion: "16.1.1",
      queueId: 420,
      gameCreation: Date.UTC(2026, 0, 1) +
        (sameTimestamp ? 0 : index * 86_400_000),
      gameDuration: 1_800,
      participants: [player, ...allied, ...enemy],
    },
  };
}

function mockDependencies(
  puuid: string,
  chronologicalCount: number,
  sameTimestamp = false,
): TrainingEvaluationDependencies {
  const prefix = `NA1-${puuid.replaceAll("-", "")}`;
  const ids = Array.from(
    { length: chronologicalCount },
    (_, index) => `${prefix}-${String(index + 1).padStart(3, "0")}`,
  ).reverse();
  const details = new Map<string, RiotMatch>();
  ids.forEach((id, apiOrderIndex) => {
    const chronologicalIndex = chronologicalCount - apiOrderIndex - 1;
    details.set(id, makeDetail(puuid, chronologicalIndex, sameTimestamp));
  });
  const entries: RiotLeagueEntry[] = [{
    queueType: "RANKED_SOLO_5x5",
    tier: "BRONZE",
    rank: "II",
    leaguePoints: 40,
    wins: 30,
    losses: 24,
  }];
  return {
    getLeagueEntries: () => Promise.resolve(entries),
    getMatchIds: (_puuid, start, count, queueId) => {
      assertEquals(queueId, 420);
      return Promise.resolve(ids.slice(start, start + count));
    },
    getMatch: (id) => {
      const detail = details.get(id);
      if (!detail) {
        return Promise.reject(new Error(`Unexpected test match ${id}`));
      }
      return Promise.resolve(detail);
    },
    now: () => new Date("2026-12-13T12:00:00.000Z"),
  };
}

Deno.test("GET /riot/training-evaluation requires auth and returns an explicit unlinked state", async () => {
  const unauthenticated = await app.request(
    "/riot/training-evaluation?role=TOP",
  );
  assertEquals(unauthenticated.status, 401);

  const [user] = await db.insert(users).values({
    email: `unlinked-evaluation-${crypto.randomUUID()}@example.com`,
    passwordHash: "unused",
  }).returning();
  const token = await signSessionToken(user.id);
  const response = await app.request("/riot/training-evaluation?role=TOP", {
    headers: { Cookie: `session=${token}` },
  });
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.linked, false);
  assertEquals(body.eligibility.status, "unlinked");
  assertEquals(body.roles.map((role: { id: string }) => role.id), [
    "TOP",
    "JUNGLE",
    "MIDDLE",
    "BOTTOM",
    "UTILITY",
  ]);
});

Deno.test("training evaluation validates exact roles and keeps each user's history private", async () => {
  const owner = await createAccount();
  const other = await createAccount();
  const ownerDependencies = mockDependencies(owner.puuid, 10);
  const otherDependencies = mockDependencies(other.puuid, 10);
  const ownerCycle = await createTrainingEvaluation(
    owner.accountId,
    "MIDDLE",
    null,
    ownerDependencies,
  );
  const otherCycle = await createTrainingEvaluation(
    other.accountId,
    "MIDDLE",
    null,
    otherDependencies,
  );
  assertEquals(ownerCycle.outcome, "created");
  assertEquals(otherCycle.outcome, "created");
  assert(ownerCycle.current?.id !== otherCycle.current?.id);

  const invalid = await app.request("/riot/training-evaluation?role=mid", {
    headers: { Cookie: owner.cookie },
  });
  assertEquals(invalid.status, 400);
  const invalidPost = await app.request("/riot/training-evaluation", {
    method: "POST",
    headers: { Cookie: owner.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ role: "MID" }),
  });
  assertEquals(invalidPost.status, 400);

  const ownerResponse = await app.request(
    "/riot/training-evaluation?role=MIDDLE",
    { headers: { Cookie: owner.cookie } },
  );
  assertEquals(ownerResponse.status, 200);
  const ownerBody = await ownerResponse.json();
  assertEquals(ownerBody.current.id, ownerCycle.current?.id);
  assertEquals(ownerBody.history.map((item: { id: string }) => item.id), [
    ownerCycle.current?.id,
  ]);
  const serialized = JSON.stringify(ownerBody);
  assertEquals(serialized.includes(owner.puuid), false);
  assertEquals(serialized.includes("rawStats"), false);
  assertEquals(serialized.includes(otherCycle.current!.id), false);
});

Deno.test("baseline is idempotent, and re-evaluation consumes the oldest ten unused matches", async () => {
  const testAccount = await createAccount();
  const dependencies = mockDependencies(testAccount.puuid, 20);
  const baseline = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    dependencies,
  );
  assertEquals(baseline.outcome, "created");
  assertEquals(baseline.sample.count, 10);
  assertEquals(baseline.current?.matches.length, 10);
  assertEquals(baseline.current?.matches[0].riotMatchId.endsWith("011"), true);
  assertEquals(baseline.current?.matches[9].riotMatchId.endsWith("020"), true);
  assertEquals(baseline.eligibility.targetTier, "SILVER");
  assertEquals(baseline.current?.benchmarkVersion, "1.0.0");

  const unchanged = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    dependencies,
  );
  assertEquals(unchanged.outcome, "unchanged");
  assertEquals(unchanged.history.length, 1);
  assertEquals(unchanged.current?.id, baseline.current?.id);

  const reevalDependencies = mockDependencies(testAccount.puuid, 35);
  const reeval = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    reevalDependencies,
  );
  assertEquals(reeval.outcome, "reviewed");
  assertEquals(reeval.history.length, 2);
  assertEquals(reeval.current?.previousEvaluationId, baseline.current?.id);
  assertEquals(reeval.current?.matches[0].riotMatchId.endsWith("021"), true);
  assertEquals(reeval.current?.matches[9].riotMatchId.endsWith("030"), true);
  assertEquals(
    new Set([
      ...baseline.current!.matches.map((match) => match.riotMatchId),
      ...reeval.current!.matches.map((match) => match.riotMatchId),
    ]).size,
    20,
  );

  const partial = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    reevalDependencies,
  );
  assertEquals(partial.outcome, "unchanged");
  assertEquals(partial.sample.count, 5);
  assertEquals(partial.current?.id, reeval.current?.id);
  assertEquals(partial.history.length, 2);
});

Deno.test("equal-time windows use match IDs and the previous-evaluation chain", async () => {
  const testAccount = await createAccount();
  const baseline = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    mockDependencies(testAccount.puuid, 20, true),
  );
  assertEquals(baseline.outcome, "created");
  assertEquals(baseline.current?.matches[0].riotMatchId.endsWith("011"), true);
  assertEquals(baseline.current?.matches[9].riotMatchId.endsWith("020"), true);

  const reeval = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    mockDependencies(testAccount.puuid, 30, true),
  );
  assertEquals(reeval.outcome, "reviewed");
  assertEquals(reeval.current?.previousEvaluationId, baseline.current?.id);
  assertEquals(reeval.current?.matches[0].riotMatchId.endsWith("021"), true);
  assertEquals(reeval.current?.matches[9].riotMatchId.endsWith("030"), true);
});

Deno.test("nine new matches preserve the existing cycle without a partial evaluation", async () => {
  const testAccount = await createAccount();
  const baseline = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    mockDependencies(testAccount.puuid, 19),
  );
  assertEquals(baseline.outcome, "created");

  const partial = await createTrainingEvaluation(
    testAccount.accountId,
    "MIDDLE",
    null,
    mockDependencies(testAccount.puuid, 28),
  );
  assertEquals(partial.outcome, "unchanged");
  assertEquals(partial.sample.count, 9);
  assertEquals(partial.current?.id, baseline.current?.id);
  assertEquals(partial.history.length, 1);
});

Deno.test("concurrent duplicate baseline requests persist one window", async () => {
  const testAccount = await createAccount();
  const dependencies = mockDependencies(testAccount.puuid, 10);
  const outcomes = await Promise.all([
    createTrainingEvaluation(
      testAccount.accountId,
      "MIDDLE",
      null,
      dependencies,
    ),
    createTrainingEvaluation(
      testAccount.accountId,
      "MIDDLE",
      null,
      dependencies,
    ),
  ]);
  assertEquals(
    outcomes.map((result) => result.outcome).sort(),
    ["created", "unchanged"],
  );
  const rows = await db.select().from(trainingEvaluations).where(
    eq(trainingEvaluations.riotAccountId, testAccount.accountId),
  );
  assertEquals(rows.length, 1);
});
