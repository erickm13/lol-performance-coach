import { Context, Hono } from "jsr:@hono/hono@^4.6.0";
import { getCookie } from "jsr:@hono/hono@^4.6.0/cookie";
import { verifySessionToken } from "../auth/jwt.ts";
import {
  advanceTrainingReplay,
  getTrainingReplay,
  prepareTrainingReplay,
  ReplayBlockOrderError,
  ReplayNotFoundError,
  ReplayNotReadyError,
  ReplayRoleSelectionError,
  ReplaySourceConflictError,
  ReplaySourceNotFoundError,
  ReplaySourceSelectionError,
  TrainingReplayUpstreamError,
} from "../analysis/trainingReplay.ts";

export const trainingReplayRoutes = new Hono();

async function authenticatedUserId(c: Context): Promise<string | null> {
  const token = getCookie(c, "session");
  return token ? await verifySessionToken(token) : null;
}

function errorResponse(
  c: Context,
  error: unknown,
) {
  if (error instanceof ReplayRoleSelectionError) {
    return c.json({ error: error.message }, 400);
  }
  if (error instanceof ReplaySourceSelectionError) {
    return c.json({ error: error.message }, 400);
  }
  if (error instanceof ReplaySourceConflictError) {
    return c.json({ error: error.message }, 409);
  }
  if (error instanceof ReplaySourceNotFoundError) {
    return c.json({ error: "No encontramos ese identificador de Riot." }, 404);
  }
  if (error instanceof ReplayNotFoundError) {
    return c.json({ error: "Repetición histórica no encontrada." }, 404);
  }
  if (error instanceof ReplayNotReadyError) {
    return c.json({ error: "Se necesitan 30 partidas válidas antes de evaluar." }, 409);
  }
  if (error instanceof ReplayBlockOrderError) {
    return c.json({
      error: "Evalúa los bloques en orden.",
      nextBlock: error.nextBlock,
    }, 409);
  }
  if (error instanceof TrainingReplayUpstreamError) {
    if (error.retryAfterSeconds !== null && error.retryAfterSeconds > 0) {
      c.header("Retry-After", String(Math.ceil(error.retryAfterSeconds)));
    }
    return c.json({
      error: error.retryAfterSeconds !== null
        ? "Riot limitó temporalmente las solicitudes. Inténtalo más tarde."
        : "No pudimos consultar Riot para preparar la repetición. Inténtalo más tarde.",
      code: error.retryAfterSeconds !== null
        ? "riot_rate_limited"
        : "riot_unavailable",
    }, 503);
  }
  throw error;
}

trainingReplayRoutes.get("/training-replay", async (c) => {
  const userId = await authenticatedUserId(c);
  if (!userId) return c.json({ error: "No autenticado" }, 401);
  try {
    return c.json(await getTrainingReplay(userId, c.req.query("role")));
  } catch (error) {
    return errorResponse(c, error);
  }
});

trainingReplayRoutes.post("/training-replay/prepare", async (c) => {
  const userId = await authenticatedUserId(c);
  if (!userId) return c.json({ error: "No autenticado" }, 401);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "El cuerpo de la solicitud no es válido" }, 400);
  }
  try {
    const result = await prepareTrainingReplay(userId, body);
    if (!result.linked) {
      return c.json({ error: "No tenés una cuenta de Riot vinculada" }, 404);
    }
    return c.json(result);
  } catch (error) {
    return errorResponse(c, error);
  }
});

trainingReplayRoutes.post("/training-replay/:id/advance", async (c) => {
  const userId = await authenticatedUserId(c);
  if (!userId) return c.json({ error: "No autenticado" }, 401);
  const replayId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "El cuerpo de la solicitud no es válido" }, 400);
  }
  if (body.block !== 1 && body.block !== 2 && body.block !== 3) {
    return c.json({ error: "block debe ser 1, 2 o 3" }, 400);
  }
  try {
    return c.json(await advanceTrainingReplay(userId, replayId, body.block));
  } catch (error) {
    return errorResponse(c, error);
  }
});
