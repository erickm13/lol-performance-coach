// Riot mocks keep the async signature of the real dependencies.
// deno-lint-ignore-file require-await
import "./test_setup.ts";
import { assert, assertEquals, assertExists } from "jsr:@std/assert@^1.0.0";
import { and, eq } from "npm:drizzle-orm@^0.36.0";
import { app } from "../src/app.ts";
import { signSessionToken } from "../src/auth/jwt.ts";
import { createTrainingEvaluation, loadTrainingEvaluation } from "../src/analysis/trainingEvaluation.ts";
import type { TrainingEvaluationDependencies } from "../src/analysis/trainingEvaluation.ts";
import { db } from "../src/db/client.ts";
import { riotAccounts, trainingEvaluations, users } from "../src/db/schema.ts";
import type { RiotLeagueEntry, RiotMatch } from "../src/riot/client.ts";

type Account = { cookie: string; id: string; puuid: string };
type MatchOptions = {
  queueId?: number;
  durationSeconds?: number;
  role?: string;
  omitParticipant?: boolean;
  omitVision?: boolean;
};

const DAY = 86_400_000;
const BASE_DATE = Date.UTC(2026, 0, 1);
let fetchMockTail = Promise.resolve();

async function createAccount(): Promise<Account> {
  const [user] = await db.insert(users).values({
    email: `training-acceptance-${crypto.randomUUID()}@example.com`,
    passwordHash: "unused-for-acceptance-test",
  }).returning();
  const puuid = `acceptance-${crypto.randomUUID()}`;
  const [account] = await db.insert(riotAccounts).values({
    userId: user.id,
    puuid,
    summonerName: "Acceptance tester",
    tagLine: "0000",
    region: "LAN",
  }).returning();
  return {
    cookie: `session=${await signSessionToken(user.id)}`,
    id: account.id,
    puuid,
  };
}

function leagueEntry(tier: string): RiotLeagueEntry {
  return {
    queueType: "RANKED_SOLO_5x5",
    tier,
    rank: "II",
    leaguePoints: 40,
    wins: 30,
    losses: 24,
  };
}

function makeMatch(puuid: string, index: number, options: MatchOptions = {}): RiotMatch {
  const player: Record<string, unknown> = {
    participantId: 1,
    puuid,
    riotIdGameName: "Acceptance tester",
    championName: "Ahri",
    teamPosition: options.role ?? "MIDDLE",
    teamId: 100,
    win: index % 2 === 0,
    kills: 1,
    deaths: 4,
    assists: 2,
    totalMinionsKilled: 190,
    neutralMinionsKilled: 12,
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
  if (options.omitVision) delete player.visionScore;
  else player.visionScore = 42;

  const teammates = [3, 4, 2, 1].map((kills, teammateIndex) => ({
    ...player,
    participantId: teammateIndex + 2,
    puuid: `${puuid}-ally-${index}-${teammateIndex}`,
    teamPosition: ["TOP", "JUNGLE", "BOTTOM", "UTILITY"][teammateIndex],
    kills,
  }));
  const enemies = Array.from({ length: 5 }, (_, enemyIndex) => ({
    ...player,
    participantId: enemyIndex + 6,
    puuid: `${puuid}-enemy-${index}-${enemyIndex}`,
    teamId: 200,
  }));
  const participants = options.omitParticipant
    ? [...teammates, ...enemies]
    : [player, ...teammates, ...enemies];

  return {
    info: {
      gameVersion: "16.1.1",
      queueId: options.queueId ?? 420,
      gameCreation: BASE_DATE + index * DAY,
      gameDuration: options.durationSeconds ?? 1_800,
      participants,
    },
  } as RiotMatch;
}

function mockDependencies(input: {
  puuid: string;
  matches: Array<{ id: string; detail: RiotMatch }>;
  tier?: string;
}): TrainingEvaluationDependencies {
  const byId = new Map(input.matches.map((item) => [item.id, item.detail]));
  const ids = input.matches.toSorted((left, right) =>
    right.detail.info.gameCreation - left.detail.info.gameCreation ||
    right.id.localeCompare(left.id)
  ).map((item) => item.id);
  return {
    getLeagueEntries: async () => [leagueEntry(input.tier ?? "BRONZE")],
    getMatchIds: async (puuid, start, count, queueId) => {
      assertEquals(puuid, input.puuid);
      assertEquals(queueId, 420);
      return ids.slice(start, start + count);
    },
    getMatch: async (id) => {
      const detail = byId.get(id);
      assertExists(detail, `unexpected mock match ${id}`);
      return detail;
    },
    now: () => new Date("2026-12-13T12:00:00.000Z"),
  };
}

function validMatches(puuid: string, count: number, startAt = 1) {
  const prefix = puuid.slice(-8);
  return Array.from({ length: count }, (_, offset) => {
    const index = startAt + offset;
    const id = `LA1_ACCEPTANCE_${prefix}_${String(index).padStart(3, "0")}`;
    return { id, detail: makeMatch(puuid, index) };
  });
}

async function withMockedFetch<T>(
  responseFactory: (request: RequestInfo | URL) => Response,
  run: () => Promise<T>,
): Promise<T> {
  const previousMock = fetchMockTail;
  let releaseMock!: () => void;
  fetchMockTail = new Promise((resolve) => releaseMock = resolve);
  await previousMock;
  const previousFetch = globalThis.fetch;
  const previousKey = Deno.env.get("RIOT_API_KEY");
  globalThis.fetch = ((input: RequestInfo | URL) =>
    Promise.resolve(responseFactory(input))) as typeof fetch;
  Deno.env.set("RIOT_API_KEY", "test-only-riot-key");
  try {
    return await run();
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) Deno.env.delete("RIOT_API_KEY");
    else Deno.env.set("RIOT_API_KEY", previousKey);
    releaseMock();
  }
}

