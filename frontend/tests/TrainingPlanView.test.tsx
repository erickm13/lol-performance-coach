import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TrainingPlanView } from "../app/components/TrainingPlanView";
import { ChatScope } from "../app/components/ChatScope";
import {
  formatTrainingValue,
  localizeRankLabel,
  type TrainingEvaluation,
  type TrainingRole,
} from "../app/lib/trainingEvaluation";

const roles: TrainingEvaluation["roles"] = [
  { id: "TOP", label: "Superior" },
  { id: "JUNGLE", label: "Jungla" },
  { id: "MIDDLE", label: "Central" },
  { id: "BOTTOM", label: "Tirador" },
  { id: "UTILITY", label: "Soporte" },
];

function currentCycle(role: TrainingRole = "TOP"): NonNullable<TrainingEvaluation["current"]> {
  return {
    id: "cycle-internal-1",
    role,
    tier: "Oro II",
    targetTier: "Oro I",
    createdAt: "2026-12-10T12:00:00.000Z",
    benchmarkVersion: "2026-12",
    previousEvaluationId: null,
    metrics: {
      deaths_per_game: {
        label: "Muertes por partida",
        unit: "muertes",
        decimals: 1,
        value: 4.2,
        referenceValue: 3.6,
        count: 10,
        goalEligible: true,
      },
      deaths_per_30: {
        label: "Muertes por 30 minutos",
        unit: "muertes/30 min",
        decimals: 2,
        value: 4.1,
        referenceValue: 3.4,
        count: 10,
        goalEligible: true,
      },
      turret_damage_per_min: {
        label: "Daño a torretas por minuto",
        unit: "daño/min",
        decimals: 0,
        value: 340,
        referenceValue: 410,
        count: 10,
        goalEligible: true,
      },
    },
    goals: [
      {
        id: "goal-internal-1",
        metricId: "deaths_per_game",
        label: "Muertes por partida",
        category: "survival",
        unit: "muertes",
        decimals: 1,
        direction: "lower",
        baselineValue: 5.2,
        currentValue: 4.2,
        targetValue: 3.5,
        referenceValue: 3.2,
        referenceTier: "Oro I",
        carriedOver: false,
      },
    ],
    review: [],
    matches: Array.from({ length: 10 }, (_, index) => ({
      ...(index === 0 ? { id: "internal-match-123" } : {}),
      riotMatchId: `NA1_sensitive_match_${index}`,
      champion: index === 0 ? "Ahri" : "Orianna",
      role,
      playedAt: `2026-12-${String(10 - index).padStart(2, "0")}T12:00:00.000Z`,
      durationSeconds: 1800,
      win: index % 2 === 0,
    })),
  };
}

function evaluation(
  role: TrainingRole | null,
  overrides: Partial<TrainingEvaluation> = {},
): TrainingEvaluation {
  return {
    linked: true,
    role,
    preferredRole: null,
    roles,
    eligibility: {
      status: "eligible",
      tier: "Oro II",
      targetTier: "Oro I",
      message: null,
    },
    sample: {
      count: 10,
      required: 10,
      scanned: 10,
      limited: false,
      kind: "baseline",
    },
    current: null,
    history: [],
    outcome: "loaded",
    ...overrides,
  };
}

function apiResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

function standardFetch(data = evaluation(null)) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/riot/training-evaluation") && !url.includes("?") && init?.method !== "POST") {
      return apiResponse(data);
    }
    if (url.includes("/riot/training-evaluation?role=")) {
      const role = new URL(url).searchParams.get("role") as TrainingRole;
      return apiResponse({ ...data, role });
    }
    return apiResponse({});
  });
  vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
  return fetchMock;
}

