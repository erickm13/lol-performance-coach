"""Build the versioned training metric catalog outputs from local ranked data.

This module is intentionally offline: it reads only the catalog, finalized
record JSON, local raw match caches, and the collector manifest timestamp.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import statistics
import tempfile
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_INPUT_DIR = ROOT / "output" / "ranked-reference"
DEFAULT_CATALOG = ROOT / "backend" / "src" / "analysis" / "trainingMetricCatalog.json"
DEFAULT_BENCHMARK = ROOT / "backend" / "src" / "analysis" / "data" / "rankedBenchmarks.json"
TIERS = ("BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND")
ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
TARGET_PER_CATEGORY = 50


class TrainingMetricError(Exception):
    """Raised when the source records do not meet the finalized benchmark contract."""


def _is_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise TrainingMetricError(f"Could not read valid JSON from {path}.") from exc


def _canonical_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _file_set_sha256(files: dict[str, bytes]) -> str:
    digest = hashlib.sha256()
    for name in sorted(files):
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(files[name])
        digest.update(b"\0")
    return digest.hexdigest()


def _atomic_write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, path)
    except BaseException:
        try:
            os.unlink(temporary_name)
        except OSError:
            pass
        raise


def _ranked_records(input_dir: Path) -> tuple[dict[tuple[str, str], list[dict[str, Any]]], dict[str, bytes]]:
    grouped: dict[tuple[str, str], list[dict[str, Any]]] = {}
    source_files: dict[str, bytes] = {}
    for tier in TIERS:
        for role in ROLES:
            relative = f"records/{tier}/{role}.json"
            path = input_dir / relative
            try:
                raw = path.read_bytes()
                rows = json.loads(raw)
            except (OSError, json.JSONDecodeError) as exc:
                raise TrainingMetricError(f"Could not read valid record file {path}.") from exc
            if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
                raise TrainingMetricError(f"Record file {path} must contain a JSON array of objects.")
            for row in rows:
                if row.get("tier") != tier or row.get("role") != role:
                    raise TrainingMetricError(f"Record tier/role does not match its source file: {relative}.")
            grouped[(tier, role)] = rows
            source_files[relative] = raw
    return grouped, source_files


def _cache_inputs(
    input_dir: Path,
    grouped: dict[tuple[str, str], list[dict[str, Any]]],
) -> tuple[dict[tuple[str, int], int], dict[str, bytes]]:
    """Return champion damage totals by match/team and hashed raw cache inputs."""
    references = sorted({
        row.get("rawReference")
        for rows in grouped.values()
        for row in rows
        if isinstance(row.get("rawReference"), str) and row["rawReference"]
    })
    if not references:
        raise TrainingMetricError("No raw match-cache references were found in the ranked records.")

    cache_bytes: dict[str, bytes] = {}
    damage_totals: dict[tuple[str, int], int] = {}
    resolved_input = input_dir.resolve()
    for relative in references:
        path = (input_dir / relative).resolve()
        if not path.is_relative_to(resolved_input):
            raise TrainingMetricError("A raw match-cache reference resolves outside the source directory.")
        try:
            raw = path.read_bytes()
            detail = json.loads(raw)
        except (OSError, json.JSONDecodeError) as exc:
            raise TrainingMetricError(f"Could not read valid raw match cache {path}.") from exc
        match_id = detail.get("metadata", {}).get("matchId") if isinstance(detail, dict) else None
        info = detail.get("info") if isinstance(detail, dict) else None
        participants = info.get("participants") if isinstance(info, dict) else None
        if not isinstance(match_id, str) or not isinstance(participants, list):
            raise TrainingMetricError(f"Raw match cache {path} lacks match identity or participants.")
        for participant in participants:
            if not isinstance(participant, dict):
                continue
            team_id = participant.get("teamId")
            damage = participant.get("totalDamageDealtToChampions")
            if (
                isinstance(team_id, int)
                and not isinstance(team_id, bool)
                and _is_number(damage)
            ):
                key = (match_id, team_id)
                damage_totals[key] = damage_totals.get(key, 0) + int(damage)
        cache_bytes[relative] = raw
    return damage_totals, cache_bytes


def _duration_minutes(row: dict[str, Any]) -> float | None:
    seconds = row.get("durationSeconds")
    if _is_number(seconds) and float(seconds) > 0:
        return float(seconds) / 60.0
    stats = row.get("participantStats")
    if isinstance(stats, dict) and _is_number(stats.get("timePlayed")) and stats["timePlayed"] > 0:
        return float(stats["timePlayed"]) / 60.0
    return None


def _stat(row: dict[str, Any], field: str) -> float | None:
    stats = row.get("participantStats")
    if isinstance(stats, dict) and _is_number(stats.get(field)):
        return float(stats[field])
    return None


def _existing_derived(row: dict[str, Any], field: str) -> tuple[bool, float | None]:
    derived = row.get("derivedMetrics")
    if isinstance(derived, dict) and field in derived:
        value = derived[field]
        return True, float(value) if _is_number(value) else None
    return False, None


def _per_minute(row: dict[str, Any], field: str) -> float | None:
    minutes = _duration_minutes(row)
    amount = _stat(row, field)
    if minutes is None or amount is None:
        return None
    return amount / minutes


def _record_metric_values(
    row: dict[str, Any],
    damage_totals: dict[tuple[str, int], int],
) -> dict[str, float | None]:
    values: dict[str, float | None] = {}
    for metric_id, derived_key in (
        ("csPerMinute", "csPerMinute"),
        ("visionPerMinute", "visionPerMinute"),
        ("goldPerMinute", "goldPerMinute"),
        ("kda", "kda"),
        ("killParticipation", "killParticipation"),
    ):
        present, value = _existing_derived(row, derived_key)
        if present:
            values[metric_id] = value

    minutes = _duration_minutes(row)
    neutral_cs = _stat(row, "neutralMinionsKilled")
    if minutes is not None and neutral_cs is not None:
        values["jungleCsPerMinute"] = neutral_cs / minutes
    else:
        values["jungleCsPerMinute"] = None

    deaths = _stat(row, "deaths")
    if minutes is not None and deaths is not None:
        values["deathsPer30Minutes"] = 30.0 * deaths / minutes
    else:
        values["deathsPer30Minutes"] = None
    values["deathsPerGame"] = deaths

    for metric_id, stat_field in (
        ("visionPerMinute", "visionScore"),
        ("wardsKilledPerMinute", "wardsKilled"),
        ("turretDamagePerMinute", "damageDealtToTurrets"),
        ("damagePerMinute", "totalDamageDealtToChampions"),
        ("damageTakenPerMinute", "totalDamageTaken"),
        ("healingPerMinute", "totalHeal"),
        ("healingToTeammatesPerMinute", "totalHealsOnTeammates"),
        ("shieldingToTeammatesPerMinute", "totalDamageShieldedOnTeammates"),
        ("crowdControlTimePerMinute", "timeCCingOthers"),
        ("wardsPlacedPerMinute", "wardsPlaced"),
    ):
        if metric_id not in values:
            values[metric_id] = _per_minute(row, stat_field)

    values["damagePerGame"] = _stat(row, "totalDamageDealtToChampions")
    participant_damage = _stat(row, "totalDamageDealtToChampions")
    team_id = row.get("teamId")
    match_id = row.get("matchId")
    team_damage = damage_totals.get((match_id, team_id)) if isinstance(team_id, int) and isinstance(match_id, str) else None
    values["damageShare"] = (
        participant_damage / team_damage
        if participant_damage is not None and _is_number(team_damage) and team_damage > 0
        else None
    )
    values["controlWardsPerGame"] = _stat(row, "visionWardsBoughtInGame")
    values["dragonKillsPerGame"] = _stat(row, "dragonKills")
    values["baronKillsPerGame"] = _stat(row, "baronKills")
    values["turretKillsPerGame"] = _stat(row, "turretKills")
    values["inhibitorKillsPerGame"] = _stat(row, "inhibitorKills")
    return values


def _percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = (len(ordered) - 1) * fraction
    lower = math.floor(index)
    upper = math.ceil(index)
    if lower == upper:
        return ordered[lower]
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (index - lower)


def _round(value: float | None) -> float | None:
    return round(value, 6) if value is not None else None


def _summary_stats(
    metric_id: str,
    rows: list[dict[str, Any]],
    values_by_row: list[dict[str, float | None]],
) -> dict[str, Any]:
    rates = [
        values[metric_id]
        for values in values_by_row
        if _is_number(values.get(metric_id))
    ]
    metric_values: dict[str, Any] = {
        "count": len(rates),
        "average": None,
        "median": _round(statistics.median(rates)) if rates else None,
        "p25": _round(_percentile(rates, 0.25)),
        "p75": _round(_percentile(rates, 0.75)),
        "referenceValue": None,
    }
    if metric_id == "deathsPer30Minutes":
        valid_deaths_and_minutes = [
            (row, _duration_minutes(row), _stat(row, "deaths"))
            for row in rows
        ]
        valid_deaths_and_minutes = [
            (row, minutes, deaths)
            for row, minutes, deaths in valid_deaths_and_minutes
            if minutes is not None and deaths is not None
        ]
        total_minutes = sum(minutes for _, minutes, _ in valid_deaths_and_minutes)
        total_deaths = sum(deaths for _, _, deaths in valid_deaths_and_minutes)
        pooled = 30.0 * total_deaths / total_minutes if total_minutes > 0 else None
        metric_values["average"] = _round(pooled)
        metric_values["referenceValue"] = _round(pooled)
        metric_values["deathsPerGame"] = _summary_stats(
            "deathsPerGame", rows, values_by_row
        )
    else:
        average = statistics.fmean(rates) if rates else None
        metric_values["average"] = _round(average)
        metric_values["referenceValue"] = _round(average)
    return metric_values


def _validate_catalog(catalog: dict[str, Any]) -> None:
    if catalog.get("version") != "1.0.0":
        raise TrainingMetricError("The training metric catalog must be version 1.0.0.")
    roles = catalog.get("roles")
    metrics = catalog.get("metrics")
    if not isinstance(roles, dict) or tuple(roles) != ROLES:
        raise TrainingMetricError("The catalog must list all five roles in the canonical order.")
    if not isinstance(metrics, dict) or not metrics:
        raise TrainingMetricError("The catalog contains no metric definitions.")
    for role in ROLES:
        goal_metrics = roles[role].get("goalMetrics") if isinstance(roles[role], dict) else None
        if not isinstance(goal_metrics, list) or any(metric not in metrics for metric in goal_metrics):
            raise TrainingMetricError(f"Role {role} references an unknown goal metric.")
    if "deathsBefore10" in metrics:
        raise TrainingMetricError("Unavailable deaths-before-10 must not be part of the training catalog.")
    if "csPerMinute" in roles["UTILITY"]["goalMetrics"]:
        raise TrainingMetricError("CS per minute cannot be a Utility training goal.")


def _source_metadata(
    input_dir: Path,
    catalog: dict[str, Any],
    grouped: dict[tuple[str, str], list[dict[str, Any]]],
    record_files: dict[str, bytes],
    cache_files: dict[str, bytes],
) -> dict[str, Any]:
    manifest_path = input_dir / "manifest.json"
    manifest = _read_json(manifest_path) if manifest_path.exists() else {}
    created_at = manifest.get("createdAt") if isinstance(manifest, dict) else None
    if not isinstance(created_at, str) or not created_at:
        fetched_at = sorted(
            row.get("seedFetchedAt")
            for rows in grouped.values()
            for row in rows
            if isinstance(row.get("seedFetchedAt"), str)
        )
        created_at = fetched_at[0] if fetched_at else None
    category_counts = {
        tier: {role: len(grouped[(tier, role)]) for role in ROLES}
        for tier in TIERS
    }
    record_count = sum(sum(counts.values()) for counts in category_counts.values())
    unique_match_count = len({
        row.get("matchId")
        for rows in grouped.values()
        for row in rows
        if isinstance(row.get("matchId"), str)
    })
    manifest_counts = manifest.get("counts", {}) if isinstance(manifest, dict) else {}
    processed_match_count = manifest_counts.get("uniqueMatches") if isinstance(manifest_counts, dict) else None
    if not isinstance(processed_match_count, int) or isinstance(processed_match_count, bool):
        processed_match_count = unique_match_count
    return {
        "collectedAt": created_at,
        "rankLabelMethod": "seed-account-tier",
        "rankLabelCaveat": "Every participant in an accepted match inherits the seed account tier; participant ranks were not looked up.",
        "region": {"platform": "la1", "routing": "americas"},
        "queueId": 420,
        "minimumDurationSeconds": 900,
        "targetPerCategory": TARGET_PER_CATEGORY,
        "recordCount": record_count,
        "uniqueMatchCount": unique_match_count,
        "processedMatchCount": processed_match_count,
        "cacheMatchCount": len(cache_files),
        "categoryCounts": category_counts,
        "recordSetSha256": _file_set_sha256(record_files),
        "rawMatchCacheSetSha256": _file_set_sha256(cache_files),
        "catalogSha256": _sha256(_canonical_bytes(catalog)),
    }


def _role_metric_summary(
    catalog: dict[str, Any],
    grouped: dict[tuple[str, str], list[dict[str, Any]]],
    values: dict[tuple[str, str], list[dict[str, float | None]]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    summary_categories: dict[str, Any] = {}
    benchmark_categories: dict[str, Any] = {}
    metrics = catalog["metrics"]
    for tier in TIERS:
        summary_categories[tier] = {}
        benchmark_categories[tier] = {}
        for role in ROLES:
            rows = grouped[(tier, role)]
            row_values = values[(tier, role)]
            summary_metrics: dict[str, Any] = {}
            benchmark_metrics: dict[str, Any] = {}
            goal_metrics = catalog["roles"][role]["goalMetrics"]
            for metric_id, definition in metrics.items():
                stats = _summary_stats(metric_id, rows, row_values)
                stat_record = {
                    **stats,
                    "label": definition["label"],
                    "aggregation": definition["aggregation"],
                    "unit": definition["unit"],
                    "direction": definition["direction"],
                    "category": definition["category"],
                    "decimals": definition["decimals"],
                    "goalEligible": metric_id in goal_metrics,
                }
                for optional in ("displayUnit", "displayMultiplier"):
                    if optional in definition:
                        stat_record[optional] = definition[optional]
                summary_metrics[metric_id] = stat_record
                benchmark_metrics[metric_id] = stat_record
            summary_categories[tier][role] = {
                "count": len(rows),
                "target": TARGET_PER_CATEGORY,
                "complete": len(rows) >= TARGET_PER_CATEGORY,
                "metrics": summary_metrics,
            }
            benchmark_categories[tier][role] = {
                "count": len(rows),
                "metrics": benchmark_metrics,
            }
    return summary_categories, benchmark_categories


def _build_payloads(
    input_dir: Path,
    catalog_path: Path,
    *,
    require_complete: bool,
) -> tuple[dict[str, Any], dict[str, Any]]:
    catalog = _read_json(catalog_path)
    if not isinstance(catalog, dict):
        raise TrainingMetricError("The training metric catalog must be a JSON object.")
    _validate_catalog(catalog)
    grouped, record_files = _ranked_records(input_dir)
    category_counts = [len(grouped[(tier, role)]) for tier in TIERS for role in ROLES]
    if require_complete and any(count < TARGET_PER_CATEGORY for count in category_counts):
        raise TrainingMetricError("Ranked reference data is incomplete; refusing to publish training benchmarks.")
    damage_totals, cache_files = _cache_inputs(input_dir, grouped)
    row_values = {
        key: [_record_metric_values(row, damage_totals) for row in rows]
        for key, rows in grouped.items()
    }
    source = _source_metadata(input_dir, catalog, grouped, record_files, cache_files)
    summary_categories, benchmark_categories = _role_metric_summary(catalog, grouped, row_values)
    summary: dict[str, Any] = {
        "schemaVersion": 2,
        "version": "2.0.0",
        "generatedAt": source["collectedAt"],
        "targetPerCategory": TARGET_PER_CATEGORY,
        "metrics": list(catalog["metrics"]),
        "overall": {
            "recordCount": source["recordCount"],
            "matchCount": source["processedMatchCount"],
            "uniqueParticipantCount": len({
                row.get("puuid")
                for rows in grouped.values()
                for row in rows
                if isinstance(row.get("puuid"), str)
            }),
            "complete": all(count >= TARGET_PER_CATEGORY for count in category_counts),
        },
        "source": source,
        "categories": summary_categories,
    }
    benchmark: dict[str, Any] = {
        "version": "1.0.0",
        "catalogVersion": catalog["version"],
        "source": source,
        "categories": benchmark_categories,
    }
    source["contentSha256"] = _sha256(_canonical_bytes(benchmark))
    summary["benchmark"] = {
        "version": benchmark["version"],
        "catalogVersion": benchmark["catalogVersion"],
        "contentSha256": source["contentSha256"],
    }
    return summary, benchmark


def build_training_artifacts(
    input_dir: Path = DEFAULT_INPUT_DIR,
    *,
    summary_path: Path | None = None,
    benchmark_path: Path | None = None,
    catalog_path: Path = DEFAULT_CATALOG,
    require_complete: bool = True,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Build the expanded collector summary and optionally the backend benchmark."""
    input_dir = input_dir.resolve()
    summary, benchmark = _build_payloads(
        input_dir,
        catalog_path.resolve(),
        require_complete=require_complete,
    )
    if summary_path is None:
        summary_path = input_dir / "summary.json"
    if benchmark_path is not None:
        _atomic_write_json(benchmark_path, benchmark)
    _atomic_write_json(summary_path, summary)
    return summary, benchmark if benchmark_path is not None else None


