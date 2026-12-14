"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useTrainingEvaluation } from "../lib/useTrainingEvaluation";
import {
  localizeRankLabel,
  roleLabel,
  TRAINING_ROLES,
  type TrainingEvaluation,
  type TrainingRole,
} from "../lib/trainingEvaluation";
import { TrainingEvaluationResults } from "./TrainingEvaluationResults";
import { TrainingReplayPanel } from "./TrainingReplayPanel";
import { ScrollRevealRoot } from "./ScrollRevealRoot";
import { ScreenState } from "./ScreenState";

function isTrainingRole(value: string): value is TrainingRole {
  return TRAINING_ROLES.some((role) => role === value);
}

function outcomeMessage(data: TrainingEvaluation) {
  if (data.message) return localizeRankLabel(data.message);
  switch (data.outcome) {
    case "created":
      return "Evaluación guardada con tus partidas recientes.";
    case "reviewed":
      return "Ciclo revisado con 10 partidas nuevas, sin reutilizar la muestra anterior.";
    case "unchanged":
      return "Todavía no hay un bloque nuevo de 10 partidas. Tu evaluación anterior sigue disponible.";
    case "insufficient_matches":
      return `Encontramos ${data.sample.count} de ${data.sample.required} partidas elegibles. Tu evaluación anterior se conserva.`;
    case "scan_limit":
      return `Se alcanzó el límite de búsqueda tras revisar ${data.sample.scanned} partidas. Tu evaluación anterior se conserva.`;
    default:
      return "";
  }
}

