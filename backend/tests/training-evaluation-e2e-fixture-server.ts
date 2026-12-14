/** Test-only local backend that seeds a real session and stubs every Riot request. */
import { Hono } from "jsr:@hono/hono@^4.6.0";
import { app } from "../src/app.ts";
import { signSessionToken } from "../src/auth/jwt.ts";
import { db } from "../src/db/client.ts";
import { matches, playerProfiles, riotAccounts, users } from "../src/db/schema.ts";
import type { RiotLeagueEntry } from "../src/riot/client.ts";

const HOST = "127.0.0.1";
const PORT = 65443;
const BASE_DATE = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
let leagueLookups = 0;
let matchListLookups = 0;
let fixturePuuid: string | null = null;
let firstWindowIds: string[] = [];
let secondWindowIds: string[] = [];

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

function rawMatch(puuid: string, id: string, index: number) {
  const player = {
    participantId: 1,
    puuid,
    riotIdGameName: "Acceptance player",
    championName: "Ahri",
    teamPosition: "MIDDLE",
    teamId: 100,
    win: index % 2 === 0,
    kills: 1,
    deaths: 4,
    assists: 2,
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
  const allies = [3, 4, 2, 1].map((kills, offset) => ({
    ...player,
    participantId: offset + 2,
    puuid: `${puuid}-ally-${index}-${offset}`,
    teamPosition: ["TOP", "JUNGLE", "BOTTOM", "UTILITY"][offset],
    kills,
  }));
  const enemies = Array.from({ length: 5 }, (_, offset) => ({
    ...player,
    participantId: offset + 6,
    puuid: `${puuid}-enemy-${index}-${offset}`,
    teamId: 200,
  }));
  const gameCreation = BASE_DATE + index * DAY;
  return {
    riotMatchId: id,
    gameCreation: new Date(gameCreation),
    gameDurationSeconds: 1_800,
    queueId: 420,
    patchVersion: "16.1.1",
    rawDetail: {
      metadata: { matchId: id },
      info: {
        queueId: 420,
        gameCreation,
        gameDuration: 1_800,
        gameVersion: "16.1.1",
        participants: [player, ...allies, ...enemies],
      },
    },
  };
}

function blockUnexpectedOutbound(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname.includes("/league/v4/entries/by-puuid/")) {
    leagueLookups++;
    const tier = leagueLookups === 1 ? "BRONZE" : "GOLD";
    return Promise.resolve(Response.json([leagueEntry(tier)]));
  }
  if (url.pathname.includes("/matches/by-puuid/") && url.pathname.endsWith("/ids")) {
    matchListLookups++;
    const ids = matchListLookups === 1 ? firstWindowIds : secondWindowIds;
    const start = Number(url.searchParams.get("start") ?? 0);
    const count = Number(url.searchParams.get("count") ?? ids.length);
    return Promise.resolve(Response.json(ids.slice(start, start + count)));
  }
  throw new Error(`Blocked unexpected outbound request in test fixture: ${url.href}`);
}

globalThis.fetch = blockUnexpectedOutbound as typeof fetch;

const fixtureApp = new Hono();
fixtureApp.get("/__test/session", async (c) => {
  leagueLookups = 0;
  matchListLookups = 0;
  const suffix = crypto.randomUUID();
  const [user] = await db.insert(users).values({
    email: `training-browser-${suffix}@example.test`,
    passwordHash: "unused-test-fixture-password-hash",
    emailVerified: true,
    legalNoticeAcceptedAt: new Date(),
  }).returning();
  fixturePuuid = `training-browser-${suffix}`;
  const [account] = await db.insert(riotAccounts).values({
    userId: user.id,
    puuid: fixturePuuid,
    summonerName: "Acceptance player",
    tagLine: "0000",
    region: "LAN",
    primaryRole: "MIDDLE",
    soloTier: "BRONZE",
    soloRank: "II",
    soloLp: 40,
    soloWins: 30,
    soloLosses: 24,
    rankUpdatedAt: new Date(),
  }).returning();
  await db.insert(playerProfiles).values({
    userId: user.id,
    primaryRole: "MIDDLE",
    onboardingCompleted: true,
  });

  const seeded = Array.from({ length: 30 }, (_, offset) => {
    const index = offset + 1;
    const id = `LA1_TRAINING_BROWSER_${suffix.slice(-8)}_${String(index).padStart(3, "0")}`;
    return rawMatch(fixturePuuid!, id, index);
  });
  firstWindowIds = seeded.slice(0, 20).map((match) => match.riotMatchId).reverse();
  secondWindowIds = seeded.map((match) => match.riotMatchId).reverse();
  await db.insert(matches).values(seeded);

  return c.json({
    sessionToken: await signSessionToken(user.id),
    riotAccountId: account.id,
    puuid: fixturePuuid,
  });
});
fixtureApp.route("/", app);

console.log(`Training evaluation test fixture listening on http://${HOST}:${PORT}`);
Deno.serve({ hostname: HOST, port: PORT }, fixtureApp.fetch);
