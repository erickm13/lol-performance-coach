import { expect, test } from "@playwright/test";

const FRONTEND_URL = "http://127.0.0.1:65444";
const BACKEND_URL = "http://127.0.0.1:65443";

const roles = [
  { id: "TOP", label: "Superior" },
  { id: "JUNGLE", label: "Jungla" },
  { id: "MIDDLE", label: "Mid" },
  { id: "BOTTOM", label: "ADC" },
  { id: "UTILITY", label: "Soporte" },
];

const oldCycle = {
  id: "cycle-before",
  role: "MIDDLE",
  tier: "BRONZE",
  targetTier: "SILVER",
  createdAt: "2026-12-01T12:00:00.000Z",
  benchmarkVersion: "1.0.0",
  previousEvaluationId: null,
  metrics: {
    deathsPer30Minutes: {
      label: "Muertes por 30 minutos",
      unit: "muertes/30 min",
      decimals: 2,
      value: 5.1,
      referenceValue: 6.9,
      count: 10,
      goalEligible: true,
    },
  },
  goals: [{
    id: "deathsPer30Minutes:old",
    metricId: "deathsPer30Minutes",
    label: "Muertes por 30 minutos",
    category: "survivability",
    unit: "muertes/30 min",
    decimals: 2,
    direction: "lower",
    baselineValue: 7,
    currentValue: 5.1,
    targetValue: 4.4,
    referenceValue: 6.9,
    referenceTier: "SILVER",
    carriedOver: false,
  }],
  review: [],
  matches: Array.from({ length: 10 }, (_, index) => ({
    riotMatchId: `NA1_PRIVATE_OLD_${index}`,
    champion: "Ahri",
    role: "MIDDLE",
    playedAt: `2026-12-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`,
    durationSeconds: 1800,
    win: index % 2 === 0,
  })),
};

const nextCycle = {
  id: "cycle-after",
  role: "MIDDLE",
  tier: "GOLD",
  targetTier: "PLATINUM",
  createdAt: "2026-12-13T12:00:00.000Z",
  benchmarkVersion: "1.0.0",
  previousEvaluationId: "cycle-before",
  metrics: {
    killParticipation: {
      label: "Participación en asesinatos",
      unit: "%",
      decimals: 0,
      displayMultiplier: 100,
      value: 0.2,
      referenceValue: 0.48,
      count: 10,
      goalEligible: true,
    },
    deathsPer30Minutes: {
      label: "Muertes por 30 minutos",
      unit: "muertes/30 min",
      decimals: 1,
      value: 4.2,
      referenceValue: 6.9,
      count: 10,
      goalEligible: true,
    },
    visionPerMinute: {
      label: "Visión por minuto",
      unit: "visión/min",
      decimals: 2,
      value: null,
      referenceValue: 0.8,
      count: 7,
      goalEligible: false,
    },
    earlyDeathsPerGame: {
      label: "Muertes en los primeros 10 minutos",
      unit: "muertes",
      decimals: 1,
      value: 1,
      referenceValue: 0.5,
      count: 10,
      goalEligible: false,
    },
  },
  goals: [
    {
      id: "deathsPer30Minutes:old",
      metricId: "deathsPer30Minutes",
      label: "Muertes por 30 minutos",
      category: "survivability",
      unit: "muertes/30 min",
      decimals: 1,
      direction: "lower",
      baselineValue: 7,
      currentValue: null,
      targetValue: 4.4,
      referenceValue: 6.9,
      referenceTier: "SILVER",
      carriedOver: true,
    },
    {
      id: "killParticipation:new",
      metricId: "killParticipation",
      label: "Participación en asesinatos",
      category: "teamplay",
      unit: "%",
      decimals: 0,
      displayMultiplier: 100,
      direction: "higher",
      baselineValue: 0.1,
      currentValue: 0.2,
      targetValue: 0.3,
      referenceValue: 0.48,
      referenceTier: "PLATINUM",
      carriedOver: false,
    },
    {
      id: "early-death:invalid",
      metricId: "earlyDeathsPerGame",
      label: "Muertes en los primeros 10 minutos",
      category: "survivability",
      unit: "muertes",
      decimals: 1,
      direction: "lower",
      baselineValue: 1.2,
      currentValue: 1,
      targetValue: 0.8,
      referenceValue: 0.5,
      referenceTier: "PLATINUM",
      carriedOver: false,
    },
  ],
  review: [{
    goalId: "deathsPer30Minutes:old",
    metricId: "deathsPer30Minutes",
    label: "Muertes por 30 minutos",
    unit: "muertes/30 min",
    decimals: 1,
    direction: "lower",
    baselineValue: 7,
    previousValue: null,
    value: null,
    targetValue: 4.4,
    status: "insufficient_data",
  }],
  matches: Array.from({ length: 10 }, (_, index) => ({
    riotMatchId: `NA1_PRIVATE_NEW_${index}`,
    champion: index % 2 === 0 ? "Ahri" : "Orianna",
    role: "MIDDLE",
    playedAt: `2026-12-${String(index + 2).padStart(2, "0")}T12:00:00.000Z`,
    durationSeconds: 1800,
    win: index % 2 === 0,
  })),
};

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    linked: true,
    role: null,
    preferredRole: null,
    roles,
    eligibility: {
      status: "eligible",
      tier: "GOLD",
      targetTier: "PLATINUM",
      message: "Comparamos tus partidas con la referencia del siguiente rango.",
    },
    sample: {
      count: 0,
      required: 10,
      scanned: 0,
      limited: false,
      kind: "baseline",
    },
    current: null,
    history: [],
    outcome: "loaded",
    ...overrides,
  };
}