function EligibilityNotice({ data }: { data: TrainingEvaluation }) {
  const { status, tier, targetTier, message } = data.eligibility;
  const currentRank = localizeRankLabel(tier);
  const nextRank = localizeRankLabel(targetTier);
  if (status === "unlinked" || !data.linked) {
    return (
      <div className="te-state te-state-neutral" role="status">
        <div>
          <strong>Vincula tu cuenta de Riot para empezar</strong>
          <p>{message ? localizeRankLabel(message) : "Conecta tu cuenta y vuelve cuando haya partidas SoloQ disponibles."}</p>
        </div>
        <Link className="rune-btn" href="/dashboard">Vincular cuenta</Link>
      </div>
    );
  }
  if (status === "unranked") {
    return (
      <div className="te-state te-state-neutral" role="status">
        <div>
          <strong>Necesitas un rango SoloQ actual</strong>
          <p>{message ? localizeRankLabel(message) : "Actualiza tu rango SoloQ desde el panel para comparar tu rendimiento."}</p>
        </div>
        <Link className="btn-outline" href="/dashboard">Actualizar mi rango</Link>
      </div>
    );
  }
  if (status === "coaching") {
    return (
      <div className="te-state te-state-coaching" role="status">
        <div>
          <strong>Evaluación por partidas disponible hasta Platino</strong>
          <p>{message ? localizeRankLabel(message) : `Para ${currentRank || "este rango"}, estamos preparando una modalidad futura de acompañamiento profesional.`}</p>
          <p className="te-state-note">
            {currentRank && nextRank ? `${currentRank} → ${nextRank}. ` : ""}
            No hay reservas ni sesiones disponibles desde esta página.
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="te-state te-state-ready" role="status">
      <span className="te-ready-mark" aria-hidden="true">✓</span>
      <div>
        <strong>{currentRank && nextRank ? `${currentRank} → ${nextRank}` : "Rango elegible"}</strong>
        <p>{message ? localizeRankLabel(message) : "Tu muestra se compara con la referencia del siguiente rango."}</p>
      </div>
    </div>
  );
}

export function TrainingHub() {
  const [selectedRole, setSelectedRole] = useState<TrainingRole | null>(null);
  const [roleInitialized, setRoleInitialized] = useState(false);
  const evaluation = useTrainingEvaluation(selectedRole);
  const metadata = evaluation.metadata;

  useEffect(() => {
    if (!metadata || roleInitialized) return;
    const preferred = metadata.current?.role ?? metadata.role ??
      metadata.preferredRole;
    if (preferred && metadata.roles.some((role) => role.id === preferred)) {
      setSelectedRole(preferred);
    }
    setRoleInitialized(true);
  }, [metadata, roleInitialized]);

  if (!metadata && evaluation.error) {
    return (
      <div className="screen-stack motion-page training-page learning-page training-evaluation">
        <ScreenState
          title="No pudimos cargar tu evaluación"
          retry={evaluation.retry}
        >
          {evaluation.error}
        </ScreenState>
        <TrainingReplayPanel />
      </div>
    );
  }
  if (!metadata && evaluation.loading) {
    return (
      <div className="screen-stack motion-page training-page learning-page training-evaluation">
        <ScreenState title="Buscando tus partidas y preparando la evaluación…">
          Puede tardar más de un minuto. Estamos consultando los datos de tus partidas; esta evaluación no se genera con IA.
        </ScreenState>
        <TrainingReplayPanel />
      </div>
    );
  }
  if (!metadata) {
    return (
      <div className="screen-stack motion-page training-page learning-page training-evaluation">
        <ScreenState title="Aún no hay información para evaluar" retry={evaluation.retry} />
        <TrainingReplayPanel />
      </div>
    );
  }

  const data = evaluation.data;
  const statusData = data ?? (
    selectedRole === null && metadata.role === null ? metadata : null
  );
  const roles = metadata.roles.length
    ? metadata.roles
    : TRAINING_ROLES.map((id) => ({ id, label: roleLabel(id) }));
  const linked = data?.linked ?? metadata.linked;
  const eligible = data?.eligibility.status === "eligible";
  const canEvaluate = Boolean(
    selectedRole && data && linked && eligible && !evaluation.loading &&
      !evaluation.evaluating,
  );

  return (
    <ScrollRevealRoot className="screen-stack motion-page training-page learning-page training-evaluation">
      <header className="page-head" data-reveal="up">
        <div>
          <span className="learning-eyebrow">DE LA REVISIÓN A LA PRÁCTICA</span>
          <h2>Tu entrenamiento</h2>
          <p className="page-sub">
            Evalúa 10 partidas SoloQ de tu posición y convierte la comparación con el siguiente rango en metas numéricas.
          </p>
        </div>
        <Link href="/dashboard/debilidades" className="btn-outline learning-page-link">
          Ver mis debilidades →
        </Link>
      </header>

      <section className="te-selector section-surface" aria-labelledby="te-selector-title">
        <div className="te-selector-copy">
          <span className="te-eyebrow">EVALUACIÓN POR POSICIÓN</span>
          <h3 id="te-selector-title">Elige dónde quieres mejorar</h3>
          <p>Se usarán tus 10 partidas elegibles más recientes de SoloQ en esa posición. Las reevaluaciones comparan las 10 siguientes.</p>
        </div>
        <div className="te-selector-controls">
          <label htmlFor="training-role">Posición</label>
          <select
            id="training-role"
            className="rune-field"
            value={selectedRole ?? ""}
            disabled={evaluation.evaluating}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setSelectedRole(isTrainingRole(value) ? value : null);
            }}
          >
            <option value="">Elige una posición</option>
            {roles.map((role) => (
              <option key={role.id} value={role.id}>{roleLabel(role.id, role.label)}</option>
            ))}
          </select>
          <button
            type="button"
            className="rune-btn"
            disabled={!canEvaluate}
            onClick={() => void evaluation.evaluate()}
          >
            {evaluation.evaluating
              ? "Buscando partidas…"
              : data?.current
              ? "Reevaluar"
              : "Evaluar"}
          </button>
        </div>
      </section>

      {evaluation.loading && selectedRole && (
        <p className="te-loading" role="status">
          Buscando partidas SoloQ elegibles para {roleLabel(selectedRole)}. Puede tardar más de un minuto.
        </p>
      )}
      {evaluation.error && (
        <div className="te-alert" role="alert">
          <span>{evaluation.error}</span>
          <button type="button" className="btn-outline" onClick={evaluation.retry}>Reintentar</button>
        </div>
      )}
      {evaluation.mutationError && (
        <div className="te-alert" role="alert">
          <span>{evaluation.mutationError}</span>
          <button type="button" className="btn-outline" onClick={() => void evaluation.evaluate()}>
            Intentar de nuevo
          </button>
        </div>
      )}
      {(evaluation.notice ?? (data?.outcome !== "loaded" ? data?.message : null)) && (
        <p className="te-outcome" role="status">
          {localizeRankLabel(evaluation.notice ?? data?.message)}
        </p>
      )}

      {statusData && <EligibilityNotice data={statusData} />}

      {data && selectedRole && data.eligibility.status === "eligible" && (
        <div className="te-sample-status" role="status">
          <div>
            <strong>
              Muestra: {data.sample.count} de {data.sample.required} partidas necesarias
            </strong>
            <span>
              {data.sample.kind === "reevaluation"
                ? "Bloque nuevo, sin solapamiento con la evaluación anterior."
                : "Partidas recientes de SoloQ en la posición elegida."}
            </span>
          </div>
          {data.sample.limited ? (
            <p>La búsqueda revisó {data.sample.scanned} partidas y alcanzó su límite. Puedes evaluar de nuevo más adelante.</p>
          ) : data.sample.count < data.sample.required ? (
            <p>La muestra aún está incompleta. El botón Evaluar seguirá buscando partidas y no depende de este conteo previo.</p>
          ) : (
            <p>La muestra está lista para comparar tu rendimiento con el siguiente rango.</p>
          )}
        </div>
      )}
      {selectedRole && evaluation.loading && !data && (
        <div className="te-loading-card" role="status">
          <span className="te-loading-mark" aria-hidden="true" />
          <div>
            <strong>Consultando tu muestra de {roleLabel(selectedRole)}</strong>
            <p>Buscamos partidas clasificatorias SoloQ y aplicamos los límites de elegibilidad del servidor.</p>
          </div>
        </div>
      )}
      {selectedRole && !data && !evaluation.loading && !evaluation.error && (
        <div className="te-empty section-surface">
          <span className="te-empty-mark" aria-hidden="true">◇</span>
          <div>
            <h3>Elige una posición para comenzar</h3>
            <p>La evaluación no inicia hasta que selecciones una posición y pulses Evaluar.</p>
          </div>
        </div>
      )}
      {statusData?.eligibility.status === "unranked" && (
        <div className="te-unranked-help">
          <strong>¿No aparece tu rango?</strong>
          <span>Sincroniza tu cuenta desde el panel y vuelve a esta evaluación.</span>
        </div>
      )}
      {data && selectedRole && data.eligibility.status === "eligible" && (
        <TrainingEvaluationResults
          current={data.current}
          history={data.history}
          roles={data.roles}
          requiredMatches={data.sample.required}
          outcomeNote={data.outcome !== "loaded" && !data.message
            ? outcomeMessage(data)
            : null}
        />
      )}
      <TrainingReplayPanel />
    </ScrollRevealRoot>
  );
}
