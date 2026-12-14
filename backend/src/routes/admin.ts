import { Hono } from "jsr:@hono/hono@^4.6.0";
import { getCookie } from "jsr:@hono/hono@^4.6.0/cookie";
import { eq, sql } from "npm:drizzle-orm@^0.36.0";
import { verifySessionToken } from "../auth/jwt.ts";
import { normalizeEmail } from "../auth/email.ts";
import { db } from "../db/client.ts";
import { users } from "../db/schema.ts";

/** Admins are listed by email in ADMIN_EMAILS (comma separated). */
export function adminEmails(): Set<string> {
  return new Set(
    (Deno.env.get("ADMIN_EMAILS") ?? "").split(",").map(normalizeEmail)
      .filter(Boolean),
  );
}

export function isAdminEmail(email: string): boolean {
  return adminEmails().has(normalizeEmail(email));
}

/** Shows enough of an address to recognise it without exposing it whole. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  return `${local.slice(0, 2)}***@${domain}`;
}

type Row = Record<string, unknown>;
const rows = async (query: ReturnType<typeof sql>) =>
  (await db.execute(query)) as unknown as Row[];
const num = (value: unknown) => Number(value ?? 0);

export const adminRoutes = new Hono();

adminRoutes.use("*", async (c, next) => {
  const token = getCookie(c, "session");
  const userId = token ? await verifySessionToken(token) : null;
  if (!userId) return c.json({ error: "No autenticado" }, 401);
  const [user] = await db.select({ email: users.email }).from(users).where(
    eq(users.id, userId),
  ).limit(1);
  if (!user || !isAdminEmail(user.email)) {
    return c.json({ error: "No tienes acceso al panel de administración" }, 403);
  }
  await next();
});

adminRoutes.get("/metrics", async (c) => {
  const [totals] = await rows(sql`
    select
      (select count(*) from users) as users,
      (select count(*) from users where email_verified) as verified,
      (select count(*) from riot_accounts) as linked,
      (select count(*) from player_profiles where onboarding_completed) as onboarded,
      (select count(*) from player_profiles where ranking_visible) as ranking_visible,
      (select count(*) from users where created_at > now() - interval '7 days') as new_7d,
      (select count(distinct riot_account_id) from ingestion_jobs
        where started_at > now() - interval '7 days') as active_7d,
      (select count(*) from matches) as matches,
      (select count(*) from match_participants where riot_account_id is not null) as analysed
  `);

  const signups = await rows(sql`
    select to_char(d, 'YYYY-MM-DD') as day, count(u.id) as users
    from generate_series(current_date - 29, current_date, interval '1 day') d
    left join users u on u.created_at::date = d::date
    group by d order by d
  `);

  const [training] = await rows(sql`
    select
      (select count(*) from training_plans) as plans,
      (select count(*) from training_plans
        where status = 'active' and week_end >= current_date) as active_plans,
      (select count(*) from training_plans where generated_by = 'llm') as llm_plans,
      (select count(*) from training_plan_items) as items,
      (select count(distinct training_plan_item_id) from plan_progress) as completed_items,
      (select avg(self_rating) from plan_progress where self_rating is not null) as avg_rating,
      (select count(*) from plan_progress where completed_at > now() - interval '7 days') as completed_7d
  `);

  const itemTypes = await rows(sql`
    select i.type, count(*) as items, count(distinct p.training_plan_item_id) as completed
    from training_plan_items i
    left join plan_progress p on p.training_plan_item_id = i.id
    group by i.type order by items desc
  `);

  const weaknessCategories = await rows(sql`
    select category,
      count(*) as total,
      count(*) filter (where severity = 'high') as high,
      count(*) filter (where severity = 'medium') as medium,
      count(*) filter (where severity = 'low') as low
    from weaknesses group by category order by total desc
  `);

  const roles = await rows(sql`
    select coalesce(primary_role, 'Sin definir') as role, count(*) as players
    from player_profiles group by 1 order by players desc
  `);

  const tiers = await rows(sql`
    select coalesce(solo_tier, 'UNRANKED') as tier, count(*) as players
    from riot_accounts group by 1 order by players desc
  `);

  const [averages] = await rows(sql`
    select avg(m.cs_per_min) as cs_per_min, avg(m.vision_score_per_min) as vision_per_min,
      avg(m.kda) as kda, avg(m.kill_participation) as kill_participation,
      avg(case when p.win then 1 else 0 end) as win_rate
    from match_metrics m join match_participants p on p.id = m.match_participant_id
    where p.riot_account_id is not null
  `);

  const ingestion = await rows(sql`
    select status, count(*) as jobs from ingestion_jobs group by status order by jobs desc
  `);

  const players = await rows(sql`
    select u.email, u.email_verified, u.created_at,
      r.summoner_name, r.tag_line, r.solo_tier, r.solo_rank,
      (select count(*) from match_participants mp where mp.riot_account_id = r.id) as matches,
      (select count(*) from training_plan_items i join training_plans t on t.id = i.training_plan_id
        where t.riot_account_id = r.id) as items,
      (select count(distinct pp.training_plan_item_id) from plan_progress pp
        join training_plan_items i on i.id = pp.training_plan_item_id
        join training_plans t on t.id = i.training_plan_id
        where t.riot_account_id = r.id) as completed
    from users u left join riot_accounts r on r.user_id = u.id
    order by u.created_at desc limit 50
  `);

  return c.json({
    generatedAt: new Date().toISOString(),
    totals: Object.fromEntries(
      Object.entries(totals ?? {}).map(([key, value]) => [key, num(value)]),
    ),
    signups: signups.map((r) => ({ day: r.day, users: num(r.users) })),
    training: {
      plans: num(training?.plans),
      activePlans: num(training?.active_plans),
      llmPlans: num(training?.llm_plans),
      items: num(training?.items),
      completedItems: num(training?.completed_items),
      completed7d: num(training?.completed_7d),
      avgRating: training?.avg_rating == null ? null : num(training.avg_rating),
      byType: itemTypes.map((r) => ({
        type: r.type,
        items: num(r.items),
        completed: num(r.completed),
      })),
    },
    weaknesses: weaknessCategories.map((r) => ({
      category: r.category,
      total: num(r.total),
      high: num(r.high),
      medium: num(r.medium),
      low: num(r.low),
    })),
    roles: roles.map((r) => ({ role: r.role, players: num(r.players) })),
    tiers: tiers.map((r) => ({ tier: r.tier, players: num(r.players) })),
    averages: averages?.cs_per_min == null ? null : {
      csPerMin: num(averages.cs_per_min),
      visionPerMin: num(averages.vision_per_min),
      kda: num(averages.kda),
      killParticipation: num(averages.kill_participation),
      winRate: num(averages.win_rate),
    },
    ingestion: ingestion.map((r) => ({ status: r.status, jobs: num(r.jobs) })),
    players: players.map((r) => ({
      email: maskEmail(String(r.email)),
      emailVerified: Boolean(r.email_verified),
      createdAt: r.created_at,
      riotId: r.summoner_name ? `${r.summoner_name}#${r.tag_line}` : null,
      tier: r.solo_tier ? `${r.solo_tier} ${r.solo_rank ?? ""}`.trim() : null,
      matches: num(r.matches),
      items: num(r.items),
      completed: num(r.completed),
    })),
  });
});
