"use client";
import { useResource } from "../lib/useResource";
import { CATEGORIES } from "../lib/training";
import { ScreenState } from "./ScreenState";

type Metrics = {
  generatedAt: string;
  totals: Record<
    | "users"
    | "verified"
    | "linked"
    | "onboarded"
    | "ranking_visible"
    | "new_7d"
    | "active_7d"
    | "matches"
    | "analysed",
    number
  >;
  signups: { day: string; users: number }[];
  training: {
    plans: number;
    activePlans: number;
    llmPlans: number;
    items: number;
    completedItems: number;
    completed7d: number;
    avgRating: number | null;
    byType: { type: string; items: number; completed: number }[];
  };
  weaknesses: {
    category: string;
    total: number;
    high: number;
    medium: number;
    low: number;
  }[];
  roles: { role: string; players: number }[];
  tiers: { tier: string; players: number }[];
  averages: {
    csPerMin: number;
    visionPerMin: number;
    kda: number;
    killParticipation: number;
    winRate: number;
  } | null;
  ingestion: { status: string; jobs: number }[];
  players: {
    email: string;
    emailVerified: boolean;
    createdAt: string;
    riotId: string | null;
    tier: string | null;
    matches: number;
    items: number;
    completed: number;
  }[];
};

const ITEM_TYPES: Record<string, string> = {
  focus_area: "Áreas de enfoque",
  drill: "Ejercicios",
  champion_avoid: "Campeón a evitar",
  champion_priority: "Campeón a priorizar",
};
const ROLES: Record<string, string> = {
  TOP: "Superior",
  JUNGLE: "Jungla",
  MIDDLE: "Medio",
  BOTTOM: "Tirador",
  UTILITY: "Soporte",
};
const JOB_STATUS: Record<string, string> = {
  done: "Completadas",
  running: "En curso",
  pending: "En cola",
  failed: "Con error",
};

const pct = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 100) : 0;
const dateLabel = (value: string) =>
  new Date(value).toLocaleDateString("es-GT", {
    day: "2-digit",
    month: "short",
  });

function Kpi(
  { label, value, note }: { label: string; value: string; note?: string },
) {
  return (
    <div className="admin-kpi rune-panel">
      <span className="admin-kpi-label">{label}</span>
      <strong className="admin-kpi-value">{value}</strong>
      {note && <span className="admin-kpi-note">{note}</span>}
    </div>
  );
}

/** Horizontal bars: one series, so one hue and no legend; values sit beside the bars. */
function BarList(
  { rows, empty }: {
    rows: { label: string; value: number; detail?: string }[];
    empty: string;
  },
) {
  const max = Math.max(...rows.map((row) => row.value), 0);
  if (max === 0) return <p className="admin-empty">{empty}</p>;
  return (
    <ul className="admin-bars">
      {rows.map((row) => (
        <li key={row.label}>
          <span className="admin-bar-label">{row.label}</span>
          <span
            className="admin-bar-track"
            title={`${row.label}: ${row.detail ?? row.value}`}
          >
            <span
              className="admin-bar-fill"
              style={{ width: `${(row.value / max) * 100}%` }}
            />
          </span>
          <span className="admin-bar-value">{row.detail ?? row.value}</span>
        </li>
      ))}
    </ul>
  );
}

function Signups({ days }: { days: Metrics["signups"] }) {
  const max = Math.max(...days.map((d) => d.users), 0);
  const total = days.reduce((sum, d) => sum + d.users, 0);
  return (
    <figure className="admin-columns-figure">
      <div
        className="admin-columns"
        role="img"
        aria-label={`${total} registros en los últimos 30 días`}
      >
        {days.map((d) => (
          <span
            key={d.day}
            className="admin-column"
            title={`${dateLabel(`${d.day}T12:00:00`)}: ${d.users} registro${
              d.users === 1 ? "" : "s"
            }`}
          >
            <span
              className="admin-column-fill"
              style={{ height: max ? `${(d.users / max) * 100}%` : "0%" }}
            />
          </span>
        ))}
      </div>
      <figcaption className="admin-columns-axis">
        <span>{days[0] && dateLabel(`${days[0].day}T12:00:00`)}</span>
        <span>
          {max > 0 ? `Máximo diario: ${max}` : "Sin registros en este periodo"}
        </span>
        <span>
          {days.at(-1) && dateLabel(`${days.at(-1)!.day}T12:00:00`)}
        </span>
      </figcaption>
    </figure>
  );
}