def verify_training_artifacts(
    input_dir: Path = DEFAULT_INPUT_DIR,
    *,
    catalog_path: Path = DEFAULT_CATALOG,
) -> dict[str, Any]:
    """Run deterministic, provenance, eligibility, pooled-death and privacy checks."""
    input_dir = input_dir.resolve()
    before_summary, before_benchmark = _build_payloads(
        input_dir, catalog_path.resolve(), require_complete=True
    )
    after_summary, after_benchmark = _build_payloads(
        input_dir, catalog_path.resolve(), require_complete=True
    )
    expected_goals = {
        "TOP": ["csPerMinute", "deathsPer30Minutes", "visionPerMinute", "turretDamagePerMinute"],
        "JUNGLE": ["jungleCsPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
        "MIDDLE": ["csPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
        "BOTTOM": ["csPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
        "UTILITY": ["deathsPer30Minutes", "killParticipation", "visionPerMinute", "wardsKilledPerMinute"],
    }
    catalog = _read_json(catalog_path)
    eligibility_ok = all(
        catalog["roles"][role]["goalMetrics"] == expected_goals[role]
        for role in ROLES
    ) and "deathsBefore10" not in catalog["metrics"]
    pooled_deaths_ok = True
    for tier in TIERS:
        for role in ROLES:
            stats = before_benchmark["categories"][tier][role]["metrics"]["deathsPer30Minutes"]
            if stats["average"] != stats["referenceValue"]:
                pooled_deaths_ok = False
    category_counts_ok = all(
        before_benchmark["categories"][tier][role]["count"] == TARGET_PER_CATEGORY
        for tier in TIERS
        for role in ROLES
    )
    serialized = _canonical_bytes(before_benchmark).lower()
    sensitive_key_tokens = (b"puuid", b"participantstats", b"summonername", b"riotidgamename", b"playername")
    privacy_ok = all(token not in serialized for token in sensitive_key_tokens)
    compatibility_metric_ids = (
        "csPerMinute",
        "visionPerMinute",
        "goldPerMinute",
        "kda",
        "killParticipation",
    )
    compatibility_ok = True
    grouped, _ = _ranked_records(input_dir)
    for tier in TIERS:
        for role in ROLES:
            for metric_id in compatibility_metric_ids:
                values = [
                    row.get("derivedMetrics", {}).get(metric_id)
                    for row in grouped[(tier, role)]
                ]
                numeric = [float(value) for value in values if _is_number(value)]
                expected = {
                    "count": len(numeric),
                    "average": _round(statistics.fmean(numeric)) if numeric else None,
                    "median": _round(statistics.median(numeric)) if numeric else None,
                }
                actual = before_summary["categories"][tier][role]["metrics"][metric_id]
                compatibility_ok = compatibility_ok and all(
                    actual.get(key) == value for key, value in expected.items()
                )
    source_unchanged = (
        before_benchmark["source"]["recordSetSha256"] == after_benchmark["source"]["recordSetSha256"]
        and before_benchmark["source"]["rawMatchCacheSetSha256"] == after_benchmark["source"]["rawMatchCacheSetSha256"]
    )
    deterministic = before_summary == after_summary and before_benchmark == after_benchmark
    checks = {
        "deterministicBuild": deterministic,
        "categoryCounts50": category_counts_ok,
        "roleGoalEligibility": eligibility_ok,
        "pooledDeathReference": pooled_deaths_ok,
        "legacyFiveMetricsPreserved": compatibility_ok,
        "sourceInputsUnchanged": source_unchanged,
        "noParticipantIdentifiersOrRawStats": privacy_ok,
    }
    return {
        "version": "1.0.0",
        "source": {
            "recordSetSha256": before_benchmark["source"]["recordSetSha256"],
            "rawMatchCacheSetSha256": before_benchmark["source"]["rawMatchCacheSetSha256"],
            "contentSha256": before_benchmark["source"]["contentSha256"],
        },
        "checks": checks,
        "passed": all(checks.values()),
    }

