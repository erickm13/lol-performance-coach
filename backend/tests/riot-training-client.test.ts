import { assertEquals } from "jsr:@std/assert@^1.0.0";
import { getMatchIdsByPuuid, RiotRateLimitError } from "../src/riot/client.ts";

function withApiKey<T>(fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("RIOT_API_KEY");
  Deno.env.set("RIOT_API_KEY", "test-only-key");
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("RIOT_API_KEY");
    else Deno.env.set("RIOT_API_KEY", previous);
  });
}

Deno.test("Match-V5 ranked pagination passes start, count, and queue without changing defaults", async () => {
  await withApiKey(async () => {
    let requestedUrl = "";
    const ids = await getMatchIdsByPuuid(
      "test-puuid",
      50,
      (input, init) => {
        requestedUrl = String(input);
        assertEquals(
          new Headers(init?.headers).get("X-Riot-Token"),
          "test-only-key",
        );
        return Promise.resolve(Response.json(["NA1_1"]));
      },
      { start: 100, queueId: 420 },
    );
    const url = new URL(requestedUrl);
    assertEquals(url.searchParams.get("start"), "100");
    assertEquals(url.searchParams.get("count"), "50");
    assertEquals(url.searchParams.get("queue"), "420");
    assertEquals(ids, ["NA1_1"]);
  });
});

Deno.test("Riot 429 Retry-After is exposed to the route for a safe retry response", async () => {
  await withApiKey(async () => {
    let failure: unknown;
    try {
      await getMatchIdsByPuuid(
        "test-puuid-rate-limit",
        100,
        () =>
          Promise.resolve(
            new Response(null, {
              status: 429,
              headers: { "Retry-After": "0" },
            }),
          ),
      );
    } catch (error) {
      failure = error;
    }
    if (!(failure instanceof RiotRateLimitError)) {
      throw new Error("Expected RiotRateLimitError");
    }
    assertEquals(failure.retryAfterSeconds, 0);
  });
});