describe("TrainingHub numeric training cycle", () => {
  beforeEach(() => vi.clearAllMocks());

  it("localizes all backend rank enums without changing their source values", () => {
    const apiRanks = [
      "IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD",
      "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER",
    ];
    expect(apiRanks.map(localizeRankLabel)).toEqual([
      "Hierro", "Bronce", "Plata", "Oro", "Platino", "Esmeralda",
      "Diamante", "Maestro", "Gran maestro", "Retador",
    ]);
    expect(apiRanks).toEqual([
      "IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD",
      "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER",
    ]);
    expect(localizeRankLabel("GOLD II → PLATINUM")).toBe("Oro II → Platino");
  });

  it("applies display multipliers once and uses the supplied unit", () => {
    expect(formatTrainingValue(0.354, {
      unit: "%",
      decimals: 1,
      displayMultiplier: 100,
    })).toBe("35.4%");
  });

  it("shows missing goal values as unavailable without progress or comparison claims", async () => {
    const cycle = currentCycle("TOP");
    cycle.previousEvaluationId = "cycle-before";
    cycle.goals[0].currentValue = null;
    cycle.metrics.deaths_per_game.value = null;
    cycle.review = [{
      goalId: "goal-internal-1",
      metricId: "deaths_per_game",
      label: "Muertes por partida",
      unit: "muertes",
      decimals: 1,
      direction: "lower",
      baselineValue: 5.2,
      previousValue: null,
      value: null,
      targetValue: 3.5,
      status: "insufficient_data",
    }];
    standardFetch(evaluation(null, {
      preferredRole: "TOP",
      current: cycle,
      outcome: "reviewed",
    }));
    render(<TrainingPlanView />);

    expect(await screen.findByText("Datos insuficientes")).toBeInTheDocument();
    expect(screen.getAllByText("Sin datos").length).toBeGreaterThan(0);
    expect(screen.queryByText("Avance hacia el objetivo")).not.toBeInTheDocument();
  });

  it("loads role options without evaluating until the player chooses and clicks", async () => {
    const fetchMock = standardFetch();
    render(<TrainingPlanView />);

    const roleSelect = await screen.findByRole("combobox", { name: /posición/i });
    expect(roleSelect).toHaveValue("");
    expect(screen.getByRole("option", { name: "Superior (Top)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Central (Mid)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Tirador (ADC)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Evaluar" })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/riot/training-evaluation"),
      expect.objectContaining({ credentials: "include" }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: "POST" }),
    );

    fireEvent.change(roleSelect, { target: { value: "TOP" } });
    expect(await screen.findByRole("button", { name: "Evaluar" })).toBeEnabled();
    expect(await screen.findByText(/Tu evaluación aparecerá aquí/)).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/riot/training-evaluation?role=TOP"),
      expect.anything(),
    ));
  });

  it("shows the loading state and retries an initial API error", async () => {
    let attempts = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (String(input).endsWith("/riot/training-replay")) {
        return apiResponse({
          enabled: false,
          linked: false,
          preferredRole: null,
          roles,
          replay: null,
        });
      }
      attempts += 1;
      return attempts === 1
        ? apiResponse({ error: "Servicio temporalmente ocupado." }, 503)
        : apiResponse(evaluation(null));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    render(<TrainingPlanView />);
    expect(await screen.findByRole("heading", { name: "No pudimos cargar tu evaluación" })).toBeInTheDocument();
    expect(screen.getByText("Servicio temporalmente ocupado.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByRole("combobox", { name: /posición/i })).toBeInTheDocument();
    expect(attempts).toBe(2);
  });

  it("allows evaluation below the preview sample count and shows numeric progress and source games", async () => {
    const pending = evaluation(null);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-evaluation") && !url.includes("?") && init?.method !== "POST") {
        return apiResponse(pending);
      }
      if (url.includes("?role=TOP") && init?.method !== "POST") {
        return apiResponse(evaluation("TOP", {
          sample: { count: 4, required: 10, scanned: 20, limited: false, kind: "baseline" },
        }));
      }
      if (url.endsWith("/riot/training-evaluation") && init?.method === "POST") {
        return apiResponse(evaluation("TOP", {
          current: currentCycle("TOP"),
          outcome: "created",
        }));
      }
      return apiResponse({});
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    render(<TrainingPlanView />);
    fireEvent.change(await screen.findByRole("combobox", { name: /posición/i }), {
      target: { value: "TOP" },
    });

    const evaluateButton = await screen.findByRole("button", { name: "Evaluar" });
    expect(await screen.findByText(/Muestra: 4 de 10 partidas necesarias/)).toBeInTheDocument();
    expect(evaluateButton).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Evaluar" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/riot/training-evaluation"),
      expect.objectContaining({ method: "POST" }),
    ));

    expect(await screen.findByRole("heading", { name: "Superior (Top) · Oro II → Oro I" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Tus metas numéricas" })).toBeInTheDocument();
    expect(screen.getByText("59%")).toBeInTheDocument();
    expect(screen.getByText("Inicio")).toBeInTheDocument();
    expect(screen.getByText("Siguiente rango · Oro I")).toBeInTheDocument();
    expect(screen.getByText("Muertes por 30 minutos")).toBeInTheDocument();
    expect(screen.getAllByText("Muertes por partida")).toHaveLength(2);
    expect(screen.getByText(/referencia estimada del siguiente rango se construye con una muestra de 50 registros/i)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/riot/training-evaluation"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ role: "TOP" }),
      }),
    );

    fireEvent.click(screen.getByText(/10 partidas usadas/));
    expect(await screen.findByRole("link", { name: "Ahri" })).toHaveAttribute(
      "href",
      "/dashboard/partida/internal-match-123",
    );
    expect(screen.queryByText(/NA1_sensitive_match/)).not.toBeInTheDocument();
  });

  it("does not let a slow response for the previous role overwrite the selected role", async () => {
    let resolveTop: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-evaluation") && !url.includes("?") && init?.method !== "POST") {
        return apiResponse(evaluation(null));
      }
      if (url.includes("?role=TOP")) {
        return new Promise<Response>((resolve) => {
          resolveTop = resolve;
        });
      }
      if (url.includes("?role=JUNGLE")) {
        return apiResponse(evaluation("JUNGLE"));
      }
      return apiResponse({});
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    render(<TrainingPlanView />);
    const select = await screen.findByRole("combobox", { name: /posición/i });
    fireEvent.change(select, { target: { value: "TOP" } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("?role=TOP"),
      expect.anything(),
    ));
    fireEvent.change(select, { target: { value: "JUNGLE" } });
    expect(await screen.findByRole("heading", { name: /tu evaluación aparecerá aquí/i })).toBeInTheDocument();

    resolveTop?.(await apiResponse(evaluation("TOP", {
      current: currentCycle("TOP"),
      outcome: "created",
    })));
    await waitFor(() => expect(
      screen.queryByRole("heading", { name: /Superior \(Top\) · Oro II/ }),
    ).not.toBeInTheDocument());
    expect(screen.getByRole("combobox", { name: /posición/i })).toHaveValue("JUNGLE");
  });

  it("keeps the saved cycle and shows an error if reevaluation fails", async () => {
    const initial = evaluation(null, {
      preferredRole: "TOP",
      current: currentCycle("TOP"),
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-evaluation") && !url.includes("?") && init?.method !== "POST") {
        return apiResponse(initial);
      }
      if (url.includes("?role=TOP")) {
        return apiResponse(evaluation("TOP", { current: currentCycle("TOP") }));
      }
      if (url.endsWith("/riot/training-evaluation") && init?.method === "POST") {
        return apiResponse({ error: "No se pudo completar la búsqueda." }, 503);
      }
      return apiResponse({});
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    render(<TrainingPlanView />);
    fireEvent.click(await screen.findByRole("button", { name: "Reevaluar" }));

    expect(await screen.findByText("No se pudo completar la búsqueda.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Superior (Top) · Oro II → Oro I" })).toBeInTheDocument();
    expect(screen.getByText("Conservamos tu evaluación anterior si ya tenías una guardada.")).toBeInTheDocument();
  });

  it("reviews the previous target and carries goals into the next 10-game cycle", async () => {
    const oldCycle = currentCycle("TOP");
    const nextCycle = currentCycle("TOP");
    nextCycle.id = "cycle-internal-2";
    nextCycle.previousEvaluationId = oldCycle.id;
    nextCycle.createdAt = "2026-12-13T12:00:00.000Z";
    nextCycle.goals[0].carriedOver = true;
    nextCycle.review = [{
      goalId: "goal-internal-1",
      metricId: "deaths_per_game",
      label: "Muertes por partida",
      unit: "muertes",
      decimals: 1,
      direction: "lower",
      baselineValue: 5.2,
      previousValue: 4.2,
      value: 4,
      targetValue: 3.5,
      status: "improved",
    }];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/riot/training-evaluation") && !url.includes("?") && init?.method !== "POST") {
        return apiResponse(evaluation(null, {
          preferredRole: "TOP",
          current: oldCycle,
        }));
      }
      if (url.includes("?role=TOP")) {
        return apiResponse(evaluation("TOP", { current: oldCycle }));
      }
      if (url.endsWith("/riot/training-evaluation") && init?.method === "POST") {
        return apiResponse(evaluation("TOP", {
          sample: { count: 10, required: 10, scanned: 20, limited: false, kind: "reevaluation" },
          current: nextCycle,
          outcome: "reviewed",
        }));
      }
      return apiResponse({});
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    render(<TrainingPlanView />);
    fireEvent.click(await screen.findByRole("button", { name: "Reevaluar" }));

    expect(await screen.findByText("Resultado de tus metas anteriores")).toBeInTheDocument();
    expect(screen.getByText("Mejoró")).toBeInTheDocument();
    expect(screen.getByText("Meta conservada")).toBeInTheDocument();
    expect(screen.getByText("Bloque nuevo, sin solapamiento con la evaluación anterior.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/riot/training-evaluation"),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ role: "TOP" }) }),
    );
  });

  it("labels a carried goal's old rank reference and explains top turret pressure", async () => {
    const cycle = currentCycle("TOP");
    cycle.tier = "GOLD";
    cycle.targetTier = "PLATINUM";
    cycle.goals[0].carriedOver = true;
    cycle.goals[0].referenceTier = "SILVER";
    cycle.goals.push({
      ...cycle.goals[0],
      id: "turret-goal",
      metricId: "turretDamagePerMinute",
      label: "Daño a torretas por minuto",
      category: "objectives",
      unit: "daño a torretas/min",
      decimals: 0,
      direction: "higher",
      baselineValue: 340,
      currentValue: 340,
      targetValue: 375,
      referenceValue: 410,
      referenceTier: "PLATINUM",
      carriedOver: false,
    });
    cycle.goals.push({
      ...cycle.goals[0],
      id: "champion-damage-goal",
      metricId: "damagePerMinute",
      label: "Daño a campeones por minuto",
      category: "combat",
      unit: "daño a campeones/min",
      direction: "higher",
      baselineValue: 520,
      currentValue: 520,
      targetValue: 560,
      referenceValue: 600,
      referenceTier: "PLATINUM",
      carriedOver: false,
    });
    standardFetch(evaluation(null, {
      preferredRole: "TOP",
      eligibility: {
        status: "eligible",
        tier: "GOLD",
        targetTier: "PLATINUM",
        message: null,
      },
      current: cycle,
      history: [{
        id: "old-cycle",
        role: "TOP",
        tier: "BRONZE",
        targetTier: "SILVER",
        createdAt: "2026-11-01T12:00:00.000Z",
        matchCount: 10,
        goalCount: 1,
        metCount: 0,
      }],
    }));
    render(<TrainingPlanView />);

    expect(await screen.findByRole("heading", {
      name: "Superior (Top) · Oro → Platino",
    })).toBeInTheDocument();
    expect(screen.getByText("Oro → Platino")).toBeInTheDocument();
    expect(screen.getByText("Referencia guardada · Plata")).toBeInTheDocument();
    expect(screen.getAllByText("Siguiente rango · Platino")).toHaveLength(2);
    expect(screen.getByRole("heading", { name: "Combate" })).toBeInTheDocument();
    expect(screen.getByText("375 daño a torretas/min")).toBeInTheDocument();
    expect(screen.getByText(/Presiona el costado con visión y una salida segura/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Resumen de ciclos anteriores/));
    expect(await screen.findByText(/Superior \(Top\) · Bronce → Plata/)).toBeInTheDocument();
  });

  it("keeps the coach launcher accessible and usable within training", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/ai/chat")) {
        return apiResponse({ messages: [{ role: "bot", text: "Hola, aquí estoy." }] });
      }
      if (url.includes("/riot/training-evaluation?role=")) {
        const role = new URL(url).searchParams.get("role") as TrainingRole;
        return apiResponse(evaluation(role));
      }
      return apiResponse(evaluation(null));
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    render(<ChatScope><TrainingPlanView /></ChatScope>);
    const launcher = await screen.findByRole("button", { name: "Abrir chat con tu coach" });
    expect(launcher).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(launcher);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Minimizar chat" })).toHaveAttribute("aria-expanded", "true");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/ai/chat"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("explains zero goals and retains a useful summary when the cycle has no numeric targets", async () => {
    const noGoals = currentCycle("TOP");
    noGoals.goals = [];
    noGoals.review = [];
    standardFetch(evaluation(null, {
      preferredRole: "TOP",
      current: noGoals,
      history: [{
        id: "previous-cycle",
        role: "TOP",
        tier: "Plata I",
        targetTier: "Oro IV",
        createdAt: "2026-11-10T12:00:00.000Z",
        matchCount: 10,
        goalCount: 2,
        metCount: 1,
      }],
    }));
    render(<TrainingPlanView />);

    expect(await screen.findByText(/Esta muestra no produjo metas numéricas elegibles/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Resumen de ciclos anteriores/));
    expect(await screen.findByText(/Plata I → Oro IV/)).toBeInTheDocument();
  });

  it("blocks high-rank evaluation and offers the intended coaching notice", async () => {
    const coaching = evaluation(null, {
      preferredRole: "MIDDLE",
      eligibility: {
        status: "coaching",
        tier: "Diamante I",
        targetTier: "Maestro",
        message: "Estamos preparando una modalidad profesional para este rango.",
      },
    });
    const fetchMock = standardFetch(coaching);
    render(<TrainingPlanView />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("?role=MIDDLE"),
      expect.anything(),
    ));
    expect(await screen.findByText(/modalidad profesional para este rango/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Evaluar" })).toBeDisabled();
    expect(screen.queryByRole("link", { name: /reservar|agenda|contratar/i })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("keeps Support without CS metrics", async () => {
    const supportCycle = currentCycle("UTILITY");
    supportCycle.metrics = {
      cs_per_min: {
        label: "Súbditos por minuto",
        unit: "CS/min",
        decimals: 1,
        value: 5.4,
        referenceValue: 6.2,
        count: 10,
        goalEligible: false,
      },
      vision_score: {
        label: "Puntuación de visión",
        unit: "visión",
        decimals: 1,
        value: 36,
        referenceValue: 41,
        count: 10,
        goalEligible: false,
      },
      early_deaths_per_game: {
        label: "Muertes en los primeros 10 minutos",
        unit: "muertes",
        decimals: 1,
        value: 0.7,
        referenceValue: 0.5,
        count: 10,
        goalEligible: false,
      },
    };
    supportCycle.goals = [
      {
        ...supportCycle.goals[0],
        id: "vision-goal",
        metricId: "vision_score",
        label: "Visión por minuto",
        category: "vision",
      },
      {
        ...supportCycle.goals[0],
        id: "ward-clear-goal",
        metricId: "wards_cleared_per_minute",
        label: "Centinelas destruidos por minuto",
        category: "vision",
      },
    ];
    const support = evaluation(null, {
      preferredRole: "UTILITY",
      current: supportCycle,
    });
    standardFetch(support);
    render(<TrainingPlanView />);

    expect(await screen.findByText("Puntuación de visión")).toBeInTheDocument();
    expect(screen.queryByText("Súbditos por minuto")).not.toBeInTheDocument();
    expect(screen.queryByText("Muertes en los primeros 10 minutos")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Visión" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Visión por minuto" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Centinelas destruidos por minuto" })).toBeInTheDocument();
  });

  it("provides the dashboard path for unranked accounts", async () => {
    const unranked = evaluation(null, {
      preferredRole: "UTILITY",
      eligibility: {
        status: "unranked",
        tier: null,
        targetTier: null,
        message: "No encontramos un rango SoloQ actualizado.",
      },
    });
    standardFetch(unranked);
    render(<TrainingPlanView />);

    expect(await screen.findByRole("link", { name: "Actualizar mi rango" })).toHaveAttribute("href", "/dashboard");
    expect(screen.getByRole("button", { name: "Evaluar" })).toBeDisabled();
  });
});
