const ACCOUNT_REGION = "americas";
const PLATFORM = "la1";

export class RiotNotFoundError extends Error {}
export class RiotAuthError extends Error {}
export class RiotRateLimitError extends Error {
  retryAfterSeconds: number | null;

  constructor(message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
export class RiotApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function getApiKey(): string {
  const key = Deno.env.get("RIOT_API_KEY");
  if (!key) {
    throw new Error("La variable de entorno RIOT_API_KEY es requerida");
  }
  return key;
}

type RiotFetchOptions = { bulk?: boolean };
type RiotRateWindow = { limit: number; seconds: number; resetAt: number };

const RIOT_BULK_SPACING_MS = 1_250;
let nextBulkRequestAt = 0;
let retryAfterUntil = 0;
const rateWindows = new Map<string, RiotRateWindow[]>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, (date - now) / 1000) : null;
}

function parseRatePairs(value: string | null): Array<[number, number]> {
  if (!value) return [];
  return value.split(",").flatMap((part) => {
    const [limitRaw, secondsRaw] = part.trim().split(":");
    const limit = Number(limitRaw);
    const seconds = Number(secondsRaw);
    return Number.isFinite(limit) && limit > 0 && Number.isFinite(seconds) &&
        seconds > 0
      ? [[limit, seconds] as [number, number]]
      : [];
  });
}

function riotMethodKey(url: string): string {
  return new URL(url).pathname
    .replace(/\/by-puuid\/[^/]+/, "/by-puuid/{puuid}")
    .replace(/\/matches\/[^/]+(?=\/timeline|$)/, "/matches/{matchId}");
}

function recordRateWindows(response: Response, url: string): void {
  const now = Date.now();
  const buckets = [
    {
      key: "app",
      limits: response.headers.get("X-App-Rate-Limit"),
      counts: response.headers.get("X-App-Rate-Limit-Count"),
    },
    {
      key: `method:${riotMethodKey(url)}`,
      limits: response.headers.get("X-Method-Rate-Limit"),
      counts: response.headers.get("X-Method-Rate-Limit-Count"),
    },
  ];
  for (const bucket of buckets) {
    const limits = parseRatePairs(bucket.limits);
    const counts = parseRatePairs(bucket.counts);
    if (limits.length === 0) continue;
    rateWindows.set(bucket.key, limits.map(([limit, seconds], index) => {
      const count = counts[index]?.[0] ?? 0;
      return {
        limit,
        seconds,
        resetAt: count >= limit ? now + seconds * 1_000 : now,
      };
    }));
  }
}

async function waitForRateSlot(url: string, bulk: boolean): Promise<void> {
  const methodKey = `method:${riotMethodKey(url)}`;
  while (true) {
    const now = Date.now();
    const activeWindows = [
      ...(rateWindows.get("app") ?? []),
      ...(rateWindows.get(methodKey) ?? []),
    ].filter((window) => window.resetAt > now);
    const blockedUntil = Math.max(
      retryAfterUntil,
      ...activeWindows.map((window) => window.resetAt),
      bulk ? nextBulkRequestAt : 0,
    );
    const waitMs = blockedUntil - now;
    if (waitMs <= 0) {
      if (bulk) nextBulkRequestAt = now + RIOT_BULK_SPACING_MS;
      return;
    }
    await delay(waitMs);
  }
}

async function riotFetch(
  url: string,
  fetchFn: typeof fetch,
  options: RiotFetchOptions = {},
): Promise<Response> {
  await waitForRateSlot(url, options.bulk === true);
  const res = await fetchFn(url, {
    headers: { "X-Riot-Token": getApiKey() },
  });

  recordRateWindows(res, url);

  if (res.status === 404) {
    throw new RiotNotFoundError("No encontrado en Riot");
  }
  if (res.status === 403) {
    throw new RiotAuthError("Clave de API de Riot inválida o vencida");
  }
  if (res.status === 429) {
    const retryAfterSeconds = parseRetryAfter(res.headers.get("Retry-After"));
    if (retryAfterSeconds !== null) {
      retryAfterUntil = Math.max(
        retryAfterUntil,
        Date.now() + retryAfterSeconds * 1_000,
      );
    }
    throw new RiotRateLimitError(
      "Rate limit de Riot alcanzado",
      retryAfterSeconds,
    );
  }
  if (!res.ok) {
    throw new RiotApiError(res.status, `Riot respondió ${res.status}`);
  }

  return res;
}

export type RiotAccount = { puuid: string; gameName: string; tagLine: string };

export async function getAccountByRiotId(
  gameName: string,
  tagLine: string,
  fetchFn: typeof fetch = fetch,
  options: RiotFetchOptions = {},
): Promise<RiotAccount> {
  const url =
    `https://${ACCOUNT_REGION}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${
      encodeURIComponent(gameName)
    }/${encodeURIComponent(tagLine)}`;
  const res = await riotFetch(url, fetchFn, options);
  return await res.json();
}

