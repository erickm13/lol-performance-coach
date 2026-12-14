"use client";

import Link from "next/link";
import {
  dateLabel,
  formatTrainingValue,
  goalProgress,
  localizeRankLabel,
  reviewStatusLabel,
  roleLabel,
  type TrainingEvaluation,
  type TrainingGoal,
  type TrainingGoalReview,
  type TrainingMetric,
} from "../lib/trainingEvaluation";
import { replayBlockLabel, replayQueueLabel } from "../lib/trainingReplay";

const CATEGORY_LABELS: Record<string, string> = {
  farming: "Farmeo",
  vision: "Visión",
  warding: "Visión",
  survivability: "Supervivencia",
  survival: "Supervivencia",
  damage: "Daño",
  combat: "Combate",
  deaths: "Supervivencia",
  objectives: "Objetivos",
  teamplay: "Juego en equipo",
};

function categoryLabel(category: string) {
  return CATEGORY_LABELS[category.toLowerCase()] ??
    category.replaceAll("_", " ");
}

function isSupportCsMetric(id: string, metric: { label: string }) {
  return /(?:\bcs\b|creep.?score|minions?|farmeo|súbditos)/iu.test(
    `${id} ${metric.label}`,
  );
}

function isEarlyDeathMetric(id: string, metric: { label: string }) {
  const text = `${id} ${metric.label}`.toLowerCase();
  const early = "(?:early|tempran\\w*|primeros?\\s*(?:10|diez)|first[_\\s-]*10|10[_\\s-]*min)";
  const death = "(?:deaths?|muertes?)";
  return new RegExp(`(?:${early}.{0,35}${death}|${death}.{0,35}${early})`, "i")
    .test(text);
}

function goalValue(
  value: number | null | undefined,
  item: TrainingGoal | TrainingGoalReview,
) {
  return formatTrainingValue(value, item);
}

function MetricCard({
  id,
  metric,
  targetTier,
}: {
  id: string;
  metric: TrainingMetric;
  targetTier: string;
}) {
  return (
    <article className="te-metric-card">
      <div className="te-metric-title">
        <h4>{metric.label}</h4>
        {metric.goalEligible && <span>Meta numérica disponible</span>}
      </div>
      <dl className="te-metric-values">
        <div>
          <dt>Tu valor</dt>
          <dd>{formatTrainingValue(metric.value, metric)}</dd>
        </div>
        <div>
          <dt>Referencia · {targetTier}</dt>
          <dd>{formatTrainingValue(metric.referenceValue, metric)}</dd>
        </div>
      </dl>
      <p className="te-metric-count">
        {metric.count} {metric.count === 1 ? "partida con datos" : "partidas con datos"}
      </p>
      <span className="sr-only">Indicador {id}</span>
    </article>
  );
}