Deno.test("baseline scans past ten unfiltered candidates and stores only ten valid ranked matches", async () => {
  const account = await createAccount();
  const invalid = Array.from({ length: 10 }, (_, offset) => {
    const index = 40 - offset;
    const prefix = account.puuid.slice(-8);
    const selector = offset % 4;
    const options: MatchOptions = selector === 0
      ? { queueId: 450 }
      : selector === 1
      ? { durationSeconds: 899 }
      : selector === 2
      ? { role: "TOP" }
      : { omitParticipant: true };
    return {
      id: `LA1_INVALID_${prefix}_${String(index).padStart(3, "0")}`,
      detail: makeMatch(account.puuid, index, options),
    };
  });
  const valid = validMatches(account.puuid, 12, 1);
  const dependencies = mockDependencies({
    puuid: account.puuid,
    matches: [...valid, ...invalid],
  });

  const result = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    dependencies,
  );

  assertEquals(result.outcome, "created");
  assertEquals(result.sample.count, 10);
  assert(result.sample.scanned > 10);
  assertEquals(result.current?.matches.length, 10);
  assertEquals(
    result.current?.matches.map((match) => match.riotMatchId),
    valid.slice(2).map((match) => match.id),
  );
  assertEquals(result.current?.matches.every((match) => match.role === "MIDDLE"), true);
  assertEquals(result.current?.matches.every((match) => match.durationSeconds >= 900), true);
});

Deno.test("nine new eligible matches leave the frozen evaluation and its targets unchanged", async () => {
  const account = await createAccount();
  const firstTwenty = validMatches(account.puuid, 20);
  const baseline = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({ puuid: account.puuid, matches: firstTwenty }),
  );
  assertEquals(baseline.outcome, "created");
  assertExists(baseline.current);
  const savedGoals = structuredClone(baseline.current.goals);
  const savedId = baseline.current.id;

  const twentyNine = validMatches(account.puuid, 29);
  const partial = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({ puuid: account.puuid, matches: twentyNine }),
  );

  assertEquals(partial.outcome, "unchanged");
  assertEquals(partial.sample.count, 9);
  assertEquals(partial.sample.kind, "reevaluation");
  assertEquals(partial.current?.id, savedId);
  assertEquals(partial.current?.goals, savedGoals);
  assertEquals(partial.history.length, 1);
  const rows = await db.select().from(trainingEvaluations).where(
    and(
      eq(trainingEvaluations.riotAccountId, account.id),
      eq(trainingEvaluations.role, "MIDDLE"),
    ),
  );
  assertEquals(rows.length, 1);
});

Deno.test("rank changes affect the new cycle while previous unmet targets keep their frozen reference", async () => {
  const account = await createAccount();
  const baseline = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({ puuid: account.puuid, matches: validMatches(account.puuid, 20) }),
  );
  assertEquals(baseline.outcome, "created");
  assertExists(baseline.current);
  assert(baseline.current.goals.length > 0, "fixture should produce at least one coaching goal");
  const sourceGoals = structuredClone(baseline.current.goals);
  const nextCycle = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({
      puuid: account.puuid,
      matches: validMatches(account.puuid, 35),
      tier: "GOLD",
    }),
  );

  assertEquals(nextCycle.outcome, "reviewed");
  assertExists(nextCycle.current);
  assertEquals(nextCycle.current.previousEvaluationId, baseline.current.id);
  assertEquals(nextCycle.current.tier, "GOLD");
  assertEquals(nextCycle.current.targetTier, "PLATINUM");
  assertEquals(nextCycle.current.benchmarkVersion, baseline.current.benchmarkVersion);
  assertEquals(nextCycle.history.length, 2);
  const carried = nextCycle.current.goals.filter((goal) => goal.carriedOver);
  assert(carried.length > 0, "unmet goals should be carried into the next cycle");
  for (const goal of carried) {
    const source = sourceGoals.find((item) => item.id === goal.id);
    assertExists(source);
    assertEquals(goal.baselineValue, source.baselineValue);
    assertEquals(goal.targetValue, source.targetValue);
    assertEquals(goal.referenceValue, source.referenceValue);
    assertEquals(goal.referenceTier, source.referenceTier);
  }
});

