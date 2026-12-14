#!/usr/bin/env python3
"""Collect a resumable, role-balanced Riot ranked reference dataset.

The collector uses Python's standard library and a small Node fetch bridge.
Riot API credentials are read from RIOT_API_KEY or parsed as a literal value
from the project-root .env file; the file is never sourced or evaluated.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import math
import os
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
from collections import Counter, defaultdict, deque
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Callable


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / "output" / "ranked-reference"
TIERS = ("BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND")
DIVISIONS = ("II", "III")
ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
ROLE_MAP = {role: role for role in ROLES}
QUEUE_ID = 420
TARGET_PER_CATEGORY = 50
INITIAL_CANDIDATES_PER_SEED = 3
MAX_CANDIDATES_PER_SEED = 100
MAX_APPEARANCES_PER_PLAYER_PER_TIER = 5
MIN_DURATION_SECONDS = 900
REQUEST_SPACING_SECONDS = 1.25
MAX_RETRIES = 5
SCHEMA_VERSION = 1
METRIC_KEYS = (
    "csPerMinute",
    "visionPerMinute",
    "goldPerMinute",
    "kda",
    "killParticipation",
)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def atomic_write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, path)
    except BaseException:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, path)
    except BaseException:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


def build_expanded_training_summary(output_dir: Path) -> None:
    """Upgrade the finalized local dataset summary and backend artifact offline."""
    helper_path = ROOT / "scripts" / "training_metrics.py"
    spec = importlib.util.spec_from_file_location("ranked_training_metrics_builder", helper_path)
    if spec is None or spec.loader is None:
        raise CollectorError("Could not load the offline training benchmark builder.")
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    benchmark_path = (
        helper.DEFAULT_BENCHMARK
        if output_dir.resolve() == DEFAULT_OUTPUT.resolve()
        else None
    )
    try:
        helper.build_training_artifacts(
            output_dir,
            benchmark_path=benchmark_path,
            require_complete=True,
        )
    except helper.TrainingMetricError as exc:
        raise CollectorError(f"Could not build finalized training benchmarks: {exc}") from exc


def _literal_dotenv_value(raw: str) -> str | None:
    """Parse one dotenv value without expanding or executing shell syntax."""
    value = raw.strip()
    if not value:
        return ""
    if value[0] in ("'", '"'):
        try:
            tokens = shlex.split(value, comments=True, posix=True)
        except ValueError:
            return None
        if len(tokens) != 1:
            return None
        return tokens[0]
    # dotenv comments begin at an unquoted #; Riot keys do not contain #.
    return value.split("#", 1)[0].strip()


def load_api_key(project_root: Path) -> tuple[str | None, str | None]:
    env_key = os.environ.get("RIOT_API_KEY", "").strip()
    if env_key:
        return env_key, "process environment"
    env_path = project_root / ".env"
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None, None
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export "):
            stripped = stripped[7:].lstrip()
        key, separator, raw_value = stripped.partition("=")
        if separator and key.strip() == "RIOT_API_KEY":
            parsed = _literal_dotenv_value(raw_value)
            if parsed:
                return parsed, ".env"
            return None, None
    return None, None


@dataclass(frozen=True)
class FetchResponse:
    status: int
    headers: dict[str, str]
    body: str


def riot_fetch_transport(url: str, api_key: str, timeout_seconds: float = 30) -> FetchResponse:
    """Call the bounded Node global-fetch bridge with secret input on stdin only."""
    bridge_path = ROOT / "scripts" / "riot_fetch.mjs"
    node_binary = shutil.which("node")
    if not node_binary:
        raise CollectorError("Node.js is required for the configured Riot HTTP transport.")
    payload = json.dumps({
        "url": url,
        "token": api_key,
        "timeoutMs": min(30000, max(1000, int(timeout_seconds * 1000))),
    }, separators=(",", ":"))
    child_env = {name: value for name, value in os.environ.items() if name != "RIOT_API_KEY"}
    try:
        completed = subprocess.run(
            [node_binary, str(bridge_path)],
            input=payload,
            env=child_env,
            text=True,
            capture_output=True,
            timeout=timeout_seconds + 5,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise TimeoutError("Riot fetch bridge timed out.") from exc
    except OSError as exc:
        raise CollectorError("Could not start the Riot fetch bridge.") from exc
    try:
        envelope = json.loads(completed.stdout)
    except (json.JSONDecodeError, TypeError) as exc:
        raise CollectorError("Riot fetch bridge returned an invalid response envelope.") from exc
    if not isinstance(envelope, dict):
        raise CollectorError("Riot fetch bridge returned an invalid response envelope.")
    if envelope.get("ok") is not True:
        error = envelope.get("error", {})
        kind = error.get("kind") if isinstance(error, dict) else None
        if kind == "timeout":
            raise TimeoutError("Riot fetch bridge timed out.")
        if kind == "network":
            raise urllib.error.URLError("Riot fetch bridge network failure.")
        raise CollectorError("Riot fetch bridge rejected the request or failed safely.")
    status = envelope.get("status")
    headers = envelope.get("headers")
    body = envelope.get("body")
    if (
        not isinstance(status, int)
        or isinstance(status, bool)
        or not isinstance(headers, dict)
        or not isinstance(body, str)
    ):
        raise CollectorError("Riot fetch bridge returned an invalid response envelope.")
    normalized_headers = {
        str(name).lower(): str(value)
        for name, value in headers.items()
        if isinstance(name, str) and isinstance(value, (str, int, float))
    }
    return FetchResponse(status=status, headers=normalized_headers, body=body)


def safe_json_status_message(body: str, api_key: str) -> str | None:
    """Extract only a short JSON error message; never return HTML or raw bodies."""
    try:
        data = json.loads(body)
    except (TypeError, json.JSONDecodeError):
        return None
    candidates: list[str] = []
    if isinstance(data, dict):
        status = data.get("status")
        if isinstance(status, dict) and isinstance(status.get("message"), str):
            candidates.append(status["message"])
        for field in ("message", "error", "detail"):
            if isinstance(data.get(field), str):
                candidates.append(data[field])
    if not candidates:
        return None
    message = candidates[0]
    if api_key:
        message = message.replace(api_key, "[redacted]")
    message = re.sub(r"(?i)RGAPI-[A-Za-z0-9-]+", "[redacted]", message)
    message = " ".join("".join(ch if ch.isprintable() else " " for ch in message).split())
    if not message or re.search(r"<[^>]*>", message):
        return None
    return message[:240]


class CollectorError(Exception):
    pass


class AuthorizationError(CollectorError):
    def __init__(self, status: int, safe_message: str | None = None):
        suffix = f": {safe_message}" if safe_message else ""
        super().__init__(f"Riot API rejected the request with HTTP {status}{suffix}.")
        self.status = status
        self.safe_message = safe_message


class APIError(CollectorError):
    def __init__(self, status: int, endpoint: str, safe_message: str | None = None):
        suffix = f": {safe_message}" if safe_message else ""
        super().__init__(f"Riot API returned HTTP {status} for {endpoint}{suffix}.")
        self.status = status
        self.endpoint = endpoint


class RateLimitedClient:
    """Synchronous Riot GET client with conservative pacing and retries."""

    def __init__(
        self,
        api_key: str,
        on_stats: Callable[[dict[str, Any]], None],
        transport: Callable[[str, str, float], FetchResponse] = riot_fetch_transport,
    ):
        self.api_key = api_key
        self.on_stats = on_stats
        self.transport = transport
        self.last_request_at: float | None = None
        self.rate_limits: dict[str, list[tuple[int, float]]] = {}
        self.window_requests: dict[tuple[str, float], deque[float]] = defaultdict(deque)
        self.external_limit_until: dict[tuple[str, float], float] = {}
        self.stats: dict[str, Any] = {
            "httpAttempts": 0,
            "successfulResponses": 0,
            "retries": 0,
            "byEndpoint": {},
            "byStatus": {},
            "throttleSleepSeconds": 0.0,
            "lastRequestAt": None,
        }

    def _sleep(self, seconds: float) -> None:
        if seconds <= 0:
            return
        start = time.monotonic()
        time.sleep(seconds)
        self.stats["throttleSleepSeconds"] = round(
            float(self.stats["throttleSleepSeconds"]) + (time.monotonic() - start), 3
        )

    @staticmethod
    def _parse_limit_header(raw: str | None) -> list[tuple[int, float]]:
        parsed: list[tuple[int, float]] = []
        if not raw:
            return parsed
        for item in raw.split(","):
            try:
                count_text, seconds_text = item.strip().split(":", 1)
                count, seconds = int(count_text), float(seconds_text)
                if count > 0 and seconds > 0:
                    parsed.append((count, seconds))
            except (ValueError, TypeError):
                continue
        return parsed

    def _wait_for_limits(self) -> None:
        now = time.monotonic()
        waits = [0.0]
        if self.last_request_at is not None:
            waits.append(REQUEST_SPACING_SECONDS - (now - self.last_request_at))
        for scope, limits in self.rate_limits.items():
            for max_calls, window in limits:
                bucket = self.window_requests[(scope, window)]
                while bucket and now - bucket[0] >= window:
                    bucket.popleft()
                waits.append(self.external_limit_until.get((scope, window), now) - now)
                if len(bucket) >= max_calls:
                    waits.append(window - (now - bucket[0]) + 0.05)
        self._sleep(max(waits))

    def _record_rate_headers(self, headers: Any, request_time: float) -> None:
        for scope, limit_name, count_name in (
            ("app", "X-App-Rate-Limit", "X-App-Rate-Limit-Count"),
            ("method", "X-Method-Rate-Limit", "X-Method-Rate-Limit-Count"),
        ):
            limits = self._parse_limit_header(headers.get(limit_name.lower()) or headers.get(limit_name))
            if limits:
                self.rate_limits[scope] = limits
            counts = self._parse_limit_header(headers.get(count_name.lower()) or headers.get(count_name))
            if counts:
                for (limit, window), (count, _count_window) in zip(self.rate_limits.get(scope, []), counts):
                    if count >= limit:
                        # Counts can include calls made before this process. The
                        # response has no reset time, so wait one full window.
                        self.external_limit_until[(scope, window)] = max(
                            self.external_limit_until.get((scope, window), 0.0),
                            request_time + window,
                        )
            for _limit, window in self.rate_limits.get(scope, []):
                self.window_requests[(scope, window)].append(request_time)

    def _record_local_request(self, request_time: float) -> None:
        for scope, limits in self.rate_limits.items():
            for _limit, window in limits:
                self.window_requests[(scope, window)].append(request_time)

    def _record_attempt(self, endpoint: str, status: int | str) -> None:
        self.stats["httpAttempts"] += 1
        by_endpoint = self.stats["byEndpoint"].setdefault(endpoint, {"attempts": 0, "successes": 0})
        by_endpoint["attempts"] += 1
        key = str(status)
        self.stats["byStatus"][key] = self.stats["byStatus"].get(key, 0) + 1
        if status == 200:
            self.stats["successfulResponses"] += 1
            by_endpoint["successes"] += 1
        self.stats["lastRequestAt"] = utc_now()
        self.on_stats(deepcopy(self.stats))

    def get_json(self, url: str, endpoint: str) -> Any:
        for attempt in range(MAX_RETRIES + 1):
            self._wait_for_limits()
            request_time = time.monotonic()
            try:
                response = self.transport(url, self.api_key, 30)
                self.last_request_at = request_time
                self._record_rate_headers(response.headers, request_time)
                self._record_attempt(endpoint, response.status)
                if response.status in (401, 403):
                    safe_message = safe_json_status_message(response.body, self.api_key)
                    raise AuthorizationError(response.status, safe_message) from None
                if response.status == 429 and attempt < MAX_RETRIES:
                    retry_after = response.headers.get("retry-after")
                    wait_seconds = parse_retry_after(retry_after)
                    self.stats["retries"] += 1
                    self.on_stats(deepcopy(self.stats))
                    self._sleep(max(wait_seconds, min(60.0, 2.0**attempt)))
                    continue
                if response.status in (500, 502, 503, 504) and attempt < MAX_RETRIES:
                    self.stats["retries"] += 1
                    self.on_stats(deepcopy(self.stats))
                    self._sleep(min(30.0, 1.0 * (2**attempt)))
                    continue
                if response.status != 200:
                    safe_message = safe_json_status_message(response.body, self.api_key)
                    raise APIError(response.status, endpoint, safe_message) from None
                try:
                    return json.loads(response.body)
                except json.JSONDecodeError as exc:
                    raise CollectorError(f"Riot API returned invalid JSON for {endpoint}.") from exc
            except (TimeoutError, urllib.error.URLError) as exc:
                self.last_request_at = request_time
                self._record_local_request(request_time)
                self._record_attempt(endpoint, "network-error")
                if attempt < MAX_RETRIES:
                    self.stats["retries"] += 1
                    self.on_stats(deepcopy(self.stats))
                    self._sleep(min(30.0, 1.0 * (2**attempt)))
                    continue
                raise CollectorError(f"Riot API request failed for {endpoint} after bounded retries.") from None
        raise CollectorError(f"Riot API request failed for {endpoint} after bounded retries.")


def parse_retry_after(value: str | None) -> float:
    if not value:
        return 0.0
    try:
        return max(0.0, float(value))
    except ValueError:
        try:
            retry_at = parsedate_to_datetime(value)
            if retry_at.tzinfo is None:
                retry_at = retry_at.replace(tzinfo=timezone.utc)
            return max(0.0, (retry_at - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return 0.0


def sha256_short(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def contract() -> dict[str, Any]:
    return {
        "schemaVersion": SCHEMA_VERSION,
        "tiers": list(TIERS),
        "roles": list(ROLES),
        "queueId": QUEUE_ID,
        "divisions": list(DIVISIONS),
        "targetPerCategory": TARGET_PER_CATEGORY,
        "initialCandidatesPerSeed": INITIAL_CANDIDATES_PER_SEED,
        "maxCandidatesPerSeed": MAX_CANDIDATES_PER_SEED,
        "maxAppearancesPerPlayerPerTier": MAX_APPEARANCES_PER_PLAYER_PER_TIER,
        "minimumDurationSeconds": MIN_DURATION_SECONDS,
        "rankLabelMethod": "seed-account-tier",
        "roleSource": "teamPosition",
        "matchRouting": "americas",
        "leagueRouting": "la1",
        "matchFilters": ["queueId=420", "durationSeconds>=900", "gameEndedInEarlySurrender!=true"],
    }


def initialize_state(output_dir: Path) -> dict[str, Any]:
    state_path = output_dir / "state.json"
    expected_contract = contract()
    if state_path.exists():
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise CollectorError("Existing state.json is unreadable; preserving it without overwrite.") from exc
        if state.get("contract") != expected_contract:
            raise CollectorError("Existing dataset contract is incompatible; choose a new output directory.")
        if not isinstance(state.get("records"), list) or not isinstance(state.get("processedMatches"), dict):
            raise CollectorError("Existing dataset state has an unsupported structure; preserving it.")
        return state

    if output_dir.exists():
        existing = [path.name for path in output_dir.iterdir() if path.name != "README.md"]
        if existing:
            raise CollectorError(
                "Output directory already contains files without a compatible state.json; "
                "choose a new output directory to avoid overwriting the dataset."
            )
    created = utc_now()
    return {
        "schemaVersion": SCHEMA_VERSION,
        "contract": expected_contract,
        "createdAt": created,
        "updatedAt": created,
        "status": "partial",
        "seedSource": "LeagueV4 RANKED_SOLO_5x5 entries, divisions II and III",
        "seeds": {},
        "seedPages": {},
        "candidateProgress": {},
        "processedMatches": {},
        "records": [],
        "requestStats": {
            "httpAttempts": 0,
            "successfulResponses": 0,
            "retries": 0,
            "byEndpoint": {},
            "byStatus": {},
            "throttleSleepSeconds": 0.0,
            "lastRequestAt": None,
        },
        "tierCompletedAt": {},
    }


def is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def safe_div(numerator: Any, denominator: Any) -> float | None:
    if not is_number(numerator) or not is_number(denominator) or denominator == 0:
        return None
    return round(float(numerator) / float(denominator), 6)


def normalized_duration(match_info: dict[str, Any]) -> tuple[int | None, str | None]:
    raw = match_info.get("gameDuration")
    if not is_number(raw) or raw <= 0:
        return None, None
    duration = float(raw)
    source = "gameDuration-seconds"
    if not match_info.get("gameEndTimestamp") and duration > 24 * 60 * 60:
        # Historical Match-V5 payloads without gameEndTimestamp sometimes store ms.
        converted = duration / 1000.0
        if 0 < converted <= 24 * 60 * 60:
            duration = converted
            source = "gameDuration-milliseconds-converted"
        else:
            return None, None
    elif duration > 24 * 60 * 60:
        return None, None
    return int(duration), source


def validate_match(match_id: str, detail: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(detail, dict) or not isinstance(detail.get("info"), dict):
        return None, "malformed-match-detail"
    info = detail["info"]
    if info.get("queueId") != QUEUE_ID:
        return None, "queue-mismatch"
    if info.get("gameEndedInEarlySurrender") is True:
        return None, "early-surrender-remake"
    duration, duration_source = normalized_duration(info)
    if duration is None:
        return None, "malformed-duration"
    if duration < MIN_DURATION_SECONDS:
        return None, "duration-under-900-seconds"
    participants = info.get("participants")
    if not isinstance(participants, list) or not participants:
        return None, "malformed-participants-list"
    return {
        "matchId": match_id,
        "info": info,
        "durationSeconds": duration,
        "durationSource": duration_source,
    }, None


def participant_identity(participant: Any) -> tuple[str | None, int | None]:
    if not isinstance(participant, dict):
        return None, None
    puuid = participant.get("puuid")
    participant_id = participant.get("participantId")
    if not isinstance(puuid, str) or not puuid.strip():
        return None, None
    if not isinstance(participant_id, int) or isinstance(participant_id, bool) or participant_id <= 0:
        return None, None
    return puuid, participant_id


def make_record(
    match: dict[str, Any],
    participant: dict[str, Any],
    seed: dict[str, Any],
    team_kills: dict[int, int],
) -> dict[str, Any] | None:
    puuid, participant_id = participant_identity(participant)
    role_value = participant.get("teamPosition")
    role = ROLE_MAP.get(role_value.strip().upper()) if isinstance(role_value, str) else None
    team_id = participant.get("teamId")
    champion = participant.get("championName")
    if (
        not puuid
        or participant_id is None
        or role is None
        or not isinstance(team_id, int)
        or isinstance(team_id, bool)
        or team_id not in team_kills
        or not isinstance(champion, str)
        or not champion.strip()
    ):
        return None

    info = match["info"]
    minutes = match["durationSeconds"] / 60.0
    minions = participant.get("totalMinionsKilled")
    neutral_minions = participant.get("neutralMinionsKilled")
    cs = (minions + neutral_minions) if is_number(minions) and is_number(neutral_minions) else None
    kills, deaths, assists = (participant.get(key) for key in ("kills", "deaths", "assists"))
    kda = safe_div(float(kills) + float(assists), max(1.0, float(deaths))) if all(
        is_number(value) for value in (kills, deaths, assists)
    ) else None
    team_total_kills = team_kills.get(team_id)
    kp = safe_div(float(kills) + float(assists), team_total_kills) if is_number(kills) and is_number(assists) else None
    creation = info.get("gameCreation")
    match_date = None
    if is_number(creation) and creation > 0:
        try:
            match_date = datetime.fromtimestamp(float(creation) / 1000.0, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            match_date = None
    version = info.get("gameVersion")
    patch = None
    if isinstance(version, str) and version:
        patch_parts = version.split(".")
        patch = ".".join(patch_parts[:2]) if len(patch_parts) >= 2 else version
    raw_metrics = {
        "csPerMinute": safe_div(cs, minutes),
        "visionPerMinute": safe_div(participant.get("visionScore"), minutes),
        "goldPerMinute": safe_div(participant.get("goldEarned"), minutes),
        "kda": kda,
        "killParticipation": kp,
    }
    record_id = f"{match['matchId']}:{participant_id}"
    seed_snapshot = deepcopy(seed.get("snapshot", {}))
    return {
        "recordId": record_id,
        "matchId": match["matchId"],
        "participantId": participant_id,
        "puuid": puuid,
        "tier": seed["tier"],
        "role": role,
        "rankLabelMethod": "seed-account-tier",
        "seedTier": seed["tier"],
        "seedDivision": seed["division"],
        "seedPuuid": seed["puuid"],
        "seedFetchedAt": seed["fetchedAt"],
        "seedProvenance": seed["provenance"],
        "seedSnapshot": seed_snapshot,
        "queueId": QUEUE_ID,
        "patch": patch,
        "gameVersion": version,
        "matchDate": match_date,
        "gameCreation": creation,
        "durationSeconds": match["durationSeconds"],
        "durationSource": match["durationSource"],
        "champion": champion,
        "teamId": team_id,
        "win": participant.get("win") if isinstance(participant.get("win"), bool) else None,
        "rawReference": f"cache/match_details/{match['matchId']}.json",
        "participantStats": deepcopy(participant),
        "derivedMetrics": raw_metrics,
        "metricAvailability": {
            "csPerMinute": raw_metrics["csPerMinute"] is not None,
            "visionPerMinute": raw_metrics["visionPerMinute"] is not None,
            "goldPerMinute": raw_metrics["goldPerMinute"] is not None,
            "kda": raw_metrics["kda"] is not None,
            "killParticipation": raw_metrics["killParticipation"] is not None,
            "deathsBefore10": False,
        },
        "deathsBefore10": None,
    }


class RankedCollector:
    def __init__(self, output_dir: Path, api_key: str):
        self.output_dir = output_dir
        self.state_path = output_dir / "state.json"
        self.manifest_path = output_dir / "manifest.json"
        self.state = initialize_state(output_dir)
        self.client = RateLimitedClient(api_key, self._on_request_stats)
        # The persisted state is authoritative for prior calls; current-run calls
        # are merged at each response so an interrupted run retains its counters.
        self.client.stats = deepcopy(self.state.get("requestStats", self.client.stats))
        self.started_at = utc_now()
        self.started_monotonic = time.monotonic()
        self.state["lastRunStartedAt"] = self.started_at
        self.state["lastRunFinishedAt"] = None
        self._write_artifacts()

    def _on_request_stats(self, stats: dict[str, Any]) -> None:
        self.state["requestStats"] = stats
        self._save_state_and_manifest()

    def _save_state_and_manifest(self) -> None:
        self.state["updatedAt"] = utc_now()
        counts = self._counts()
        complete = all(counts[tier][role] >= TARGET_PER_CATEGORY for tier in TIERS for role in ROLES)
        self.state["status"] = "complete" if complete else "partial"
        atomic_write_json(self.state_path, self.state)
        atomic_write_json(self.manifest_path, self._manifest(counts, complete))

    def _counts(self) -> dict[str, dict[str, int]]:
        counts = {tier: {role: 0 for role in ROLES} for tier in TIERS}
        for row in self.state.get("records", []):
            tier, role = row.get("tier"), row.get("role")
            if tier in counts and role in counts[tier]:
                counts[tier][role] += 1
        return counts

    def _manifest(self, counts: dict[str, dict[str, int]], complete: bool) -> dict[str, Any]:
        per_tier = {tier: sum(counts[tier].values()) for tier in TIERS}
        return {
            "schemaVersion": SCHEMA_VERSION,
            "status": "complete" if complete else "partial",
            "createdAt": self.state.get("createdAt"),
            "updatedAt": self.state.get("updatedAt"),
            "lastRunStartedAt": self.state.get("lastRunStartedAt", self.started_at),
            "lastRunFinishedAt": self.state.get("lastRunFinishedAt"),
            "lastRunElapsedSeconds": round(time.monotonic() - self.started_monotonic, 3),
            "lastRequestAt": self.state.get("requestStats", {}).get("lastRequestAt"),
            "regionRouting": {"leagueV4": "la1", "matchV5": "americas"},
            "selectionFilters": {
                "tiers": list(TIERS),
                "seedDivisions": list(DIVISIONS),
                "queueId": QUEUE_ID,
                "roleField": "teamPosition",
                "minimumDurationSeconds": MIN_DURATION_SECONDS,
                "excludeEarlySurrenderRemakes": True,
                "candidateMatchIdsInitiallyPerSeed": INITIAL_CANDIDATES_PER_SEED,
                "maximumCandidatesPerSeed": MAX_CANDIDATES_PER_SEED,
                "maximumAcceptedAppearancesPerPlayerPerTier": MAX_APPEARANCES_PER_PLAYER_PER_TIER,
                "crossTierMatchReuse": "forbidden; first tier to inspect a match owns its assignment",
            },
            "labeling": {
                "rankLabelMethod": "seed-account-tier",
                "caveat": "Every participant in an accepted match inherits the seed account tier; participant ranks were not looked up.",
                "seedDivisionDateAndProvenanceIncluded": True,
            },
            "metricCaveats": {
                "deathsBefore10": "Unavailable; match timelines were not requested and stored as null.",
                "killParticipation": "Derived from participant kills and assists divided by team participant kills when available.",
            },
            "counts": {
                "totalRecords": len(self.state.get("records", [])),
                "uniqueMatches": len(self.state.get("processedMatches", {})),
                "uniqueParticipants": len({row.get("puuid") for row in self.state.get("records", [])}),
                "byTier": per_tier,
                "byTierAndRole": counts,
            },
            "requestStats": self.state.get("requestStats", {}),
            "resumeCommand": "python3 scripts/collect_ranked_reference.py --resume",
            "artifacts": {
                "summary": "summary.json",
                "state": "state.json",
                "matchDetailCache": "cache/match_details/{matchId}.json",
                "records": "records/{TIER}/{ROLE}.json and .csv",
            },
        }

    def _write_artifacts(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        grouped: dict[tuple[str, str], list[dict[str, Any]]] = {
            (tier, role): [] for tier in TIERS for role in ROLES
        }
        for row in self.state.get("records", []):
            key = (row.get("tier"), row.get("role"))
            if key in grouped:
                grouped[key].append(row)
        for (tier, role), rows in grouped.items():
            base = self.output_dir / "records" / tier / role
            atomic_write_json(base.with_suffix(".json"), rows)
            csv_path = base.with_suffix(".csv")
            headers = [
                "recordId", "matchId", "participantId", "puuid", "tier", "role",
                "rankLabelMethod", "seedTier", "seedDivision", "seedPuuid", "seedFetchedAt",
                "seedProvenance", "seedSnapshot", "queueId", "patch", "gameVersion",
                "matchDate", "gameCreation", "durationSeconds", "durationSource", "champion",
                "teamId", "win", "derivedMetrics", "metricAvailability", "deathsBefore10", "rawReference",
                "participantStats",
            ]
            from io import StringIO

            buffer = StringIO(newline="")
            writer = csv.DictWriter(buffer, fieldnames=headers, extrasaction="ignore")
            writer.writeheader()
            for row in rows:
                writer.writerow({
                    **row,
                    "seedSnapshot": json.dumps(row.get("seedSnapshot", {}), ensure_ascii=False, separators=(",", ":")),
                    "derivedMetrics": json.dumps(row.get("derivedMetrics", {}), separators=(",", ":")),
                    "metricAvailability": json.dumps(row.get("metricAvailability", {}), separators=(",", ":")),
                    "participantStats": json.dumps(row.get("participantStats", {}), ensure_ascii=False, separators=(",", ":")),
                })
            atomic_write_text(csv_path, buffer.getvalue())
        counts = self._counts()
        complete = all(counts[tier][role] >= TARGET_PER_CATEGORY for tier in TIERS for role in ROLES)
        summary_path = self.output_dir / "summary.json"
        if complete:
            # Completed datasets use the versioned offline builder. This path
            # also runs when --resume opens an already-complete dataset, so the
            # collector cannot replace the expanded summary with the old shape.
            build_expanded_training_summary(self.output_dir)
        else:
            # If a formerly complete summary exists while source state is
            # incomplete, retain that published summary rather than silently
            # downgrading its contract. The new data will be summarized once
            # the collector completes all cells again.
            existing_summary: dict[str, Any] = {}
            try:
                parsed_summary = json.loads(summary_path.read_text(encoding="utf-8"))
                if isinstance(parsed_summary, dict):
                    existing_summary = parsed_summary
            except (OSError, json.JSONDecodeError):
                pass
            existing_schema_version = existing_summary.get("schemaVersion", 0)
            if not is_number(existing_schema_version):
                existing_schema_version = 0
            if existing_schema_version < 2:
                summary: dict[str, Any] = {
                    "schemaVersion": SCHEMA_VERSION,
                    "generatedAt": utc_now(),
                    "targetPerCategory": TARGET_PER_CATEGORY,
                    "metrics": list(METRIC_KEYS),
                    "overall": {
                        "recordCount": len(self.state.get("records", [])),
                        "matchCount": len(self.state.get("processedMatches", {})),
                        "uniqueParticipantCount": len({row.get("puuid") for row in self.state.get("records", [])}),
                        "complete": False,
                    },
                    "categories": {},
                }
                for tier in TIERS:
                    summary["categories"][tier] = {}
                    for role in ROLES:
                        rows = grouped[(tier, role)]
                        metric_summary: dict[str, Any] = {}
                        for metric in METRIC_KEYS:
                            values = [row.get("derivedMetrics", {}).get(metric) for row in rows]
                            numeric = [float(value) for value in values if is_number(value)]
                            metric_summary[metric] = {
                                "count": len(numeric),
                                "average": round(statistics.fmean(numeric), 6) if numeric else None,
                                "median": round(statistics.median(numeric), 6) if numeric else None,
                            }
                        summary["categories"][tier][role] = {
                            "count": counts[tier][role],
                            "target": TARGET_PER_CATEGORY,
                            "complete": counts[tier][role] >= TARGET_PER_CATEGORY,
                            "metrics": metric_summary,
                        }
                atomic_write_json(summary_path, summary)
        self._save_state_and_manifest()

    def _cache_json(self, relative: str, fetch: Callable[[], Any]) -> Any:
        path = self.output_dir / "cache" / relative
        if path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                # Atomic writes protect against ordinary interruption. A damaged
                # cache entry is replaced only after a fresh successful GET.
                pass
        value = fetch()
        atomic_write_json(path, value)
        return value

    def _league_page(self, tier: str, division: str, page: int) -> list[dict[str, Any]]:
        relative = f"league_entries/{tier}_{division}_page_{page}.json"
        url = (
            "https://la1.api.riotgames.com/lol/league/v4/entries/"
            f"RANKED_SOLO_5x5/{urllib.parse.quote(tier)}/{urllib.parse.quote(division)}"
            f"?page={page}"
        )
        value = self._cache_json(relative, lambda: self.client.get_json(url, "league_entries"))
        if not isinstance(value, list):
            raise CollectorError(f"League entries response was not a list for {tier}/{division} page {page}.")
        self.state.setdefault("seedPages", {})[f"{tier}/{division}/{page}"] = {
            "entryCount": len(value),
            "fetchedAt": self.state.get("seedPages", {}).get(f"{tier}/{division}/{page}", {}).get("fetchedAt", utc_now()),
            "exhausted": len(value) < 205,
        }
        self._save_state_and_manifest()
        return value

    def _seed_from_entry(self, tier: str, division: str, entry: dict[str, Any], page: int) -> dict[str, Any] | None:
        puuid = entry.get("puuid")
        if not isinstance(puuid, str) or not puuid.strip():
            return None
        fetched_at = self.state.get("seedPages", {}).get(f"{tier}/{division}/{page}", {}).get("fetchedAt", utc_now())
        snapshot_keys = (
            "leagueId", "queueType", "tier", "rank", "leaguePoints", "wins", "losses",
            "veteran", "inactive", "freshBlood", "hotStreak", "puuid",
        )
        snapshot = {key: entry[key] for key in snapshot_keys if key in entry}
        return {
            "key": f"{tier}:{division}:{puuid}",
            "tier": tier,
            "division": division,
            "puuid": puuid,
            "fetchedAt": fetched_at,
            "provenance": f"LeagueV4/RANKED_SOLO_5x5/{tier}/{division}/page/{page}",
            "page": page,
            "snapshot": snapshot,
        }

    def _remember_seed(self, seed: dict[str, Any]) -> dict[str, Any]:
        seeds = self.state.setdefault("seeds", {})
        known = seeds.setdefault(seed["tier"], {})
        prior = known.get(seed["key"])
        if prior:
            return prior
        known[seed["key"]] = seed
        return seed

    def _match_ids(self, seed: dict[str, Any]) -> list[str]:
        puuid = seed["puuid"]
        safe_puuid = urllib.parse.quote(puuid, safe="")
        url = (
            "https://americas.api.riotgames.com/lol/match/v5/matches/by-puuid/"
            f"{safe_puuid}/ids?queue={QUEUE_ID}&type=ranked&start=0&count={MAX_CANDIDATES_PER_SEED}"
        )
        raw = self._cache_json(
            f"match_ids/{sha256_short(puuid)}_queue_{QUEUE_ID}.json",
            lambda: self.client.get_json(url, "match_ids"),
        )
        if not isinstance(raw, list):
            raise CollectorError("Match ID response was not a list.")
        return [item for item in raw if isinstance(item, str) and item]

    def _match_detail(self, match_id: str) -> Any:
        encoded_id = urllib.parse.quote(match_id, safe="")
        url = f"https://americas.api.riotgames.com/lol/match/v5/matches/{encoded_id}"
        try:
            return self._cache_json(
                f"match_details/{match_id}.json",
                lambda: self.client.get_json(url, "match_details"),
            )
        except APIError as exc:
            if exc.status == 404:
                return None
            raise

    def _tier_complete(self, tier: str) -> bool:
        counts = self._counts()[tier]
        return all(counts[role] >= TARGET_PER_CATEGORY for role in ROLES)

    def _all_complete(self) -> bool:
        counts = self._counts()
        return all(counts[tier][role] >= TARGET_PER_CATEGORY for tier in TIERS for role in ROLES)

    def _process_match(self, match_id: str, seed: dict[str, Any]) -> None:
        assignments = self.state.setdefault("processedMatches", {})
        if match_id in assignments:
            return
        detail = self._match_detail(match_id)
        if detail is None:
            assignments[match_id] = {
                "tier": seed["tier"],
                "seedPuuid": seed["puuid"],
                "seedDivision": seed["division"],
                "status": "rejected",
                "reason": "match-detail-404",
                "processedAt": utc_now(),
                "acceptedRecordCount": 0,
            }
            self._write_artifacts()
            return
        match, reason = validate_match(match_id, detail)
        if reason:
            assignments[match_id] = {
                "tier": seed["tier"],
                "seedPuuid": seed["puuid"],
                "seedDivision": seed["division"],
                "status": "rejected",
                "reason": reason,
                "processedAt": utc_now(),
                "acceptedRecordCount": 0,
            }
            self._write_artifacts()
            return
        info = match["info"]
        participants = info["participants"]
        seed_is_participant = any(participant_identity(item)[0] == seed["puuid"] for item in participants)
        if not seed_is_participant:
            assignments[match_id] = {
                "tier": seed["tier"],
                "seedPuuid": seed["puuid"],
                "seedDivision": seed["division"],
                "status": "rejected",
                "reason": "seed-not-in-match-detail",
                "processedAt": utc_now(),
                "acceptedRecordCount": 0,
            }
            self._write_artifacts()
            return

        team_kills: dict[int, int] = defaultdict(int)
        for participant in participants:
            if isinstance(participant, dict):
                team_id, kills = participant.get("teamId"), participant.get("kills")
                if isinstance(team_id, int) and not isinstance(team_id, bool) and is_number(kills):
                    team_kills[team_id] += int(kills)
        player_counts = Counter(
            row.get("puuid") for row in self.state.get("records", []) if row.get("tier") == seed["tier"]
        )
        counts = self._counts()[seed["tier"]]
        existing_record_ids = {row.get("recordId") for row in self.state.get("records", [])}
        additions: list[dict[str, Any]] = []
        for participant in participants:
            if not isinstance(participant, dict):
                continue
            record = make_record(match, participant, seed, team_kills)
            if record is None or record["recordId"] in existing_record_ids:
                continue
            role = record["role"]
            if counts[role] >= TARGET_PER_CATEGORY:
                continue
            if player_counts[record["puuid"]] >= MAX_APPEARANCES_PER_PLAYER_PER_TIER:
                continue
            additions.append(record)
            counts[role] += 1
            player_counts[record["puuid"]] += 1
            existing_record_ids.add(record["recordId"])
        self.state["records"].extend(additions)
        assignments[match_id] = {
            "tier": seed["tier"],
            "seedPuuid": seed["puuid"],
            "seedDivision": seed["division"],
            "status": "accepted" if additions else "valid-no-new-records",
            "reason": None if additions else "category-full-or-appearance-cap",
            "processedAt": utc_now(),
            "acceptedRecordCount": len(additions),
            "durationSeconds": match["durationSeconds"],
        }
        self._write_artifacts()
        if self._tier_complete(seed["tier"]):
            self.state.setdefault("tierCompletedAt", {}).setdefault(seed["tier"], utc_now())
            self._write_artifacts()
            print(
                f"Completed {seed['tier']}: 50/50 records in each role "
                f"({sum(self._counts()[seed['tier']].values())} records).",
                flush=True,
            )

    def _process_seed_to(self, seed: dict[str, Any], candidate_limit: int) -> None:
        if self._tier_complete(seed["tier"]):
            return
        progress_map = self.state.setdefault("candidateProgress", {})
        current = int(progress_map.get(seed["key"], 0))
        desired = min(candidate_limit, MAX_CANDIDATES_PER_SEED)
        if current >= desired:
            return
        ids = self._match_ids(seed)
        desired = min(desired, len(ids))
        for index in range(current, desired):
            if self._tier_complete(seed["tier"]):
                break
            match_id = ids[index]
            if match_id not in self.state.setdefault("processedMatches", {}):
                self._process_match(match_id, seed)
            # An already assigned match from another tier is deliberately left
            # with its first assignment; the candidate is consumed for this seed.
            progress_map[seed["key"]] = index + 1
            self._save_state_and_manifest()

    def _interleave_seed_pages(
        self,
        tier: str,
        page: int,
        page_entries: dict[str, list[dict[str, Any]]],
    ) -> list[dict[str, Any]]:
        result = []
        max_len = max((len(entries) for entries in page_entries.values()), default=0)
        for index in range(max_len):
            for division in DIVISIONS:
                entries = page_entries.get(division, [])
                if index >= len(entries) or not isinstance(entries[index], dict):
                    continue
                seed = self._seed_from_entry(tier, division, entries[index], page)
                if seed is not None:
                    result.append(self._remember_seed(seed))
        # Page response and pagination metadata are already cached. Persist all
        # seeds from this page together instead of rewriting every prior record
        # once per LeagueEntry.
        self._save_state_and_manifest()
        return result

    def _page_exhausted(self, tier: str, division: str, page: int) -> bool:
        return bool(self.state.get("seedPages", {}).get(f"{tier}/{division}/{page}", {}).get("exhausted"))

    def collect_tier(self, tier: str) -> None:
        if self._tier_complete(tier):
            print(f"{tier} already complete; resuming with the next tier.", flush=True)
            return
        seeds_seen: dict[str, dict[str, Any]] = {}
        page = 1
        fallback_limits = (5, 10, 20, 40, MAX_CANDIDATES_PER_SEED)
        while not self._tier_complete(tier):
            page_entries: dict[str, list[dict[str, Any]]] = {}
            for division in DIVISIONS:
                if page == 1 or not self._page_exhausted(tier, division, page - 1):
                    page_entries[division] = self._league_page(tier, division, page)
                else:
                    page_entries[division] = []
            new_seeds = self._interleave_seed_pages(tier, page, page_entries)
            for seed in new_seeds:
                if seed["key"] in seeds_seen:
                    continue
                seeds_seen[seed["key"]] = seed
                self._process_seed_to(seed, INITIAL_CANDIDATES_PER_SEED)
                if self._tier_complete(tier):
                    break
            if self._tier_complete(tier):
                break

            # Expand candidates for known seeds before fetching another league
            # page. This starts with 3 per seed and falls back progressively.
            progressed = False
            for limit in fallback_limits:
                before = len(self.state.get("processedMatches", {}))
                for seed in list(seeds_seen.values()):
                    if self._tier_complete(tier):
                        break
                    old_progress = int(self.state.get("candidateProgress", {}).get(seed["key"], 0))
                    self._process_seed_to(seed, limit)
                    new_progress = int(self.state.get("candidateProgress", {}).get(seed["key"], 0))
                    if new_progress > old_progress:
                        progressed = True
                if self._tier_complete(tier):
                    break
                if len(self.state.get("processedMatches", {})) > before:
                    progressed = True

            if self._tier_complete(tier):
                break
            can_paginate = any(not self._page_exhausted(tier, division, page) for division in DIVISIONS)
            if can_paginate:
                page += 1
                continue
            if not progressed or all(
                int(self.state.get("candidateProgress", {}).get(seed["key"], 0)) >= MAX_CANDIDATES_PER_SEED
                for seed in seeds_seen.values()
            ):
                # With all current pages and candidate windows exhausted, stop
                # this tier cleanly as partial rather than loop indefinitely.
                break
        if self._tier_complete(tier):
            self.state.setdefault("tierCompletedAt", {}).setdefault(tier, utc_now())
            self._write_artifacts()
            print(
                f"Tier {tier} complete: 50/50 per role; "
                f"{sum(self._counts()[tier].values())} participant records.",
                flush=True,
            )
        else:
            missing = {role: TARGET_PER_CATEGORY - self._counts()[tier][role] for role in ROLES}
            print(f"Tier {tier} remains partial; missing by role: {missing}.", flush=True)

    def run(self) -> bool:
        self._write_artifacts()
        for tier in TIERS:
            if self._all_complete():
                break
            self.collect_tier(tier)
        self.state["lastRunFinishedAt"] = utc_now()
        self._write_artifacts()
        return self._all_complete()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Collect 50 Riot ranked participant appearances for each tier and role; resumes from output state and response cache."
    )
    parser.add_argument(
        "--output-dir",
        default=str(DEFAULT_OUTPUT),
        help=f"dataset directory (default: {DEFAULT_OUTPUT})",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="resume compatible state and reuse cached API responses (default behavior when state exists)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    api_key, source = load_api_key(ROOT)
    if not api_key:
        print("RIOT_API_KEY was not found in the process environment or project-root .env; no requests were made.", file=sys.stderr)
        return 2
    output_dir = Path(args.output_dir).expanduser().resolve()
    print(f"Riot API key loaded from {source}; credential value is not displayed.", flush=True)
    collector: RankedCollector | None = None
    try:
        collector = RankedCollector(output_dir, api_key)
        if args.resume:
            print(f"Resume enabled. Dataset state: {collector.state.get('status')}.", flush=True)
        complete = collector.run()
        print(
            f"Collection {'complete' if complete else 'partial'}: "
            f"{len(collector.state.get('records', []))} records; manifest at {collector.manifest_path}.",
            flush=True,
        )
        return 0 if complete else 1
    except AuthorizationError as exc:
        print(f"{exc} Full response bodies and credential values were not logged.", file=sys.stderr, flush=True)
        if collector:
            collector.state["lastRunFinishedAt"] = utc_now()
            collector._write_artifacts()
        return 3
    except KeyboardInterrupt:
        print("Interrupted; saving a resumable partial dataset.", file=sys.stderr, flush=True)
        if collector:
            collector.state["lastRunFinishedAt"] = utc_now()
            collector._write_artifacts()
        return 130
    except (CollectorError, APIError) as exc:
        print(f"Collection stopped safely: {exc}", file=sys.stderr, flush=True)
        if collector:
            collector.state["lastRunFinishedAt"] = utc_now()
            collector._write_artifacts()
        return 1
    finally:
        # Release the secret reference promptly; it is never part of state or logs.
        api_key = None


if __name__ == "__main__":
    raise SystemExit(main())