function GoalCard({
  goals,
  targetTier,
}: {
  goals: TrainingGoal[];
  targetTier: string;
}) {
  const category = goals[0]?.category ?? "";
  return (
    <article className="te-goal-card">
      <div className="te-goal-heading">
        <div>
          <span className="te-category">ENFOQUE</span>
          <h4>{categoryLabel(category)}</h4>
        </div>
        {goals.length > 1 && <span className="te-goal-origin">{goals.length} metas numéricas</span>}
      </div>
      {goals.map((goal) => {
        const progress = goalProgress(goal);
        return (
          <div className="te-goal-measure" key={goal.id}>
            <div className="te-goal-measure-heading">
              <h5>{goal.label}</h5>
              <span className={`te-goal-origin${goal.carriedOver ? " is-carried" : ""}`}>
                {goal.carriedOver ? "Meta conservada" : "Meta nueva"}
              </span>
            </div>
            <dl className="te-goal-values">
              <div>
                <dt>Inicio</dt>
                <dd>{goalValue(goal.baselineValue, goal)}</dd>
              </div>
              <div>
                <dt>Actual</dt>
                <dd>{goalValue(goal.currentValue, goal)}</dd>
              </div>
              <div>
                <dt>Objetivo</dt>
                <dd>{goalValue(goal.targetValue, goal)}</dd>
              </div>
              <div>
                <dt>
                  {!goal.carriedOver && goal.referenceTier === targetTier
                    ? "Siguiente rango"
                    : "Referencia guardada"} · {localizeRankLabel(goal.referenceTier)}
                </dt>
                <dd>{goalValue(goal.referenceValue, goal)}</dd>
              </div>
            </dl>
            {goal.metricId === "turretDamagePerMinute" && (
              <p className="te-muted">
                Presiona el costado con visión y una salida segura; convierte las ventanas libres en daño a torretas.
              </p>
            )}
            {progress !== null && (
              <div className="te-goal-progress">
                <div className="te-goal-progress-label">
                  <span>Avance hacia el objetivo</span>
                  <strong>{progress}%</strong>
                </div>
                <progress value={progress} max={100} aria-label={`Avance de ${goal.label}: ${progress}%`} />
                <p>Calculado con tus valores; no se marca manualmente.</p>
              </div>
            )}
          </div>
        );
      })}
    </article>
  );
}

function ReviewCard({ review }: { review: TrainingGoalReview }) {
  const value = review.value === null
    ? "Sin datos"
    : goalValue(review.value, review);
  return (
    <article className="te-review-card" data-state={review.status}>
      <div className="te-review-heading">
        <h4>{review.label}</h4>
        <span className="te-review-status">{reviewStatusLabel(review.status)}</span>
      </div>
      <dl className="te-review-values">
        <div>
          <dt>Valor anterior</dt>
          <dd>{goalValue(review.previousValue, review)}</dd>
        </div>
        <div>
          <dt>Valor actual</dt>
          <dd>{value}</dd>
        </div>
        <div>
          <dt>Objetivo anterior</dt>
          <dd>{goalValue(review.targetValue, review)}</dd>
        </div>
      </dl>
    </article>
  );
}

type ResultCurrent = NonNullable<TrainingEvaluation["current"]>;
type ResultHistory = TrainingEvaluation["history"];

function SourceMatches({
  current,
  roles,
  required,
  replayBlock,
}: {
  current: ResultCurrent;
  roles: TrainingEvaluation["roles"];
  required: number;
  replayBlock?: number;
}) {
  if (!current.matches.length) return null;
  const roleLabels = new Map(roles.map((role) => [
    role.id,
    roleLabel(role.id, role.label),
  ]));
  const replay = replayBlock !== undefined;
  const kind = replay
    ? replayBlockLabel(replayBlock as 1 | 2 | 3)
    : current.previousEvaluationId
    ? "Bloque nuevo para reevaluar"
    : "Muestra inicial";
  return (
    <details className={`te-source-matches${replay ? " te-source-matches-replay" : ""}`}>
      <summary>
        <span>{current.matches.length} {replay ? "partidas históricas" : "partidas usadas"}</span>
        <span>{kind} · Ver detalles</span>
      </summary>
      <p className="te-muted">
        {replay
          ? "Estas son las partidas originales del bloque. Los ID de Riot y fechas corresponden a la fuente histórica."
          : "Partidas clasificatorias SoloQ de esta posición. Los identificadores de partida no se muestran."}
      </p>
      <ul>
        {current.matches.map((match, index) => (
          <li key={`${match.playedAt}-${match.champion}-${index}`}>
            <div>
              {replay
                ? <strong>{match.champion}</strong>
                : match.id
                ? <Link href={`/dashboard/partida/${encodeURIComponent(match.id)}`}>{match.champion}</Link>
                : <strong>{match.champion}</strong>}
              <span>{roleLabels.get(match.role) ?? roleLabel(match.role)}</span>
            </div>
            <time dateTime={match.playedAt}>{dateLabel(match.playedAt)}</time>
            <span>{Math.max(1, Math.round(match.durationSeconds / 60))} min</span>
            <span className={match.win ? "te-match-win" : "te-match-loss"}>
              {match.win ? "Victoria" : "Derrota"}
            </span>
            {replay && <code className="te-source-riot-id">ID Riot: {match.riotMatchId}</code>}
          </li>
        ))}
      </ul>
      {current.matches.length < required && (
        <p className="te-muted">Esta evaluación solo usa las partidas disponibles en el bloque guardado.</p>
      )}
    </details>
  );
}