Deno.test("fewer than eight observations leave a metric unavailable instead of inventing zero", async () => {
  const account = await createAccount();
  const matches = validMatches(account.puuid, 10).map((item, index) => ({
    ...item,
    detail: makeMatch(account.puuid, index + 1, { omitVision: index >= 7 }),
  }));
  const result = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({ puuid: account.puuid, matches }),
  );

  assertEquals(result.outcome, "created");
  assertExists(result.current);
  assertEquals(result.current.metrics.visionPerMinute.count, 7);
  assertEquals(result.current.metrics.visionPerMinute.value, null);
  assertEquals(result.current.metrics.visionPerMinute.goalEligible, false);
});

Deno.test("same-timestamp windows use match-ID ordering and retain the previous-evaluation chain", async () => {
  const account = await createAccount();
  const tiedMatches = (count: number) => validMatches(account.puuid, count).map((item) => ({
    ...item,
    detail: {
      ...item.detail,
      info: { ...item.detail.info, gameCreation: BASE_DATE },
    } as RiotMatch,
  }));
  const baseline = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({ puuid: account.puuid, matches: tiedMatches(20) }),
  );
  assertEquals(baseline.outcome, "created");
  assertExists(baseline.current);
  assertEquals(baseline.current.matches.map((match) => match.riotMatchId),
    tiedMatches(20).slice(10).map((match) => match.id));

  const reevaluation = await createTrainingEvaluation(
    account.id,
    "MIDDLE",
    null,
    mockDependencies({ puuid: account.puuid, matches: tiedMatches(30) }),
  );

  assertEquals(reevaluation.outcome, "reviewed");
  assertExists(reevaluation.current);
  assertEquals(reevaluation.current.previousEvaluationId, baseline.current.id);
  assertEquals(reevaluation.current.matches.map((match) => match.riotMatchId),
    tiedMatches(30).slice(20).map((match) => match.id));
  assertEquals(new Set([
    ...baseline.current.matches.map((match) => match.riotMatchId),
    ...reevaluation.current.matches.map((match) => match.riotMatchId),
  ]).size, 20);

  const loaded = await loadTrainingEvaluation(account.id, "MIDDLE");
  assertEquals(loaded.current?.id, reevaluation.current.id);
  assertEquals(loaded.history.map((item) => item.id), [
    reevaluation.current.id,
    baseline.current.id,
  ]);
});

Deno.test("HTTP POST blocks Diamond from Riot even when the request claims a lower tier", async () => {
  const account = await createAccount();
  const requestedUrls: string[] = [];
  const response = await withMockedFetch((input) => {
    const url = String(input);
    requestedUrls.push(url);
    assert(url.includes("/league/v4/entries/by-puuid/"));
    return Response.json([leagueEntry("DIAMOND")]);
  }, async () => await app.request("/riot/training-evaluation", {
    method: "POST",
    headers: { Cookie: account.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ role: "MIDDLE", tier: "IRON", targetTier: "BRONZE" }),
  }));

  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.eligibility.status, "coaching");
  assertEquals(body.eligibility.tier, "DIAMOND");
  assertEquals(body.current, null);
  assertEquals(body.outcome, "loaded");
  assertEquals(requestedUrls.length, 1);
  const rows = await db.select().from(trainingEvaluations).where(
    eq(trainingEvaluations.riotAccountId, account.id),
  );
  assertEquals(rows, []);
});

Deno.test("HTTP POST reports Riot lookup failure as 503 rather than insufficient matches", async () => {
  const account = await createAccount();
  const response = await withMockedFetch(() =>
    new Response("upstream failed", { status: 500 }), async () =>
    await app.request("/riot/training-evaluation", {
      method: "POST",
      headers: { Cookie: account.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "MIDDLE" }),
    })
  );

  assertEquals(response.status, 503);
  const body = await response.json();
  assertEquals(typeof body.error, "string");
  assertEquals(JSON.stringify(body).includes("insufficient_matches"), false);
  assertEquals(JSON.stringify(body).includes("insufficient"), false);
  const rows = await db.select().from(trainingEvaluations).where(
    eq(trainingEvaluations.riotAccountId, account.id),
  );
  assertEquals(rows, []);
});
