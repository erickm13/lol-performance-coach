"""Independent acceptance checks for the offline measurable-training references."""

from __future__ import annotations

import hashlib
import json
import math
import statistics
import tempfile
import unittest
from pathlib import Path

from scripts.training_metrics import (
    DEFAULT_BENCHMARK,
    DEFAULT_CATALOG,
    DEFAULT_INPUT_DIR,
    TIERS,
    ROLES,
    build_training_artifacts,
    verify_training_artifacts,
)


EXPECTED_GOALS = {
    "TOP": ["csPerMinute", "deathsPer30Minutes", "visionPerMinute", "turretDamagePerMinute"],
    "JUNGLE": ["jungleCsPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
    "MIDDLE": ["csPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
    "BOTTOM": ["csPerMinute", "deathsPer30Minutes", "killParticipation", "visionPerMinute", "damagePerMinute"],
    "UTILITY": ["deathsPer30Minutes", "killParticipation", "visionPerMinute", "wardsKilledPerMinute"],
}


def _canonical_bytes(value: object) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _file_set_hash(files: dict[str, bytes]) -> str:
    digest = hashlib.sha256()
    for name in sorted(files):
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(files[name])
        digest.update(b"\0")
    return digest.hexdigest()


def _source_inputs(input_dir: Path) -> dict[str, bytes]:
    paths = [
        *sorted((input_dir / "records").rglob("*.json")),
        *sorted((input_dir / "cache").rglob("*.json")),
    ]
    files: dict[str, bytes] = {}
    for path in paths:
        relative = path.relative_to(input_dir).as_posix()
        files[relative] = path.read_bytes()
    return files


def _referenced_cache_files(input_dir: Path) -> dict[str, bytes]:
    references: set[str] = set()
    for record_path in (input_dir / "records").rglob("*.json"):
        rows = json.loads(record_path.read_text(encoding="utf-8"))
        references.update(
            row["rawReference"]
            for row in rows
            if isinstance(row.get("rawReference"), str) and row["rawReference"]
        )
    return {
        relative: (input_dir / relative).read_bytes()
        for relative in references
    }


def _record(
    *,
    tier: str,
    role: str,
    match_id: str,
    duration_seconds: int,
    deaths: int | None,
    vision_score: int | None,
    vision_rate: float | None = None,
    damage: int = 0,
) -> dict[str, object]:
    stats: dict[str, object] = {
        "totalMinionsKilled": 100,
        "neutralMinionsKilled": 20,
        "kills": 2,
        "assists": 3,
        "totalDamageDealtToChampions": damage,
    }
    if deaths is not None:
        stats["deaths"] = deaths
    if vision_score is not None:
        stats["visionScore"] = vision_score
    row: dict[str, object] = {
        "tier": tier,
        "role": role,
        "matchId": match_id,
        "teamId": 100,
        "durationSeconds": duration_seconds,
        "participantStats": stats,
        "rawReference": "matches/fixture.json",
        "puuid": "fixture-player",
    }
    if vision_rate is not None:
        row["derivedMetrics"] = {"visionPerMinute": vision_rate}
    return row


def _write_small_source(input_dir: Path) -> None:
    for tier in TIERS:
        for role in ROLES:
            rows = [_record(
                tier=tier,
                role=role,
                match_id=f"{tier}-{role}",
                duration_seconds=1200,
                deaths=0,
                vision_score=0,
            )]
            if (tier, role) == ("BRONZE", "TOP"):
                rows = [
                    _record(
                        tier=tier,
                        role=role,
                        match_id="short",
                        duration_seconds=600,
                        deaths=1,
                        vision_score=0,
                    ),
                    _record(
                        tier=tier,
                        role=role,
                        match_id="long",
                        duration_seconds=1800,
                        deaths=9,
                        vision_score=60,
                    ),
                    _record(
                        tier=tier,
                        role=role,
                        match_id="missing-deaths",
                        duration_seconds=1200,
                        deaths=None,
                        vision_score=None,
                    ),
                ]
            path = input_dir / "records" / tier / f"{role}.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(rows), encoding="utf-8")

    cache = {
        "metadata": {"matchId": "fixture"},
        "info": {
            "participants": [
                {"teamId": 100, "totalDamageDealtToChampions": 100},
                {"teamId": 200, "totalDamageDealtToChampions": 100},
            ]
        },
    }
    cache_path = input_dir / "matches" / "fixture.json"
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(cache), encoding="utf-8")


def test_catalog_matches_approved_goal_whitelists_and_excludes_unavailable_early_deaths() -> None:
    catalog = json.loads(DEFAULT_CATALOG.read_text(encoding="utf-8"))

    assert {role: value["goalMetrics"] for role, value in catalog["roles"].items()} == EXPECTED_GOALS
    assert "deathsBefore10" not in catalog["metrics"]
    assert len(catalog["metrics"]) == 24
    for metric_id, definition in catalog["metrics"].items():
        assert definition.get("label"), metric_id
        assert definition.get("unit"), metric_id
        assert definition.get("displayUnit"), metric_id
        assert definition.get("direction") in {"higher", "lower", "informational"}, metric_id


def test_builder_uses_pooled_deaths_and_keeps_missing_values_out_of_coverage(tmp_path: Path) -> None:
    source = tmp_path / "source"
    _write_small_source(source)

    summary, benchmark = build_training_artifacts(
        source,
        summary_path=tmp_path / "summary.json",
        benchmark_path=tmp_path / "rankedBenchmarks.json",
        require_complete=False,
    )
    assert benchmark is not None
    top = summary["categories"]["BRONZE"]["TOP"]["metrics"]

    # (1 + 9) deaths over (10 + 30) minutes = 7.5 deaths/30 minutes.
    # The unweighted mean of the two per-game rates would instead be 6.
    assert top["deathsPer30Minutes"]["average"] == 7.5
    assert top["deathsPer30Minutes"]["referenceValue"] == 7.5
    assert top["deathsPer30Minutes"]["count"] == 2
    assert top["deathsPer30Minutes"]["median"] == 6.0
    assert top["visionPerMinute"]["count"] == 2
    assert top["visionPerMinute"]["average"] == 1.0


def test_checked_in_reference_is_complete_provenanced_reproducible_and_sanitized() -> None:
    verification = verify_training_artifacts(DEFAULT_INPUT_DIR, catalog_path=DEFAULT_CATALOG)
    summary = json.loads((DEFAULT_INPUT_DIR / "summary.json").read_text(encoding="utf-8"))
    benchmark = json.loads(DEFAULT_BENCHMARK.read_text(encoding="utf-8"))
    catalog = json.loads(DEFAULT_CATALOG.read_text(encoding="utf-8"))

    assert verification["passed"] is True
    assert all(verification["checks"].values())
    assert summary["schemaVersion"] == 2
    assert summary["version"] == "2.0.0"
    assert summary["overall"]["recordCount"] == 1500
    assert summary["overall"]["complete"] is True
    assert benchmark["source"]["recordCount"] == 1500
    assert benchmark["source"]["queueId"] == 420
    assert benchmark["source"]["minimumDurationSeconds"] == 900
    assert benchmark["source"]["rankLabelMethod"] == "seed-account-tier"
    assert "participant ranks were not looked up" in benchmark["source"]["rankLabelCaveat"]

    for tier in ("BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND"):
        for role in ROLES:
            category = benchmark["categories"][tier][role]
            assert category["count"] == 50
            assert set(category["metrics"]) == set(catalog["metrics"])
            assert {
                metric_id
                for metric_id, stats in category["metrics"].items()
                if stats["goalEligible"]
            } == set(EXPECTED_GOALS[role])

    # The source content hash covers the backend artifact with its self-hash omitted.
    hash_input = json.loads(json.dumps(benchmark))
    declared_hash = hash_input["source"].pop("contentSha256")
    assert hashlib.sha256(_canonical_bytes(hash_input)).hexdigest() == declared_hash
    assert declared_hash == "71de55a3f444d454fc33b5d43a068e73929286e81adea7ffb823a933603dcd7e"

    source_files = _source_inputs(DEFAULT_INPUT_DIR)
    record_files = {name: content for name, content in source_files.items() if name.startswith("records/")}
    cache_files = _referenced_cache_files(DEFAULT_INPUT_DIR)
    assert _file_set_hash(record_files) == benchmark["source"]["recordSetSha256"]
    assert _file_set_hash(cache_files) == benchmark["source"]["rawMatchCacheSetSha256"]
    assert hashlib.sha256(_canonical_bytes(catalog)).hexdigest() == benchmark["source"]["catalogSha256"]

    # Independently recompute the five existing reference metrics from the raw
    # record fields the prior summary already used.
    for tier in ("BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND"):
        for role in ROLES:
            rows = json.loads((DEFAULT_INPUT_DIR / "records" / tier / f"{role}.json").read_text(encoding="utf-8"))
            actual_metrics = summary["categories"][tier][role]["metrics"]
            for metric_id in ("csPerMinute", "visionPerMinute", "goldPerMinute", "kda", "killParticipation"):
                raw_values = [
                    row.get("derivedMetrics", {}).get(metric_id)
                    for row in rows
                ]
                values = [
                    float(value)
                    for value in raw_values
                    if isinstance(value, (int, float))
                    and not isinstance(value, bool)
                    and math.isfinite(float(value))
                ]
                expected = {
                    "count": len(values),
                    "average": round(statistics.fmean(values), 6) if values else None,
                    "median": round(statistics.median(values), 6) if values else None,
                }
                assert {key: actual_metrics[metric_id][key] for key in expected} == expected

    artifact_text = _canonical_bytes(benchmark).lower()
    for sensitive_key in (b"puuid", b"participantstats", b"summonername", b"riotidgamename", b"playername"):
        assert sensitive_key not in artifact_text


def test_reference_build_does_not_mutate_raw_records_or_match_caches() -> None:
    before = _source_inputs(DEFAULT_INPUT_DIR)
    assert len(before) >= 31
    before_record_hash = _file_set_hash({k: v for k, v in before.items() if k.startswith("records/")})
    before_cache_hash = _file_set_hash({k: v for k, v in before.items() if k.startswith("matches/")})

    verification = verify_training_artifacts(DEFAULT_INPUT_DIR, catalog_path=DEFAULT_CATALOG)

    after = _source_inputs(DEFAULT_INPUT_DIR)
    after_record_hash = _file_set_hash({k: v for k, v in after.items() if k.startswith("records/")})
    after_cache_hash = _file_set_hash({k: v for k, v in after.items() if k.startswith("matches/")})
    assert verification["passed"] is True
    assert before_record_hash == after_record_hash
    assert before_cache_hash == after_cache_hash


def test_required_metrics_are_goal_eligible_only_for_approved_roles() -> None:
    catalog = json.loads(DEFAULT_CATALOG.read_text(encoding="utf-8"))
    for role in ROLES:
        eligible = set(catalog["roles"][role]["goalMetrics"])
        assert eligible == set(EXPECTED_GOALS[role])
        assert "deathsPerGame" not in eligible
        assert "goldPerMinute" not in eligible


class TrainingBenchmarkAcceptanceTests(unittest.TestCase):
    def test_catalog_matches_approved_goal_whitelists_and_excludes_unavailable_early_deaths(self) -> None:
        test_catalog_matches_approved_goal_whitelists_and_excludes_unavailable_early_deaths()

    def test_builder_uses_pooled_deaths_and_keeps_missing_values_out_of_coverage(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            test_builder_uses_pooled_deaths_and_keeps_missing_values_out_of_coverage(Path(directory))

    @unittest.skipUnless(
        (DEFAULT_INPUT_DIR / "records").is_dir(),
        "raw ranked records are local-only (they contain player identifiers)",
    )
    def test_checked_in_reference_is_complete_provenanced_reproducible_and_sanitized(self) -> None:
        test_checked_in_reference_is_complete_provenanced_reproducible_and_sanitized()

    @unittest.skipUnless(
        (DEFAULT_INPUT_DIR / "records").is_dir(),
        "raw ranked records are local-only (they contain player identifiers)",
    )
    def test_reference_build_does_not_mutate_raw_records_or_match_caches(self) -> None:
        test_reference_build_does_not_mutate_raw_records_or_match_caches()

    def test_required_metrics_are_goal_eligible_only_for_approved_roles(self) -> None:
        test_required_metrics_are_goal_eligible_only_for_approved_roles()
