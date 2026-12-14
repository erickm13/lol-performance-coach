"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  dateLabel,
  localizeRankLabel,
  roleLabel,
  TRAINING_ROLES,
  type TrainingRole,
} from "../lib/trainingEvaluation";
import {
  replayBlockLabel,
  replayQueueLabel,
  type TrainingReplayBlockIndex,
  type TrainingReplayStatus,
} from "../lib/trainingReplay";
import { useTrainingReplay } from "../lib/useTrainingReplay";
import { TrainingEvaluationResults } from "./TrainingEvaluationResults";

const BLOCKS: TrainingReplayBlockIndex[] = [1, 2, 3];

function collectionMessage(
  accepted: number,
  scanned: number,
  missing: number,
  limit: number,
) {
  return `Preparación: ${accepted} de 30 partidas válidas; se revisaron ${scanned} de ${limit} posibles y faltan ${missing}.`;
}

function rejectedLabel(value: string) {
  const labels: Record<string, string> = {
    duplicate: "duplicadas",
    duration: "demasiado cortas",
    queue: "de otra cola",
    role: "de otra posición",
    missing_detail: "sin datos suficientes",
    already_used: "ya usadas en otro bloque",
  };
  return labels[value] ?? value.replaceAll("_", " ");
}

function nextActionLabel(evaluated: number, block: TrainingReplayBlockIndex) {
  if (evaluated === 0 && block === 1) return "Evaluar bloque 1";
  return `Reevaluar con bloque ${block}`;
}

function statusLabel(status: TrainingReplayStatus) {
  switch (status) {
    case "collecting":
      return "Preparación en curso";
    case "ready":
      return "Muestra lista";
    case "insufficient":
      return "Muestra incompleta";
    case "failed":
      return "Preparación con errores";
    case "complete":
      return "Prueba completa";
  }
}