function HistorySummary({
  history,
  currentId,
  replay = false,
}: {
  history: ResultHistory;
  currentId?: string;
  replay?: boolean;
}) {
  const previous = history.filter((item) => item.id !== currentId);
  if (!previous.length) return null;
  return (
    <details className="te-history">
      <summary>{replay ? "Bloques evaluados anteriormente" : "Resumen de ciclos anteriores"} ({previous.length})</summary>
      <ul>
        {previous.map((item) => (
          <li key={item.id}>
            <div>
              <strong>{roleLabel(item.role)} · {localizeRankLabel(item.tier)} → {localizeRankLabel(item.targetTier)}</strong>
              <span>{dateLabel(item.createdAt)}</span>
            </div>
            <span>{item.matchCount} partidas · {item.metCount} de {item.goalCount} metas alcanzadas</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function TrainingEvaluationResults({
  current,
  history,
  roles,
  requiredMatches,
  outcomeNote,
  replay,
}: {
  current: TrainingEvaluation["current"];
  history: ResultHistory;
  roles: TrainingEvaluation["roles"];
  requiredMatches: number;
  outcomeNote?: string | null;
  replay?: {
    block: 1 | 2 | 3;
    sourceName: string;
    sourceTier: string | null;
    sourceQueueId: 420 | 440;
    referenceQueueId: 420;
    treatAsSoloQ: boolean;
    evaluationTier: string;
  };
}) {
  if (!current) {
    return (
      <div className="te-result-stack">
        <section className="te-empty section-surface" aria-labelledby="te-empty-title">
          <span className="te-empty-mark" aria-hidden="true">◇</span>
          <div>
            <h3 id="te-empty-title">Tu evaluación aparecerá aquí</h3>
            <p>Al evaluar, compararemos 10 partidas SoloQ recientes de la posición elegida con tu rango actual y el siguiente.</p>
          </div>
        </section>
        <HistorySummary history={history} replay={Boolean(replay)} />
      </div>
    );
  }

  const metrics = Object.entries(current.metrics).filter(([id, metric]) =>
    !(current.role === "UTILITY" && isSupportCsMetric(id, metric)) &&
      !isEarlyDeathMetric(id, metric)
  );
  const goals = current.goals.filter((goal) =>
    !(current.role === "UTILITY" && isSupportCsMetric(goal.metricId, goal)) &&
      !isEarlyDeathMetric(goal.metricId, goal)
  );
  const goalsByCategory = Array.from(
    goals.reduce((groups, goal) => {
      const group = groups.get(goal.category) ?? [];
      group.push(goal);
      groups.set(goal.category, group);
      return groups;
    }, new Map<string, TrainingGoal[]>()),
  );
  const reviews = current.review.filter((review) =>
    !(current.role === "UTILITY" && isSupportCsMetric(review.metricId, review)) &&
      !isEarlyDeathMetric(review.metricId, review)
  );
  const rankLabel = `${localizeRankLabel(current.tier)} → ${localizeRankLabel(current.targetTier)}`;

  return (
    <div className="te-result-stack">
      {outcomeNote && <p className="te-outcome" role="status">{outcomeNote}</p>}
      <section className="te-cycle section-surface" aria-labelledby="te-cycle-title">
        <div className="te-cycle-heading">
          <div>
            <span className="te-eyebrow">
              {replay ? `PRUEBA HISTÓRICA · ${replayBlockLabel(replay.block).toUpperCase()}` : "CICLO DE ENTRENAMIENTO"}
            </span>
            <h3 id="te-cycle-title">{roleLabel(current.role)} · {rankLabel}</h3>
          </div>
          <span className="te-cycle-date">{dateLabel(current.createdAt)}</span>
        </div>
        {replay ? (
          <p className="te-cycle-summary">
            Fuente: <strong>{replay.sourceName}</strong> · Cola original: <strong>{replayQueueLabel(replay.sourceQueueId)}</strong> · Rango real de la fuente: <strong>{replay.sourceTier ? localizeRankLabel(replay.sourceTier) : "Sin rango registrado"}</strong>. Referencias: <strong>{localizeRankLabel(replay.evaluationTier)}</strong> en {replayQueueLabel(replay.referenceQueueId)}{replay.sourceQueueId === 440 && replay.treatAsSoloQ ? " (asignación de Flex a Solo/Dúo aprobada para esta prueba)" : ""}. Se conservan las fechas originales y esto no crea progreso de partidas nuevas.
          </p>
        ) : (
          <p className="te-cycle-summary">
            Evaluación basada en {current.matches.length || requiredMatches} partidas SoloQ. La referencia estimada del siguiente rango se construye con una muestra de 50 registros de esta posición.
          </p>
        )}
        <SourceMatches
          current={current}
          roles={roles}
          required={requiredMatches}
          replayBlock={replay?.block}
        />
      </section>

      <section className="te-goals-section" aria-labelledby="te-goals-title">
        <header className="te-section-heading">
          <div>
            <span className="te-eyebrow">OBJETIVOS MEDIBLES</span>
            <h3 id="te-goals-title">Tus metas numéricas</h3>
          </div>
          <span className="te-count-pill">{goals.length} de 5</span>
        </header>
        {goals.length ? (
          <div className="te-goal-grid">
            {goalsByCategory.map(([category, groupedGoals]) => (
              <GoalCard
                key={category}
                goals={groupedGoals}
                targetTier={current.targetTier}
              />
            ))}
          </div>
        ) : (
          <div className="te-zero-goals" role="status">
            {replay
              ? "Este bloque no produjo metas numéricas elegibles. Puedes revisar los indicadores; el siguiente bloque usa otras 10 partidas históricas."
              : "Esta muestra no produjo metas numéricas elegibles. Puedes revisar los indicadores y volver a evaluar después de jugar otras 10 partidas."}
          </div>
        )}
      </section>

      {!!reviews.length && (
        <section className="te-review-section" aria-labelledby="te-review-title">
          <header className="te-section-heading">
            <div>
              <span className="te-eyebrow">{replay ? "COMPARACIÓN CON EL BLOQUE ANTERIOR" : "CIERRE DEL CICLO ANTERIOR"}</span>
              <h3 id="te-review-title">Resultado de tus metas anteriores</h3>
            </div>
          </header>
          <div className="te-review-grid">
            {reviews.map((review) => (
              <ReviewCard key={review.goalId} review={review} />
            ))}
          </div>
        </section>
      )}

      <section className="te-metrics-section" aria-labelledby="te-metrics-title">
        <header className="te-section-heading">
          <div>
            <span className="te-eyebrow">REFERENCIAS POR POSICIÓN</span>
            <h3 id="te-metrics-title">Indicadores de tu muestra</h3>
          </div>
        </header>
        {metrics.length ? (
          <div className="te-metric-grid">
            {metrics.map(([id, metric]) => (
              <MetricCard
                key={id}
                id={id}
                metric={metric}
                targetTier={localizeRankLabel(current.targetTier)}
              />
            ))}
          </div>
        ) : (
          <p className="te-zero-goals">No hay indicadores numéricos disponibles para esta muestra.</p>
        )}
      </section>

      <HistorySummary history={history} currentId={current.id} replay={Boolean(replay)} />
    </div>
  );
}