export function AdminDashboard() {
  const { data, error, reload } = useResource<Metrics>("/admin/metrics");
  if (error) {
    return (
      <ScreenState title="No pudimos cargar el panel" retry={reload}>
        {error}
      </ScreenState>
    );
  }
  if (!data) return <ScreenState title="Calculando métricas…" />;
  const { totals, training, averages } = data;
  const completion = pct(training.completedItems, training.items);

  return (
    <div className="screen-stack admin-page">
      <header className="page-head">
        <div>
          <span className="teaser-label">ADMINISTRACIÓN</span>
          <h2>Panel de métricas</h2>
          <p className="page-sub">
            Datos reales de producción · actualizado{" "}
            {new Date(data.generatedAt).toLocaleString("es-GT")}
          </p>
        </div>
        <button type="button" className="rune-btn" onClick={reload}>
          Actualizar
        </button>
      </header>

      <section className="admin-kpis" aria-label="Indicadores principales">
        <Kpi
          label="Usuarios"
          value={String(totals.users)}
          note={`${totals.new_7d} nuevos en 7 días`}
        />
        <Kpi
          label="Correo verificado"
          value={`${pct(totals.verified, totals.users)} %`}
          note={`${totals.verified} de ${totals.users}`}
        />
        <Kpi
          label="Cuentas de Riot"
          value={String(totals.linked)}
          note={`${pct(totals.linked, totals.users)} % de los usuarios`}
        />
        <Kpi
          label="Activos en 7 días"
          value={String(totals.active_7d)}
          note="sincronizaron partidas"
        />
        <Kpi
          label="Partidas analizadas"
          value={String(totals.analysed)}
          note={`${totals.matches} partidas guardadas`}
        />
        <Kpi
          label="Ejercicios completados"
          value={`${completion} %`}
          note={`${training.completedItems} de ${training.items}`}
        />
      </section>

      <div className="admin-grid">
        <section className="rune-panel admin-card admin-card-wide">
          <h3>Registros por día · últimos 30 días</h3>
          <Signups days={data.signups} />
        </section>

        <section className="rune-panel admin-card">
          <h3>Embudo de activación</h3>
          <BarList
            empty="Todavía no hay usuarios."
            rows={[
              { label: "Registrados", value: totals.users },
              { label: "Correo verificado", value: totals.verified },
              { label: "Riot vinculado", value: totals.linked },
              { label: "Perfil completo", value: totals.onboarded },
              { label: "Visible en ranking", value: totals.ranking_visible },
            ]}
          />
        </section>

        <section className="rune-panel admin-card">
          <h3>Entrenamiento</h3>
          <dl className="admin-facts">
            <div>
              <dt>Planes generados</dt>
              <dd>{training.plans}</dd>
            </div>
            <div>
              <dt>Planes de esta semana</dt>
              <dd>{training.activePlans}</dd>
            </div>
            <div>
              <dt>Redactados con IA</dt>
              <dd>
                {training.llmPlans} ({pct(training.llmPlans, training.plans)} %)
              </dd>
            </div>
            <div>
              <dt>Completados en 7 días</dt>
              <dd>{training.completed7d}</dd>
            </div>
            <div>
              <dt>Valoración media</dt>
              <dd>
                {training.avgRating == null
                  ? "Sin valoraciones"
                  : `${training.avgRating.toFixed(1)} / 5`}
              </dd>
            </div>
          </dl>
          <h4>Completados por tipo de ítem</h4>
          <BarList
            empty="Todavía no hay planes."
            rows={training.byType.map((t) => ({
              label: ITEM_TYPES[t.type] ?? t.type,
              value: pct(t.completed, t.items),
              detail: `${t.completed}/${t.items} · ${pct(t.completed, t.items)} %`,
            }))}
          />
        </section>

        <section className="rune-panel admin-card">
          <h3>Debilidades detectadas</h3>
          <BarList
            empty="Todavía no se detectaron debilidades."
            rows={data.weaknesses.map((w) => ({
              label: CATEGORIES[w.category] ?? w.category,
              value: w.total,
              detail: `${w.total} (${
                [
                  w.high && `${w.high} alta`,
                  w.medium && `${w.medium} media`,
                  w.low && `${w.low} baja`,
                ].filter(Boolean).join(", ")
              })`,
            }))}
          />
        </section>

        <section className="rune-panel admin-card">
          <h3>Promedio de los jugadores</h3>
          {averages
            ? (
              <dl className="admin-facts">
                <div>
                  <dt>CS por minuto</dt>
                  <dd>{averages.csPerMin.toFixed(1)}</dd>
                </div>
                <div>
                  <dt>Visión por minuto</dt>
                  <dd>{averages.visionPerMin.toFixed(2)}</dd>
                </div>
                <div>
                  <dt>KDA</dt>
                  <dd>{averages.kda.toFixed(2)}</dd>
                </div>
                <div>
                  <dt>Participación en kills</dt>
                  <dd>{Math.round(averages.killParticipation * 100)} %</dd>
                </div>
                <div>
                  <dt>Victorias</dt>
                  <dd>{Math.round(averages.winRate * 100)} %</dd>
                </div>
              </dl>
            )
            : <p className="admin-empty">Todavía no hay partidas analizadas.</p>}
        </section>

        <section className="rune-panel admin-card">
          <h3>Rol principal</h3>
          <BarList
            empty="Nadie completó su perfil todavía."
            rows={data.roles.map((r) => ({
              label: ROLES[r.role] ?? r.role,
              value: r.players,
            }))}
          />
          <h4>Rango Solo/Duo</h4>
          <BarList
            empty="Sin cuentas vinculadas."
            rows={data.tiers.map((t) => ({
              label: t.tier === "UNRANKED"
                ? "Sin clasificar"
                : t.tier.charAt(0) + t.tier.slice(1).toLowerCase(),
              value: t.players,
            }))}
          />
        </section>

        <section className="rune-panel admin-card">
          <h3>Sincronizaciones con Riot</h3>
          <BarList
            empty="Todavía no hubo sincronizaciones."
            rows={data.ingestion.map((j) => ({
              label: JOB_STATUS[j.status] ?? j.status,
              value: j.jobs,
            }))}
          />
        </section>

        <section className="rune-panel admin-card admin-card-wide">
          <h3>Jugadores ({data.players.length})</h3>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">Registro</th>
                  <th scope="col">Correo</th>
                  <th scope="col">Riot ID</th>
                  <th scope="col">Rango</th>
                  <th scope="col">Partidas</th>
                  <th scope="col">Plan</th>
                </tr>
              </thead>
              <tbody>
                {data.players.map((p) => (
                  <tr key={`${p.email}-${p.createdAt}`}>
                    <td>{dateLabel(p.createdAt)}</td>
                    <td>
                      {p.email}
                      {!p.emailVerified && (
                        <span className="admin-tag">sin verificar</span>
                      )}
                    </td>
                    <td>{p.riotId ?? "—"}</td>
                    <td>{p.tier ?? "—"}</td>
                    <td>{p.matches}</td>
                    <td>
                      {p.items
                        ? `${p.completed}/${p.items} (${pct(p.completed, p.items)} %)`
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
