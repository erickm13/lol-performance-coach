"""Offline contract tests for the ranked reference collector.

These tests mock every Riot response. They never read the project .env file or
make network requests.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "collect_ranked_reference.py"
SPEC = importlib.util.spec_from_file_location("ranked_collector_under_test", SCRIPT)
collector = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
sys.modules[SPEC.name] = collector
SPEC.loader.exec_module(collector)


def make_seed(tier: str = "BRONZE", puuid: str = "seed-puuid") -> dict:
    return {
        "key": f"{tier}:II:{puuid}",
        "tier": tier,
        "division": "II",
        "puuid": puuid,
        "fetchedAt": "2026-12-13T00:00:00Z",
        "provenance": f"LeagueV4/RANKED_SOLO_5x5/{tier}/II/page/1",
        "snapshot": {"tier": tier, "rank": "II", "puuid": puuid},
    }


def make_detail(match_id: str, seed_puuid: str = "seed-puuid", *, bad_role: bool = False) -> dict:
    participants = []
    for team_id, team_offset in ((100, 0), (200, 5)):
        for role_index, role in enumerate(collector.ROLES):
            index = team_offset + role_index
            puuid = seed_puuid if team_id == 100 and role == "TOP" else f"{match_id}-p{index}"
            participants.append(
                {
                    "puuid": puuid,
                    "participantId": index + 1,
                    "teamId": team_id,
                    "teamPosition": "UNKNOWN" if bad_role and index == 1 else role,
                    "championName": f"Champion{index}",
                    "kills": 1,
                    "deaths": 2,
                    "assists": 3,
                    "totalMinionsKilled": 100,
                    "neutralMinionsKilled": 20,
                    "visionScore": 30,
                    "goldEarned": 6000,
                    "win": team_id == 100,
                }
            )
    return {
        "metadata": {"matchId": match_id},
        "info": {
            "queueId": collector.QUEUE_ID,
            "gameDuration": 1800,
            "gameCreation": 1790000000000,
            "gameVersion": "16.1.123.456",
            "participants": participants,
        },
    }


class FakeClock:
    def __init__(self):
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self):
        return self.now

    def sleep(self, seconds: float):
        self.sleeps.append(seconds)
        self.now += seconds


class RankedCollectorOfflineTests(unittest.TestCase):
    def test_python_bridge_keeps_token_in_stdin_and_strips_child_environment(self):
        secret = "TEST_INPUT_ONLY_SECRET"
        stdout = json.dumps(
            {
                "ok": True,
                "status": 200,
                "headers": {"x-app-rate-limit": "20:1"},
                "body": '{"ok":true}',
            }
        )
        completed = subprocess.CompletedProcess(["node"], 0, stdout=stdout, stderr="")

        def fake_run(args, **kwargs):
            self.assertEqual(args[0], "/usr/bin/node")
            self.assertEqual(args[1], str(ROOT / "scripts" / "riot_fetch.mjs"))
            self.assertNotIn(secret, " ".join(args))
            payload = json.loads(kwargs["input"])
            self.assertEqual(payload["token"], secret)
            self.assertEqual(payload["timeoutMs"], 12300)
            self.assertNotIn("RIOT_API_KEY", kwargs["env"])
            self.assertEqual(kwargs["timeout"], 17.3)
            self.assertTrue(kwargs["capture_output"])
            self.assertTrue(kwargs["text"])
            return completed

        with mock.patch.object(collector.shutil, "which", return_value="/usr/bin/node"), mock.patch.object(
            collector.subprocess, "run", side_effect=fake_run
        ), mock.patch.dict(os.environ, {"RIOT_API_KEY": "DO_NOT_INHERIT"}):
            response = collector.riot_fetch_transport(
                "https://la1.api.riotgames.com/lol/league/v4/entries/", secret, timeout_seconds=12.3
            )

        self.assertEqual(response, collector.FetchResponse(200, {"x-app-rate-limit": "20:1"}, '{"ok":true}'))

    def test_python_bridge_subprocess_timeout_is_safe(self):
        secret = "TEST_TIMEOUT_SECRET"
        with mock.patch.object(collector.shutil, "which", return_value="/usr/bin/node"), mock.patch.object(
            collector.subprocess, "run", side_effect=subprocess.TimeoutExpired(["node"], timeout=35)
        ):
            with self.assertRaises(TimeoutError) as raised:
                collector.riot_fetch_transport(
                    "https://la1.api.riotgames.com/lol/league/v4/entries/", secret, timeout_seconds=30
                )
        self.assertNotIn(secret, str(raised.exception))

    def test_node_bridge_redacts_body_allowlists_headers_and_rejects_other_hosts(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Node.js is required by the collector bridge")
        bridge = ROOT / "scripts" / "riot_fetch.mjs"
        secret = "TEST_BRIDGE_SECRET_SENTINEL"
        rgapi_like = "RGAPI-abcdefghijklmnopqrstuvwxyz1234567890"
        preload_source = r'''import { Buffer } from "node:buffer";
const mode = process.argv.at(-1);
globalThis.fetch = async (url, options) => {
  if (mode === "timeout") {
    throw Object.assign(new Error("secret must not escape"), { name: "TimeoutError" });
  }
  if (url.protocol !== "https:" || options.method !== "GET" || options.redirect !== "error" || !options.signal) {
    throw new Error("bridge request options were not constrained");
  }
  const token = options.headers["X-Riot-Token"];
  const body = JSON.stringify({ status: { message: `rejected ${token} and RGAPI-abcdefghijklmnopqrstuvwxyz1234567890` } });
  const bytes = Buffer.from(body, "utf8");
  return {
    status: 403,
    headers: { get(name) { return ({
      "content-type": "application/json",
      "server": "fixture-server",
      "x-app-rate-limit": "1:10",
      "x-app-rate-limit-count": "1:10",
      "set-cookie": `must-not-escape-${token}`
    })[name] ?? null; } },
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); }
  };
};
'''

        with tempfile.TemporaryDirectory() as tmp:
            preload = Path(tmp) / "mock_fetch.mjs"
            preload.write_text(preload_source, encoding="utf-8")

            def run_bridge(url: str, mode: str = "success"):
                payload = json.dumps({"url": url, "token": secret, "timeoutMs": 1234})
                return subprocess.run(
                    [node, "--import", str(preload), str(bridge), mode],
                    input=payload,
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                    env={"PATH": os.environ.get("PATH", ""), "LANG": "C"},
                )

            successful = run_bridge("https://la1.api.riotgames.com/lol/league/v4/entries/")
            self.assertEqual(successful.returncode, 0, successful.stderr)
            envelope = json.loads(successful.stdout)
            self.assertEqual(envelope["status"], 403)
            self.assertEqual(envelope["headers"]["x-app-rate-limit"], "1:10")
            self.assertEqual(envelope["headers"]["server"], "fixture-server")
            self.assertNotIn("set-cookie", envelope["headers"])
            self.assertNotIn(secret, successful.stdout + successful.stderr)
            self.assertNotIn(rgapi_like, successful.stdout + successful.stderr)
            safe_message = collector.safe_json_status_message(envelope["body"], secret)
            self.assertEqual(safe_message, "rejected [redacted] and [redacted]")

            timed_out = run_bridge("https://la1.api.riotgames.com/lol/league/v4/entries/", "timeout")
            self.assertEqual(timed_out.returncode, 1)
            self.assertEqual(json.loads(timed_out.stdout), {"ok": False, "error": {"kind": "timeout"}})
            self.assertNotIn(secret, timed_out.stdout + timed_out.stderr)

            rejected = run_bridge("https://attacker.invalid/lol/league/v4/entries/")
            self.assertEqual(rejected.returncode, 2)
            self.assertEqual(json.loads(rejected.stdout), {"ok": False, "error": {"kind": "input"}})
            self.assertNotIn(secret, rejected.stdout + rejected.stderr)

    def test_429_honors_retry_after_and_app_and_method_windows(self):
        clock = FakeClock()
        rate_headers = {
            "retry-after": "7",
            "x-app-rate-limit": "1:10",
            "x-app-rate-limit-count": "1:10",
            "x-method-rate-limit": "1:30",
            "x-method-rate-limit-count": "1:30",
        }
        responses = iter(
            [
                collector.FetchResponse(429, rate_headers, "{}"),
                collector.FetchResponse(200, {}, '{"ok":true}'),
            ]
        )
        transport = mock.Mock(side_effect=lambda _url, _token, _timeout: next(responses))
        with mock.patch.object(collector.time, "monotonic", clock.monotonic), mock.patch.object(
            collector.time, "sleep", clock.sleep
        ):
            client = collector.RateLimitedClient("TEST_ONLY_KEY", lambda _stats: None, transport=transport)
            self.assertEqual(client.get_json("https://la1.api.riotgames.com/lol/league/v4/entries/", "fixture"), {"ok": True})

        self.assertEqual(transport.call_count, 2)
        self.assertEqual(client.stats["httpAttempts"], 2)
        self.assertEqual(client.stats["retries"], 1)
        self.assertEqual(client.stats["byStatus"], {"429": 1, "200": 1})
        self.assertGreaterEqual(len(clock.sleeps), 2)
        self.assertEqual(clock.sleeps[0], 7.0)  # Retry-After is not shortened to backoff.
        self.assertAlmostEqual(clock.sleeps[1], 23.05, delta=0.1)  # max(app, method) window.
        self.assertGreaterEqual(clock.now, 30.0)

    def test_env_key_precedence_and_dotenv_values_are_literal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".env").write_text(
                'RIOT_API_KEY="dotenv value # stays inside quotes" # trailing comment\n',
                encoding="utf-8",
            )
            with mock.patch.dict("os.environ", {"RIOT_API_KEY": "  process-key  "}, clear=True):
                self.assertEqual(collector.load_api_key(root), ("process-key", "process environment"))
            with mock.patch.dict("os.environ", {}, clear=True):
                self.assertEqual(
                    collector.load_api_key(root),
                    ("dotenv value # stays inside quotes", ".env"),
                )

            literal = "$(touch must-not-run)"
            (root / ".env").write_text(f"RIOT_API_KEY='{literal}'\n", encoding="utf-8")
            with mock.patch.dict("os.environ", {}, clear=True):
                self.assertEqual(collector.load_api_key(root), (literal, ".env"))
            self.assertFalse((root / "must-not-run").exists())

    def test_authorization_stop_preserves_partial_state_without_logging_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "dataset"
            existing = collector.RankedCollector(output, "TEST_ONLY_SECRET_SENTINEL")
            detail = make_detail("MATCH_AUTH", "seed-puuid")
            existing.client.get_json = mock.Mock(return_value=detail)
            existing._process_match("MATCH_AUTH", make_seed())
            before_records = json.loads((output / "state.json").read_text(encoding="utf-8"))["records"]
            self.assertTrue(before_records)

            rate_limited_client_class = collector.RateLimitedClient
            def inject_mock_transport(api_key, on_stats):
                return rate_limited_client_class(
                    api_key,
                    on_stats,
                    transport=lambda _url, _token, _timeout: collector.FetchResponse(403, {}, "{}"),
                )

            stdout, stderr = io.StringIO(), io.StringIO()
            with mock.patch.object(
                collector,
                "load_api_key",
                return_value=("TEST_ONLY_SECRET_SENTINEL", "process environment"),
            ), mock.patch.object(collector, "RateLimitedClient", side_effect=inject_mock_transport), contextlib.redirect_stdout(
                stdout
            ), contextlib.redirect_stderr(stderr):
                exit_code = collector.main(["--resume", "--output-dir", str(output)])

            state = json.loads((output / "state.json").read_text(encoding="utf-8"))
            manifest = json.loads((output / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(exit_code, 3)
            self.assertEqual(state["status"], "partial")
            self.assertEqual(state["records"], before_records)
            self.assertIn("MATCH_AUTH", state["processedMatches"])
            self.assertEqual(manifest["status"], "partial")
            self.assertNotIn("TEST_ONLY_SECRET_SENTINEL", stdout.getvalue() + stderr.getvalue())

    def test_match_filters_remakes_and_legacy_millisecond_duration(self):
        detail = make_detail("MATCH_FILTER")
        valid, reason = collector.validate_match("MATCH_FILTER", detail)
        self.assertIsNone(reason)
        self.assertEqual(valid["durationSeconds"], 1800)

        queue_mismatch = json.loads(json.dumps(detail))
        queue_mismatch["info"]["queueId"] = 400
        self.assertEqual(collector.validate_match("MATCH_QUEUE", queue_mismatch)[1], "queue-mismatch")

        remake = json.loads(json.dumps(detail))
        remake["info"]["gameEndedInEarlySurrender"] = True
        self.assertEqual(collector.validate_match("MATCH_REMAKE", remake)[1], "early-surrender-remake")

        short = json.loads(json.dumps(detail))
        short["info"]["gameDuration"] = 899
        self.assertEqual(collector.validate_match("MATCH_SHORT", short)[1], "duration-under-900-seconds")
        boundary = json.loads(json.dumps(detail))
        boundary["info"]["gameDuration"] = 900
        self.assertEqual(collector.validate_match("MATCH_BOUNDARY", boundary)[0]["durationSeconds"], 900)

        old_payload = json.loads(json.dumps(detail))
        old_payload["info"].pop("gameEndTimestamp", None)
        old_payload["info"]["gameDuration"] = 1_800_000
        normalized, reason = collector.validate_match("MATCH_OLD", old_payload)
        self.assertIsNone(reason)
        self.assertEqual(normalized["durationSeconds"], 1800)
        self.assertEqual(normalized["durationSource"], "gameDuration-milliseconds-converted")

        malformed_long = json.loads(json.dumps(detail))
        malformed_long["info"]["gameDuration"] = 90_000_000
        self.assertEqual(collector.validate_match("MATCH_LONG", malformed_long)[1], "malformed-duration")

    def test_record_role_source_metrics_provenance_and_unavailable_timeline_metric(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "dataset"
            instance = collector.RankedCollector(output, "TEST_ONLY_KEY")
            seed = make_seed()
            detail = make_detail("MATCH_METRICS", bad_role=True)
            instance.client.get_json = mock.Mock(return_value=detail)
            instance._process_match("MATCH_METRICS", seed)

            rows = instance.state["records"]
            self.assertEqual(len(rows), 9)  # Unknown teamPosition is excluded, not guessed.
            row = next(item for item in rows if item["puuid"] == "seed-puuid")
            self.assertEqual(row["role"], "TOP")
            self.assertEqual(row["rankLabelMethod"], "seed-account-tier")
            self.assertEqual(row["seedTier"], "BRONZE")
            self.assertEqual(row["seedDivision"], "II")
            self.assertEqual(row["seedPuuid"], "seed-puuid")
            self.assertEqual(row["seedSnapshot"]["tier"], "BRONZE")
            self.assertEqual(row["rawReference"], "cache/match_details/MATCH_METRICS.json")
            self.assertTrue((output / row["rawReference"]).is_file())
            self.assertEqual(row["derivedMetrics"]["csPerMinute"], 4.0)
            self.assertEqual(row["derivedMetrics"]["visionPerMinute"], 1.0)
            self.assertEqual(row["derivedMetrics"]["goldPerMinute"], 200.0)
            self.assertEqual(row["derivedMetrics"]["kda"], 2.0)
            self.assertEqual(row["derivedMetrics"]["killParticipation"], 0.8)
            self.assertIsNone(row["deathsBefore10"])
            self.assertFalse(row["metricAvailability"]["deathsBefore10"])

    def test_duplicate_match_is_idempotent_on_resume_and_cannot_cross_tiers(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "dataset"
            first = collector.RankedCollector(output, "TEST_ONLY_KEY")
            seed = make_seed()
            detail = make_detail("MATCH_DUPLICATE", seed["puuid"])
            first.client.get_json = mock.Mock(return_value=detail)
            with mock.patch.object(first, "_match_ids", return_value=["MATCH_DUPLICATE", "MATCH_DUPLICATE"]):
                first._process_seed_to(seed, 2)
            initial_rows = json.loads(json.dumps(first.state["records"]))
            self.assertEqual(len(initial_rows), 10)
            self.assertEqual(first.state["candidateProgress"][seed["key"]], 2)
            self.assertEqual(set(first.state["processedMatches"]), {"MATCH_DUPLICATE"})

            second_tier_seed = make_seed("SILVER", seed["puuid"])
            first._process_match("MATCH_DUPLICATE", second_tier_seed)
            self.assertEqual(first.state["processedMatches"]["MATCH_DUPLICATE"]["tier"], "BRONZE")
            self.assertEqual(len(first.state["records"]), len(initial_rows))

            resumed = collector.RankedCollector(output, "TEST_ONLY_KEY")
            resumed.client.get_json = mock.Mock(side_effect=AssertionError("resume made an unnecessary request"))
            with mock.patch.object(resumed, "_match_ids", side_effect=AssertionError("completed seed refetched")):
                resumed._process_seed_to(seed, 2)
            self.assertEqual(resumed.state["records"], initial_rows)
            self.assertEqual(resumed.client.get_json.call_count, 0)

    def test_seed_page_persistence_batches_all_entries_into_one_checkpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            instance = collector.RankedCollector(Path(tmp) / "dataset", "TEST_ONLY_KEY")
            page_entries = {
                division: [
                    {
                        "puuid": f"{division}-seed-{index}",
                        "tier": "BRONZE",
                        "rank": division,
                        "leaguePoints": index,
                        "wins": 10,
                        "losses": 10,
                    }
                    for index in range(205)
                ]
                for division in collector.DIVISIONS
            }

            with mock.patch.object(instance, "_save_state_and_manifest", wraps=instance._save_state_and_manifest) as save:
                seeds = instance._interleave_seed_pages("BRONZE", 3, page_entries)

            self.assertEqual(len(seeds), 410)
            self.assertEqual(len(instance.state["seeds"]["BRONZE"]), 410)
            self.assertEqual(save.call_count, 1)
            self.assertEqual(len(instance.state["records"]), 0)

    def test_cached_seed_pages_replay_after_restart_without_duplicate_seeds(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "dataset"
            entries = {
                division: [
                    {
                        "puuid": f"{division}-resume-{index}",
                        "tier": "SILVER",
                        "rank": division,
                        "leaguePoints": 50 + index,
                        "wins": 12,
                        "losses": 12,
                    }
                    for index in range(2)
                ]
                for division in collector.DIVISIONS
            }

            initial = collector.RankedCollector(output, "TEST_ONLY_KEY")
            initial.client.get_json = mock.Mock(side_effect=[entries["II"], entries["III"]])
            cached_pages = {
                division: initial._league_page("SILVER", division, 1)
                for division in collector.DIVISIONS
            }
            self.assertEqual(initial.client.get_json.call_count, 2)
            self.assertEqual(initial.state["seeds"], {})  # interruption before the page's seed checkpoint

            resumed = collector.RankedCollector(output, "TEST_ONLY_KEY")
            resumed.client.get_json = mock.Mock(side_effect=AssertionError("cached page replay fetched Riot data"))
            cached_pages = {
                division: resumed._league_page("SILVER", division, 1)
                for division in collector.DIVISIONS
            }
            with mock.patch.object(resumed, "_save_state_and_manifest", wraps=resumed._save_state_and_manifest) as save:
                first_replay = resumed._interleave_seed_pages("SILVER", 1, cached_pages)
            self.assertEqual(save.call_count, 1)
            self.assertEqual(len(first_replay), 4)
            self.assertEqual(len(resumed.state["seeds"]["SILVER"]), 4)
            self.assertEqual(resumed.client.get_json.call_count, 0)

            resumed_again = collector.RankedCollector(output, "TEST_ONLY_KEY")
            resumed_again.client.get_json = mock.Mock(side_effect=AssertionError("second replay fetched Riot data"))
            cached_pages_again = {
                division: resumed_again._league_page("SILVER", division, 1)
                for division in collector.DIVISIONS
            }
            with mock.patch.object(
                resumed_again,
                "_save_state_and_manifest",
                wraps=resumed_again._save_state_and_manifest,
            ) as save_again:
                second_replay = resumed_again._interleave_seed_pages("SILVER", 1, cached_pages_again)
            self.assertEqual(save_again.call_count, 1)
            self.assertEqual([seed["key"] for seed in second_replay], [seed["key"] for seed in first_replay])
            self.assertEqual(len(resumed_again.state["seeds"]["SILVER"]), 4)
            self.assertEqual(resumed_again.client.get_json.call_count, 0)

    def test_player_appearance_cap_is_per_tier_and_does_not_reject_other_players(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "dataset"
            instance = collector.RankedCollector(output, "TEST_ONLY_KEY")
            seed = make_seed()
            details = {f"MATCH_CAP_{index}": make_detail(f"MATCH_CAP_{index}", seed["puuid"]) for index in range(6)}
            instance.client.get_json = mock.Mock(side_effect=lambda _url, endpoint: details[endpoint.split(":")[-1]])
            for match_id, detail in details.items():
                instance.client.get_json = mock.Mock(return_value=detail)
                instance._process_match(match_id, seed)

            seed_rows = [row for row in instance.state["records"] if row["puuid"] == seed["puuid"]]
            self.assertEqual(len(seed_rows), collector.MAX_APPEARANCES_PER_PLAYER_PER_TIER)
            self.assertEqual(len(instance.state["processedMatches"]), 6)
            non_seed_rows = [row for row in instance.state["records"] if row["puuid"] != seed["puuid"]]
            self.assertGreater(len(non_seed_rows), len(seed_rows))


if __name__ == "__main__":
    unittest.main()