export function TrainingReplayPanel() {
  const [open, setOpen] = useState(false);
  const [testRole, setTestRole] = useState<TrainingRole | null>(null);
  const [gameName, setGameName] = useState("");
  const [tagLine, setTagLine] = useState("");
  const [queueId, setQueueId] = useState<420 | 440>(420);
  const [treatFlexAsSoloQ, setTreatFlexAsSoloQ] = useState(false);
  const replayApi = useTrainingReplay();
  const data = replayApi.data;
  const linkedSource = data?.linkedSource;
  useEffect(() => {
    if (!linkedSource) return;
    setGameName((current) => current || linkedSource.gameName);
    setTagLine((current) => current || linkedSource.tagLine);
    setQueueId((current) => current === 420 ? linkedSource.queueId : current);
  }, [linkedSource]);
  if (!data?.enabled) return null;

  const replay = data.replay;
  const role = replay?.role ?? data.preferredRole ?? testRole;
  const roles = data.roles.length
    ? data.roles
    : TRAINING_ROLES.map((id) => ({ id, label: roleLabel(id) }));
  const hasGameName = Boolean(gameName.trim());
  const hasTagLine = Boolean(tagLine.trim());
  const sourceComplete = hasGameName && hasTagLine;
  const sourceEmpty = !hasGameName && !hasTagLine;
  const sourceReady = replay || (queueId === 420
    ? sourceEmpty || sourceComplete
    : sourceComplete && treatFlexAsSoloQ);
  const canPrepare = Boolean(
    data.linked && role &&
      (!replay || replay.status === "collecting" || replay.status === "failed") &&
      sourceReady,
  );
  const showPrepare = Boolean(
    data.linked && role &&
      (!replay || replay.status === "collecting" || replay.status === "failed"),
  );
  const nextBlock = replay?.nextBlock ?? null;
  const complete = Boolean(
    replay && (replay.status === "complete" || replay.evaluatedBlocks >= 3),
  );

  return (
    <section className="training-replay" aria-label="Prueba histórica">
      <header className="training-replay-toggle">
        <div>
          <span className="te-eyebrow">HERRAMIENTA LOCAL DE DESARROLLO</span>
          <h3>Prueba histórica</h3>
          <p>Evalúa tres bloques de una fuente Riot elegida para esta prueba, sin modificar tu entrenamiento habitual.</p>
        </div>
        <button
          className="btn-outline"
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Cerrar prueba" : "Abrir prueba histórica"}
        </button>
      </header>

      {open && (
        <div className="training-replay-body">
          <div className="training-replay-banner" role="note">
            <strong>Modo de prueba histórica · solo desarrollo</strong>
            <p>
              Prepara 30 partidas clasificatorias reales de un Riot ID público y evalúalas en tres bloques de 10. La cola y las fechas originales se conservan; una partida histórica no cuenta como progreso nuevo ni cambia tus metas reales.
            </p>
          </div>

          {replayApi.loading && (
            <p className="te-loading" role="status">Actualizando el estado de la prueba histórica…</p>
          )}
          {replayApi.error && (
            <div className="te-alert" role="alert">
              <span>{replayApi.error}</span>
              <button type="button" className="btn-outline" onClick={replayApi.refresh}>Reintentar</button>
            </div>
          )}
          {replayApi.mutationError && (
            <div className="te-alert" role="alert">
              <span>{replayApi.mutationError}</span>
              <button type="button" className="btn-outline" onClick={replayApi.refresh}>Actualizar estado</button>
            </div>
          )}

          {!data.linked && (
            <div className="te-state te-state-neutral" role="status">
              <div>
                <strong>Vincula una cuenta de Riot a tu perfil</strong>
                <p>La sesión requiere tu cuenta vinculada; las partidas de prueba vienen del ID público que selecciones.</p>
              </div>
              <Link className="rune-btn" href="/dashboard">Vincular cuenta</Link>
            </div>
          )}

          {data.linked && !data.preferredRole && !replay && (
            <div className="training-replay-role-picker">
              <div>
                <label htmlFor="training-replay-role">Posición para esta prueba</label>
                <p>La posición queda asociada solo con esta prueba; no cambia tu perfil ni el entrenamiento habitual.</p>
              </div>
              <select
                id="training-replay-role"
                className="rune-field"
                value={testRole ?? ""}
                disabled={Boolean(replay || replayApi.mutating)}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setTestRole(TRAINING_ROLES.find((item) => item === value) ?? null);
                }}
              >
                <option value="">Elige una posición para la prueba</option>
                {roles.map((item) => (
                  <option key={item.id} value={item.id}>{roleLabel(item.id, item.label)}</option>
                ))}
              </select>
            </div>
          )}

          {data.linked && !replay && (
            <div className="training-replay-source-picker">
              <div className="training-replay-source-fields">
                <label>
                  <span>ID público de Riot · nombre</span>
                  <input
                    className="rune-field"
                    autoComplete="off"
                    value={gameName}
                    onChange={(event) => setGameName(event.currentTarget.value)}
                    placeholder="Usar la cuenta vinculada"
                  />
                </label>
                <label>
                  <span>Etiqueta</span>
                  <input
                    className="rune-field"
                    autoComplete="off"
                    value={tagLine}
                    onChange={(event) => setTagLine(event.currentTarget.value)}
                    placeholder="Etiqueta"
                  />
                </label>
              </div>
              <label className="training-replay-queue-field">
                <span>Cola de las partidas de origen</span>
                <select
                  className="rune-field"
                  value={queueId}
                  onChange={(event) => {
                    const nextQueue = Number(event.currentTarget.value) as 420 | 440;
                    setQueueId(nextQueue);
                    if (nextQueue === 420) setTreatFlexAsSoloQ(false);
                  }}
                >
                  <option value={420}>Clasificatoria Solo/Dúo</option>
                  <option value={440}>Clasificatoria Flexible</option>
                </select>
              </label>
              {queueId === 420 && sourceEmpty && (
                <p className="training-replay-default-source">
                  Sin un Riot ID público, se usa la cuenta vinculada a este perfil en Clasificatoria Solo/Dúo.
                </p>
              )}
              {((hasGameName && !hasTagLine) || (!hasGameName && hasTagLine)) && (
                <p className="training-replay-source-error" role="alert">
                  Completa nombre y etiqueta para usar un Riot ID público, o deja ambos vacíos para usar la cuenta vinculada en Solo/Dúo.
                </p>
              )}
              {queueId === 440 && (
                <div className="training-replay-flex-choice">
                  <label className="training-replay-consent">
                  <input
                    type="checkbox"
                    checked={treatFlexAsSoloQ}
                    onChange={(event) => setTreatFlexAsSoloQ(event.currentTarget.checked)}
                  />
                  <span>
                    En esta prueba solamente, comparar Flex con referencias Solo/Dúo. La fuente seguirá identificada como Flex y conservará su cola y fechas reales.
                  </span>
                  </label>
                  {!treatFlexAsSoloQ && (
                    <p role="status">Confirma el uso de referencias Solo/Dúo para habilitar una prueba con partidas Flex.</p>
                  )}
                </div>
              )}
            </div>
          )}

          {data.linked && role && (
            <div className="training-replay-identity">
              <div>
                <span>Fuente Riot</span>
                <strong>{replay?.sourceName ?? (sourceComplete
                  ? `${gameName.trim()}#${tagLine.trim()}`
                  : "Tu cuenta vinculada")}</strong>
              </div>
              <div>
                <span>{replay?.roleSource === "profile_primary"
                  ? "Posición principal al preparar"
                  : replay?.roleSource === "user_selected"
                  ? "Posición elegida para esta prueba"
                  : replay
                  ? "Posición fijada para esta prueba"
                  : data.preferredRole
                  ? "Posición principal"
                  : "Posición fijada para esta prueba"}</span>
                <strong>{roleLabel(role)}</strong>
              </div>
              {replay ? (
                <div>
                  <span>Cola de origen</span>
                  <strong>{replayQueueLabel(replay.sourceQueueId)}</strong>
                </div>
              ) : (
                <div>
                  <span>Cola de origen</span>
                  <strong>{replayQueueLabel(queueId)}</strong>
                </div>
              )}
              {replay && (
                <div>
                  <span>Rango real de la fuente</span>
                  <strong>{replay.sourceTier
                    ? localizeRankLabel(replay.sourceTier)
                    : "Sin rango registrado"}</strong>
                </div>
              )}
              {replay && replay.evaluationTier !== replay.sourceTier && (
                <div>
                  <span>Rango para referencias</span>
                  <strong>{localizeRankLabel(replay.evaluationTier)}</strong>
                </div>
              )}
            </div>
          )}

          {replay?.sourceQueueId === 440 && replay.treatAsSoloQ && (
            <p className="training-replay-flex-note" role="note">
              Prueba histórica con Flex · referencias Solo/Dúo. Las partidas de origen siguen siendo Clasificatoria Flexible.
            </p>
          )}

          {replay && (
            <div className="training-replay-collection" aria-live="polite">
              <div className="training-replay-progress-head">
                <strong>{statusLabel(replay.status)}</strong>
                <span>{replay.evaluatedBlocks} de 3 bloques evaluados</span>
              </div>
              <p>
                {replay.collection.message ?? collectionMessage(
                  replay.collection.accepted,
                  replay.collection.scanned,
                  replay.collection.missing,
                  replay.collection.limit,
                )}
              </p>
              {!!Object.keys(replay.collection.rejected).length && (
                <details className="training-replay-rejected">
                  <summary>Partidas descartadas ({Object.values(replay.collection.rejected).reduce((sum, count) => sum + count, 0)})</summary>
                  <ul>
                    {Object.entries(replay.collection.rejected).map(([reason, count]) => (
                      <li key={reason}>{rejectedLabel(reason)}: {count}</li>
                    ))}
                  </ul>
                </details>
              )}

              <ol className="training-replay-blocks" aria-label="Estado de los tres bloques">
                {BLOCKS.map((index) => {
                  const block = replay.blocks.find((item) => item.index === index);
                  return (
                    <li key={index} data-evaluated={block?.evaluated ? "true" : "false"}>
                      <div>
                        <strong>{replayBlockLabel(index)}</strong>
                        <span>{block?.count ?? 0} de 10 partidas</span>
                      </div>
                      <div>
                        <time dateTime={block?.firstPlayedAt ?? undefined}>
                          {block?.firstPlayedAt ? dateLabel(block.firstPlayedAt) : "Fecha pendiente"}
                        </time>
                        <span aria-hidden="true"> – </span>
                        <time dateTime={block?.lastPlayedAt ?? undefined}>
                          {block?.lastPlayedAt ? dateLabel(block.lastPlayedAt) : "fecha pendiente"}
                        </time>
                      </div>
                      <span className="training-replay-block-state">
                        {block?.evaluated ? "Evaluado" : "Pendiente"}
                      </span>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          {showPrepare && (
            <div className="training-replay-actions">
              <button
                type="button"
                className="rune-btn"
                disabled={!canPrepare || replayApi.mutating || replayApi.loading}
                onClick={() => {
                  if (!role) return;
                  const source = replay || sourceEmpty
                    ? undefined
                    : { gameName, tagLine, queueId };
                  void replayApi.prepare(
                    role,
                    source,
                    !replay && queueId === 440 && treatFlexAsSoloQ,
                  );
                }}
              >
                {replayApi.mutating
                  ? "Buscando partidas históricas…"
                  : replay
                  ? "Reanudar preparación"
                  : "Preparar 30 partidas históricas"}
              </button>
              {replayApi.mutating && replay?.status !== "ready" && (
                <span role="status">Riot puede tardar mientras revisa partidas hasta encontrar las elegibles.</span>
              )}
            </div>
          )}

          {replay && !complete && nextBlock && replay.status === "ready" && (
            <div className="training-replay-actions">
              <button
                type="button"
                className="rune-btn"
                disabled={replayApi.mutating || replayApi.loading || !data.linked}
                onClick={() => void replayApi.advance(nextBlock)}
              >
                {replayApi.mutating
                  ? "Evaluando este bloque…"
                  : nextActionLabel(replay.evaluatedBlocks, nextBlock)}
              </button>
              <span>Los bloques se evalúan en orden y cada evaluación es independiente de la siguiente.</span>
            </div>
          )}

          {complete && (
            <p className="training-replay-complete" role="status">
              Los tres bloques históricos ya están evaluados. La prueba está completa.
            </p>
          )}

          {replay?.message && !replay.collection.message && (
            <p className="training-replay-message" role="status">{replay.message}</p>
          )}

          {replay?.current && replay.evaluatedBlocks > 0 && (
            <TrainingEvaluationResults
              current={replay.current}
              history={replay.history}
              roles={data.roles}
              requiredMatches={10}
              replay={{
                block: Math.min(3, replay.evaluatedBlocks) as 1 | 2 | 3,
                sourceName: replay.sourceName,
                sourceTier: replay.sourceTier,
                sourceQueueId: replay.sourceQueueId,
                referenceQueueId: replay.referenceQueueId,
                treatAsSoloQ: replay.treatAsSoloQ,
                evaluationTier: replay.evaluationTier,
              }}
            />
          )}
        </div>
      )}
    </section>
  );
}
