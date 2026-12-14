import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TrainingReplayPanel } from "../app/components/TrainingReplayPanel";
import { useTrainingReplay } from "../app/lib/useTrainingReplay";
import type { TrainingEvaluation } from "../app/lib/trainingEvaluation";
import type { TrainingReplay, TrainingReplayResponse } from "../app/lib/trainingReplay";

vi.mock("../app/lib/useTrainingReplay", () => ({
  useTrainingReplay: vi.fn(),
}));

const roles: TrainingEvaluation["roles"] = [
  { id: "TOP", label: "Superior" },
  { id: "JUNGLE", label: "Jungla" },
  { id: "MIDDLE", label: "Central" },
  { id: "BOTTOM", label: "Tirador" },
  { id: "UTILITY", label: "Soporte" },
];

function replayFixture(): TrainingReplay {
  return {
    id: "replay-1",
    role: "TOP",
    roleSource: "user_selected",
    sourceName: "Example#LAN",
    sourceQueueId: 440,
    referenceQueueId: 420,
    treatAsSoloQ: true,
    sourceTier: "GOLD",
    evaluationTier: "GOLD",
    targetTier: "PLATINUM",
    benchmarkVersion: "bench-v1",
    createdAt: "2026-12-13T12:00:00.000Z",
    status: "ready",
    collection: {
      accepted: 30,
      required: 30,
      scanned: 42,
      limit: 500,
      missing: 0,
      rejected: { duration: 4 },
    },
    blocks: [1, 2, 3].map((index) => ({
      index: index as 1 | 2 | 3,
      count: 10,
      firstPlayedAt: `2026-11-${String(index).padStart(2, "0")}T12:00:00.000Z`,
      lastPlayedAt: `2026-11-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`,
      evaluated: index === 1,
    })),
    evaluatedBlocks: 1,
    nextBlock: 2,
    current: {
      id: "replay-evaluation-1",
      role: "TOP",
      tier: "GOLD",
      targetTier: "PLATINUM",
      createdAt: "2026-12-13T12:00:00.000Z",
      benchmarkVersion: "bench-v1",
      previousEvaluationId: null,
      metrics: {},
      goals: [],
      review: [],
      matches: [{
        riotMatchId: "EUW1_public_match_1",
        champion: "Garen",
        role: "TOP",
        playedAt: "2026-11-01T12:00:00.000Z",
        durationSeconds: 1800,
        win: true,
      }],
    },
    history: [],
  };
}

function response(overrides: Partial<TrainingReplayResponse> = {}): TrainingReplayResponse {
  return {
    enabled: true,
    linked: true,
    preferredRole: null,
    roles,
    linkedSource: null,
    replay: null,
    ...overrides,
  };
}

function hookState(data: TrainingReplayResponse) {
  return {
    data,
    loading: false,
    error: null,
    mutating: false,
    mutationError: null,
    prepare: vi.fn(async () => true),
    advance: vi.fn(async () => true),
    refresh: vi.fn(),
  };
}

describe("TrainingReplayPanel", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requires an explicit Flex consent and keeps the selected role local to the demo", async () => {
    const state = hookState(response());
    vi.mocked(useTrainingReplay).mockReturnValue(state);
    render(<TrainingReplayPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Abrir prueba histórica" }));
    fireEvent.change(screen.getByLabelText("Posición para esta prueba"), {
      target: { value: "TOP" },
    });
    fireEvent.change(screen.getByLabelText("ID público de Riot · nombre"), {
      target: { value: "DemoPlayer" },
    });
    fireEvent.change(screen.getByLabelText("Etiqueta"), {
      target: { value: "LAN" },
    });
    fireEvent.change(screen.getByLabelText("Cola de las partidas de origen"), {
      target: { value: "440" },
    });

    const prepare = screen.getByRole("button", { name: "Preparar 30 partidas históricas" });
    expect(prepare).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/En esta prueba solamente, comparar Flex/));
    expect(prepare).toBeEnabled();
    fireEvent.click(prepare);

    await waitFor(() => expect(state.prepare).toHaveBeenCalledWith(
      "TOP",
      { gameName: "DemoPlayer", tagLine: "LAN", queueId: 440 },
      true,
    ));
    expect(screen.getByText(/no cambia tu perfil ni el entrenamiento habitual/i)).toBeInTheDocument();
  });

  it("keeps a prepared Flex source and its actual rank visible in every replay block", () => {
    const state = hookState(response({ replay: replayFixture() }));
    vi.mocked(useTrainingReplay).mockReturnValue(state);
    const { container } = render(<TrainingReplayPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Abrir prueba histórica" }));

    expect(screen.getAllByText("Example#LAN").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Clasificatoria Flexible").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Oro").length).toBeGreaterThan(0);
    expect(screen.getByText(/Prueba histórica con Flex · referencias Solo\/Dúo/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Posición para esta prueba")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("ID público de Riot · nombre")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reevaluar con bloque 2" })).toBeInTheDocument();

    fireEvent.click(screen.getByText(/1 partidas históricas/));
    expect(screen.getByText("ID Riot: EUW1_public_match_1")).toBeInTheDocument();
    expect(container.querySelector(".te-cycle-summary")).toHaveTextContent(
      /Rango real de la fuente: Oro/,
    );
  });
});