test("keyboard reevaluation renders frozen numeric goals and fits 320, 390, and 1440 px", async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedResponses: string[] = [];
  const requestTrace: Array<{ path: string; method: string; body: unknown }> = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(`${message.text()} at ${JSON.stringify(message.location())}`);
    }
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
  });

  await page.route(`${BACKEND_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = `${url.pathname}${url.search}`;
    const method = request.method();
    requestTrace.push({
      path,
      method,
      body: method === "POST" ? request.postDataJSON() : null,
    });
    const corsHeaders = {
      "Access-Control-Allow-Origin": FRONTEND_URL,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    if (path === "/auth/me") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify({
          id: "browser-user",
          email: "browser@example.test",
          emailVerified: true,
          legalNoticeAcceptedAt: "2026-12-01T00:00:00.000Z",
        }),
      });
      return;
    }
    if (path === "/player/profile") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify({ profile: { onboardingCompleted: true } }),
      });
      return;
    }
    if (path === "/ai/chat" && method === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify({ messages: [{ role: "bot", text: "Respuesta de prueba." }] }),
      });
      return;
    }
    if (path === "/riot/training-evaluation" && method === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify(envelope()),
      });
      return;
    }
    if (url.pathname === "/riot/training-evaluation" && method === "GET" && url.searchParams.has("role")) {
      const requestedRole = url.searchParams.get("role");
      if (requestedRole !== "MIDDLE") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: corsHeaders,
          body: JSON.stringify(envelope({ role: requestedRole })),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify(envelope({
          role: "MIDDLE",
          sample: { count: 9, required: 10, scanned: 30, limited: false, kind: "reevaluation" },
          current: oldCycle,
          history: [{
            id: oldCycle.id,
            role: oldCycle.role,
            tier: oldCycle.tier,
            targetTier: oldCycle.targetTier,
            createdAt: oldCycle.createdAt,
            matchCount: 10,
            goalCount: 1,
            metCount: 0,
          }],
        })),
      });
      return;
    }
    if (path === "/riot/training-evaluation" && method === "POST") {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify(envelope({
          role: "MIDDLE",
          sample: { count: 10, required: 10, scanned: 35, limited: false, kind: "reevaluation" },
          current: nextCycle,
          history: [
            {
              id: nextCycle.id,
              role: nextCycle.role,
              tier: nextCycle.tier,
              targetTier: nextCycle.targetTier,
              createdAt: nextCycle.createdAt,
              matchCount: 10,
              goalCount: 2,
              metCount: 0,
            },
            {
              id: oldCycle.id,
              role: oldCycle.role,
              tier: oldCycle.tier,
              targetTier: oldCycle.targetTier,
              createdAt: oldCycle.createdAt,
              matchCount: 10,
              goalCount: 1,
              metCount: 0,
            },
          ],
          outcome: "reviewed",
          message: "Revisamos tus objetivos de Mid con 10 partidas nuevas.",
        })),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      headers: corsHeaders,
      body: JSON.stringify({ error: `Unexpected browser API request: ${path}` }),
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${FRONTEND_URL}/dashboard/entrenamiento`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Tu entrenamiento" })).toBeVisible();
  const roleSelect = page.getByRole("combobox", { name: "Posición" });
  await expect(roleSelect).toHaveValue("");

  // Select Mid by keyboard, then submit with Enter. The 9-match preview is not a submit gate.
  await roleSelect.focus();
  await roleSelect.press("ArrowDown");
  await roleSelect.press("ArrowDown");
  await roleSelect.press("ArrowDown");
  await roleSelect.press("Enter");
  await expect(roleSelect).toHaveValue("MIDDLE");
  await expect(page.getByText(/Muestra: 9 de 10 partidas necesarias/)).toBeVisible();
  const reevaluate = page.getByRole("button", { name: "Reevaluar" });
  await expect(reevaluate).toBeEnabled();
  const buttonBox = await reevaluate.boundingBox();
  expect(buttonBox).not.toBeNull();
  await reevaluate.focus();
  await reevaluate.press("Enter");
  await expect(page.getByText("Buscando partidas…")).toBeVisible();
  await page.mouse.dblclick(
    buttonBox!.x + buttonBox!.width / 2,
    buttonBox!.y + buttonBox!.height / 2,
    { delay: 1 },
  );
  await expect(page.getByRole("heading", { name: "Central (Mid) · Oro → Platino" })).toBeVisible();

  await expect(page.getByRole("heading", { name: "Resultado de tus metas anteriores" })).toBeVisible();
  await expect(page.getByText("Datos insuficientes")).toBeVisible();
  await expect(page.getByText("Meta conservada")).toBeVisible();
  await expect(page.getByText("Referencia guardada · Plata")).toBeVisible();
  await expect(page.getByText("Siguiente rango · Platino")).toBeVisible();
  await expect(page.getByText("Avance hacia el objetivo")).toBeVisible();
  await expect(page.locator(".te-goal-progress")).toHaveCount(1);
  await expect(page.getByText("50%", { exact: true })).toBeVisible();
  await expect(page.getByText("20%", { exact: true })).toHaveCount(2);
  await expect(page.getByText("30%", { exact: true })).toBeVisible();
  await expect(page.getByText("48%", { exact: true })).toHaveCount(2);
  await expect(page.getByText(/4[.,]2 muertes\/30 min/)).toBeVisible();
  await expect(page.getByText("Sin datos").first()).toBeVisible();
  await expect(page.getByText("Muertes en los primeros 10 minutos")).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByText(/Resumen de ciclos anteriores \(1\)/)).toBeVisible();

  await page.getByText("10 partidas usadas").click();
  await expect(page.getByText("Bloque nuevo para reevaluar · Ver detalles")).toBeVisible();
  await expect(page.getByText("NA1_PRIVATE_NEW_0")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Ahri" })).toHaveCount(0);
  await expect(page.getByText("Ahri").first()).toBeVisible();
  await expect(page.locator(".te-source-matches li").filter({ hasText: "Central (Mid)" }).first()).toBeVisible();

  const posts = requestTrace.filter((request) => request.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toEqual({
    path: "/riot/training-evaluation",
    method: "POST",
    body: { role: "MIDDLE" },
  });
  expect(requestTrace.some((request) => request.path === "/riot/training-evaluation?role=MIDDLE" && request.method === "GET")).toBe(true);

  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await page.evaluate(() => ({
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      trainingWidth: document.querySelector<HTMLElement>(".training-evaluation")?.scrollWidth ?? 0,
      trainingClientWidth: document.querySelector<HTMLElement>(".training-evaluation")?.clientWidth ?? 0,
      sourceWidth: document.querySelector<HTMLElement>(".te-source-matches ul")?.scrollWidth ?? 0,
      sourceClientWidth: document.querySelector<HTMLElement>(".te-source-matches ul")?.clientWidth ?? 0,
    }));
    expect(layout.documentWidth, `document overflow at ${width}px: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(width);
    expect(layout.bodyWidth, `body overflow at ${width}px: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(width);
    expect(layout.trainingWidth, `training section overflow at ${width}px: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(layout.trainingClientWidth);
    expect(layout.sourceWidth, `source list overflow at ${width}px: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(layout.sourceClientWidth);
    await page.screenshot({
      path: `/tmp/training-evaluation-${width}.png`,
      fullPage: true,
    });
    if (width <= 600) {
      const launcher = page.getByRole("button", { name: "Abrir chat con tu coach" });
      await expect(launcher).toHaveAttribute("aria-expanded", "false");
      const launcherBox = await launcher.boundingBox();
      expect(launcherBox).not.toBeNull();
      expect(launcherBox!.width).toBeLessThanOrEqual(50);
      expect(launcherBox!.height).toBeLessThanOrEqual(50);
      const bottomClearance = await page.locator(".training-evaluation").evaluate((element) =>
        Number.parseFloat(getComputedStyle(element).paddingBottom)
      );
      expect(bottomClearance).toBeGreaterThanOrEqual(112);

      const evaluateButton = page.getByRole("button", { name: "Reevaluar" });
      await evaluateButton.scrollIntoViewIfNeeded();
      const evaluateBox = await evaluateButton.boundingBox();
      expect(evaluateBox).not.toBeNull();
      const evaluateHit = await page.evaluate(({ x, y }) =>
        !!document.elementFromPoint(x, y)?.closest(".te-selector-controls button"),
      { x: evaluateBox!.x + evaluateBox!.width / 2, y: evaluateBox!.y + evaluateBox!.height / 2 });
      expect(evaluateHit).toBe(true);

      const sourceSummary = page.locator(".te-source-matches summary");
      await sourceSummary.scrollIntoViewIfNeeded();
      const summaryBox = await sourceSummary.boundingBox();
      expect(summaryBox).not.toBeNull();
      const summaryHit = await page.evaluate(({ x, y }) =>
        !!document.elementFromPoint(x, y)?.closest(".te-source-matches summary"),
      { x: summaryBox!.x + summaryBox!.width / 2, y: summaryBox!.y + summaryBox!.height / 2 });
      expect(summaryHit).toBe(true);

      const lastMatch = page.locator(".te-source-matches li").last();
      await lastMatch.scrollIntoViewIfNeeded();
      const lastMatchBox = await lastMatch.boundingBox();
      expect(lastMatchBox).not.toBeNull();
      const lastMatchHit = await page.evaluate(({ x, y }) =>
        !!document.elementFromPoint(x, y)?.closest(".te-source-matches li:last-child"),
      { x: lastMatchBox!.x + lastMatchBox!.width / 2, y: lastMatchBox!.y + lastMatchBox!.height / 2 });
      expect(lastMatchHit).toBe(true);

      await launcher.click();
      const closeLauncher = page.getByRole("button", { name: "Minimizar chat" });
      await expect(closeLauncher).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator("#ai-chat-panel")).toBeVisible();
      await closeLauncher.click();
      await expect(page.getByRole("button", { name: "Abrir chat con tu coach" })).toHaveAttribute("aria-expanded", "false");
    }
  }
  expect(failedResponses).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("connected browser flow persists an initial window and a nonoverlapping reevaluation", async ({ page, request }) => {
  const setup = await request.get(`${BACKEND_URL}/__test/session`);
  expect(setup.status()).toBe(200);
  const { sessionToken, puuid } = await setup.json() as { sessionToken: string; puuid: string };
  await page.context().addCookies([{
    name: "session",
    value: sessionToken,
    url: BACKEND_URL,
    httpOnly: true,
    sameSite: "Lax",
  }]);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const evaluationPosts: string[] = [];
  page.on("request", (browserRequest) => {
    if (
      browserRequest.method() === "POST" &&
      browserRequest.url().includes("/riot/training-evaluation")
    ) evaluationPosts.push(browserRequest.postData() ?? "");
  });
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${FRONTEND_URL}/dashboard/entrenamiento`, { waitUntil: "domcontentloaded" });
  const roleSelect = page.getByRole("combobox", { name: "Posición" });
  await expect(roleSelect).toHaveValue("MIDDLE");
  await expect(page.getByText(/Muestra: 0 de 10 partidas necesarias/)).toBeVisible();
  await page.getByRole("button", { name: "Evaluar" }).click();
  await expect(page.getByText(/Muestra: 10 de 10 partidas necesarias/)).toBeVisible();
  await expect(page.locator("#te-cycle-title")).toContainText("Central (Mid)");

  const first = await page.evaluate(async (backendUrl) => {
    const response = await fetch(`${backendUrl}/riot/training-evaluation?role=MIDDLE`, {
      credentials: "include",
    });
    return await response.json();
  }, BACKEND_URL);
  expect(first.outcome).toBe("loaded");
  expect(first.current.matches).toHaveLength(10);
  expect(first.current.previousEvaluationId).toBeNull();
  expect(JSON.stringify(first)).not.toContain(puuid);
  expect(JSON.stringify(first)).not.toContain("rawStats");
  const firstId: string = first.current.id;
  const firstMatchIds: string[] = first.current.matches.map((match: { riotMatchId: string }) => match.riotMatchId);

  await page.getByRole("button", { name: "Reevaluar" }).click();
  await expect(page.getByText(/Resultado de tus metas anteriores/)).toBeVisible();
  await expect(page.getByText(/Muestra: 10 de 10 partidas necesarias/)).toBeVisible();
  const title = await page.locator("#te-cycle-title").innerText();
  expect(title).toContain("Central (Mid) · Oro → Platino");
  expect(title).not.toContain("GOLD");
  expect(title).not.toContain("PLATINUM");

  const latest = await page.evaluate(async (backendUrl) => {
    const response = await fetch(`${backendUrl}/riot/training-evaluation?role=MIDDLE`, {
      credentials: "include",
    });
    return await response.json();
  }, BACKEND_URL);
  expect(latest.outcome).toBe("loaded");
  expect(latest.current.previousEvaluationId).toBe(firstId);
  expect(latest.current.matches).toHaveLength(10);
  expect(latest.current.tier).toBe("GOLD");
  expect(latest.current.targetTier).toBe("PLATINUM");
  expect(latest.history).toHaveLength(2);
  expect(JSON.stringify(latest)).not.toContain(puuid);
  expect(JSON.stringify(latest)).not.toContain("rawStats");
  const secondMatchIds: string[] = latest.current.matches.map((match: { riotMatchId: string }) => match.riotMatchId);
  expect(new Set([...firstMatchIds, ...secondMatchIds]).size).toBe(20);
  const carried = latest.current.goals.filter((goal: { carriedOver: boolean }) => goal.carriedOver);
  expect(carried.length).toBeGreaterThan(0);
  for (const goal of carried) {
    const source = first.current.goals.find((item: { id: string }) => item.id === goal.id);
    expect(source).toBeDefined();
    expect(goal.targetValue).toBe(source.targetValue);
    expect(goal.referenceValue).toBe(source.referenceValue);
    expect(goal.referenceTier).toBe(source.referenceTier);
  }
  const renderedText = await page.locator(".training-evaluation").innerText();
  expect(renderedText).not.toContain("GOLD");
  expect(renderedText).not.toContain("PLATINUM");
  expect(renderedText).not.toContain("SILVER");
  await page.getByText("10 partidas usadas").click();
  await expect(page.getByText("LA1_TRAINING_BROWSER")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Ahri" })).toHaveCount(0);
  expect(evaluationPosts).toEqual([
    JSON.stringify({ role: "MIDDLE" }),
    JSON.stringify({ role: "MIDDLE" }),
  ]);

  await page.screenshot({
    path: "/tmp/training-evaluation-fullstack-desktop.png",
    fullPage: true,
  });
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