export type RiotSummoner = {
  puuid: string;
  profileIconId: number;
  summonerLevel: number;
};

export async function getSummonerByPuuid(
  puuid: string,
  fetchFn: typeof fetch = fetch,
): Promise<RiotSummoner> {
  const url =
    `https://${PLATFORM}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`;
  const res = await riotFetch(url, fetchFn);
  return await res.json();
}

export async function getMatchIdsByPuuid(
  puuid: string,
  count: number,
  fetchFn: typeof fetch = fetch,
  options: { start?: number; queueId?: number; bulk?: boolean } = {},
): Promise<string[]> {
  const params = new URLSearchParams({
    start: String(options.start ?? 0),
    count: String(count),
  });
  if (options.queueId !== undefined) params.set("queue", String(options.queueId));
  const url =
    `https://${ACCOUNT_REGION}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?${params}`;
  const res = await riotFetch(url, fetchFn, { bulk: options.bulk });
  return await res.json();
}

export type RiotLeagueEntry = {
  queueType: string;
  tier: string;
  rank: string;
  leaguePoints: number;
  wins: number;
  losses: number;
};

export async function getLeagueEntriesByPuuid(
  puuid: string,
  fetchFn: typeof fetch = fetch,
  options: RiotFetchOptions = {},
): Promise<RiotLeagueEntry[]> {
  const url =
    `https://${PLATFORM}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`;
  const res = await riotFetch(url, fetchFn, options);
  return await res.json();
}

export type RiotMatchParticipant = {
  participantId: number;
  puuid: string;
  riotIdGameName: string;
  profileIcon: number;
  riotIdTagline?: string;
  summoner1Id?: number;
  summoner2Id?: number;
  item0?: number;
  item1?: number;
  item2?: number;
  item3?: number;
  item4?: number;
  item5?: number;
  item6?: number;
  championName: string;
  teamPosition: string;
  teamId: number;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  totalMinionsKilled: number;
  neutralMinionsKilled: number;
  visionScore: number;
  goldEarned: number;
  totalDamageDealtToChampions: number;
  damageDealtToTurrets?: number;
  wardsKilled?: number;
  wardsPlaced?: number;
  visionWardsBoughtInGame?: number;
  totalDamageTaken?: number;
  totalHeal?: number;
  totalHealsOnTeammates?: number;
  totalDamageShieldedOnTeammates?: number;
  timeCCingOthers?: number;
  dragonKills?: number;
  baronKills?: number;
  turretKills?: number;
  inhibitorKills?: number;
};

export type RiotMatch = {
  metadata?: { matchId?: string };
  info: {
    mapId?: number;
    gameVersion: string;
    queueId: number;
    gameCreation: number;
    gameDuration: number;
    participants: RiotMatchParticipant[];
  };
};

export async function getMatchById(
  matchId: string,
  fetchFn: typeof fetch = fetch,
  options: RiotFetchOptions = {},
): Promise<RiotMatch> {
  const url =
    `https://${ACCOUNT_REGION}.api.riotgames.com/lol/match/v5/matches/${matchId}`;
  const res = await riotFetch(url, fetchFn, options);
  return await res.json();
}

export type RiotTimelineEvent = {
  type: string;
  timestamp: number;
  levelUpType?: string;
  skillSlot?: number;
  creatorId?: number;
  participantId?: number;
  killerTeamId?: number;
  teamId?: number;
  itemId?: number;
  beforeId?: number;
  afterId?: number;
  wardType?: string;
  monsterType?: string;
  monsterSubType?: string;
  buildingType?: string;
  towerType?: string;
  victimId?: number;
  killerId?: number;
  assistingParticipantIds?: number[];
  position?: { x: number; y: number };
};

export type RiotParticipantFrame = {
  participantId: number;
  position?: { x: number; y: number };
  level?: number;
  totalGold?: number;
  currentGold?: number;
  minionsKilled?: number;
  jungleMinionsKilled?: number;
  championStats?: { health?: number; healthMax?: number };
};

export type RiotTimelineFrame = {
  timestamp?: number;
  participantFrames?: Record<string, RiotParticipantFrame>;
  events: RiotTimelineEvent[];
};

export type RiotMatchTimeline = {
  info: {
    frames: RiotTimelineFrame[];
  };
};

export async function getMatchTimeline(
  matchId: string,
  fetchFn: typeof fetch = fetch,
): Promise<RiotMatchTimeline> {
  const url =
    `https://${ACCOUNT_REGION}.api.riotgames.com/lol/match/v5/matches/${matchId}/timeline`;
  const res = await riotFetch(url, fetchFn);
  return await res.json();
}

export function countDeathsBefore10(
  timeline: RiotMatchTimeline,
  participantId: number,
): number {
  let count = 0;
  for (const frame of timeline.info.frames) {
    for (const event of frame.events) {
      if (
        event.type === "CHAMPION_KILL" &&
        event.victimId === participantId &&
        event.timestamp < 600_000
      ) {
        count++;
      }
    }
  }
  return count;
}
