#!/usr/bin/env python3
"""Independent, read-only audit of a collected ranked-reference dataset."""

from __future__ import annotations

import argparse
import csv
import json
import math
import re
import statistics
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any


TIERS = ("BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND")
ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
QUEUE_ID = 420
TARGET = 50
MIN_DURATION = 900
MAX_APPEARANCES = 5
METRICS = ("csPerMinute", "visionPerMinute", "goldPerMinute", "kda", "killParticipation")


def number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def safe_div(numerator: Any, denominator: Any) -> float | None:
    if not number(numerator) or not number(denominator) or denominator == 0:
        return None
    return round(float(numerator) / float(denominator), 6)


def equal_number(actual: Any, expected: Any) -> bool:
    if actual is None or expected is None:
        return actual is expected
    return number(actual) and number(expected) and math.isclose(
        float(actual), float(expected), rel_tol=0.0, abs_tol=0.000001
    )


def expected_duration(info: dict[str, Any]) -> tuple[int | None, str | None]:
    raw = info.get("gameDuration")
    if not number(raw) or raw <= 0:
        return None, None
    duration = float(raw)
    source = "gameDuration-seconds"
    if not info.get("gameEndTimestamp") and duration > 24 * 60 * 60:
        converted = duration / 1000.0
        if 0 < converted <= 24 * 60 * 60:
            duration = converted
            source = "gameDuration-milliseconds-converted"
        else:
            return None, None
    elif duration > 24 * 60 * 60:
        return None, None
    return int(duration), source


def add_issue(issues: list[str], condition: bool, message: str) -> None:
    if not condition:
        issues.append(message)


def audit(dataset: Path) -> dict[str, Any]:
    issues: list[str] = []
    state_path = dataset / "state.json"
    manifest_path = dataset / "manifest.json"
    summary_path = dataset / "summary.json"
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {}
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.is_file() else {}
    summary = json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.is_file() else {}
    add_issue(issues, bool(state), "state.json missing or unreadable")
    add_issue(issues, bool(manifest), "manifest.json missing or unreadable")
    add_issue(issues, bool(summary), "summary.json missing or unreadable")

    rows: list[dict[str, Any]] = []
    bucket_json_counts: dict[str, int | None] = {}
    bucket_csv_counts: dict[str, int | None] = {}
    bucket_ids_match: dict[str, bool] = {}
    for tier in TIERS:
        for role in ROLES:
            key = f"{tier}/{role}"
            json_path = dataset / "records" / tier / f"{role}.json"
            csv_path = dataset / "records" / tier / f"{role}.csv"
            try:
                bucket = json.loads(json_path.read_text(encoding="utf-8"))
                if not isinstance(bucket, list):
                    raise ValueError("bucket is not a JSON array")
                bucket_json_counts[key] = len(bucket)
                for bucket_index, row in enumerate(bucket):
                    if isinstance(row, dict):
                        add_issue(issues, row.get("tier") == tier and row.get("role") == role,
                                  f"{key}[{bucket_index}]: row is stored in the wrong bucket")
                    else:
                        issues.append(f"{key}[{bucket_index}]: row is not an object")
                rows.extend(bucket)
            except (OSError, json.JSONDecodeError, ValueError):
                bucket_json_counts[key] = None
                bucket = []
                issues.append(f"{key}: JSON bucket missing, unreadable, or not an array")
            try:
                with csv_path.open(encoding="utf-8", newline="") as handle:
                    csv_rows = list(csv.DictReader(handle))
                bucket_csv_counts[key] = len(csv_rows)
                bucket_ids_match[key] = Counter(row.get("recordId") for row in bucket) == Counter(
                    row.get("recordId") for row in csv_rows
                )
                add_issue(issues, bucket_ids_match[key], f"{key}: CSV and JSON record IDs differ")
            except OSError:
                bucket_csv_counts[key] = None
                bucket_ids_match[key] = False
                issues.append(f"{key}: CSV bucket missing or unreadable")
            if bucket_json_counts[key] is not None:
                add_issue(issues, bucket_json_counts[key] == TARGET, f"{key}: expected {TARGET} records")
            if bucket_csv_counts[key] is not None:
                add_issue(issues, bucket_csv_counts[key] == TARGET, f"{key}: expected {TARGET} CSV records")

    records = state.get("records", []) if isinstance(state.get("records"), list) else []
    add_issue(issues, len(rows) == 1500, f"JSON buckets contain {len(rows)} rows, expected 1500")
    add_issue(issues, Counter(row.get("recordId") for row in rows) == Counter(row.get("recordId") for row in records),
              "bucket rows do not exactly match state record IDs")
    add_issue(issues, len(records) == 1500, f"state contains {len(records)} records, expected 1500")

    record_ids = [row.get("recordId") for row in rows]
    match_participant_keys = [(row.get("matchId"), row.get("participantId")) for row in rows]
    add_issue(issues, len(record_ids) == len(set(record_ids)), "duplicate recordId")
    add_issue(issues, len(match_participant_keys) == len(set(match_participant_keys)),
              "duplicate matchId + participantId")

    tier_role_counts = {tier: {role: 0 for role in ROLES} for tier in TIERS}
    tier_player_counts: dict[str, Counter[str]] = {tier: Counter() for tier in TIERS}
    tier_matches: dict[str, set[str]] = defaultdict(set)
    match_tiers: dict[str, set[str]] = defaultdict(set)
    raw_cache: dict[str, dict[str, Any] | None] = {}
    seeds = state.get("seeds", {}) if isinstance(state.get("seeds"), dict) else {}
    assignments = state.get("processedMatches", {}) if isinstance(state.get("processedMatches"), dict) else {}

    for row_index, row in enumerate(rows):
        prefix = f"row[{row_index}]"
        tier, role, match_id = row.get("tier"), row.get("role"), row.get("matchId")
        add_issue(issues, tier in tier_role_counts, f"{prefix}: invalid tier")
        add_issue(issues, role in ROLES, f"{prefix}: invalid role")
        if tier in tier_role_counts and role in ROLES:
            tier_role_counts[tier][role] += 1
        add_issue(issues, row.get("queueId") == QUEUE_ID, f"{prefix}: queueId is not 420")
        add_issue(issues, number(row.get("durationSeconds")) and row["durationSeconds"] >= MIN_DURATION,
                  f"{prefix}: duration below 900 seconds or invalid")
        add_issue(issues, row.get("rankLabelMethod") == "seed-account-tier", f"{prefix}: wrong label method")
        add_issue(issues, row.get("seedTier") == tier, f"{prefix}: seed tier differs from inherited label")
        add_issue(issues, row.get("seedDivision") in ("II", "III"), f"{prefix}: seed division invalid")
        add_issue(issues, isinstance(row.get("seedPuuid"), str) and bool(row.get("seedPuuid")),
                  f"{prefix}: missing seed PUUID")
        if tier in TIERS and isinstance(row.get("puuid"), str):
            tier_player_counts[tier][row["puuid"]] += 1
        if isinstance(match_id, str):
            tier_matches[tier].add(match_id)
            match_tiers[match_id].add(tier)

        seed_tier = seeds.get(tier, {}) if isinstance(seeds.get(tier), dict) else {}
        seed_key = f"{tier}:{row.get('seedDivision')}:{row.get('seedPuuid')}"
        seed = seed_tier.get(seed_key)
        add_issue(issues, isinstance(seed, dict), f"{prefix}: seed not found in state provenance")
        if isinstance(seed, dict):
            add_issue(issues, seed.get("tier") == tier, f"{prefix}: state seed tier differs")
            add_issue(issues, seed.get("division") == row.get("seedDivision"), f"{prefix}: state seed division differs")
            add_issue(issues, seed.get("puuid") == row.get("seedPuuid"), f"{prefix}: state seed PUUID differs")
            add_issue(issues, row.get("seedSnapshot") == seed.get("snapshot"), f"{prefix}: seed snapshot differs")
            add_issue(issues, row.get("seedFetchedAt") == seed.get("fetchedAt"), f"{prefix}: seed fetch time differs")
            add_issue(issues, row.get("seedProvenance") == seed.get("provenance"), f"{prefix}: seed provenance differs")

        expected_reference = f"cache/match_details/{match_id}.json"
        reference = row.get("rawReference")
        add_issue(issues, reference == expected_reference, f"{prefix}: invalid rawReference")
        if not isinstance(reference, str) or reference.startswith("/") or ".." in Path(reference).parts:
            issues.append(f"{prefix}: unsafe rawReference path")
            continue
        raw_path = dataset / reference
        if reference not in raw_cache:
            try:
                raw_cache[reference] = json.loads(raw_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                raw_cache[reference] = None
        detail = raw_cache[reference]
        add_issue(issues, isinstance(detail, dict), f"{prefix}: raw match detail missing or unreadable")
        if not isinstance(detail, dict):
            continue
        info = detail.get("info")
        add_issue(issues, isinstance(info, dict), f"{prefix}: raw match info missing")
        if not isinstance(info, dict):
            continue
        add_issue(issues, info.get("queueId") == QUEUE_ID, f"{prefix}: raw queueId is not 420")
        add_issue(issues, info.get("gameEndedInEarlySurrender") is not True, f"{prefix}: raw match is remake")
        duration, duration_source = expected_duration(info)
        add_issue(issues, duration is not None and duration >= MIN_DURATION,
                  f"{prefix}: raw duration invalid or below 900 seconds")
        add_issue(issues, row.get("durationSeconds") == duration, f"{prefix}: duration differs from raw detail")
        add_issue(issues, row.get("durationSource") == duration_source, f"{prefix}: duration source differs from raw")
        metadata = detail.get("metadata", {})
        if isinstance(metadata, dict) and metadata.get("matchId") is not None:
            add_issue(issues, metadata.get("matchId") == match_id, f"{prefix}: raw matchId differs")
        add_issue(issues, row.get("gameCreation") == info.get("gameCreation"), f"{prefix}: gameCreation differs from raw")
        add_issue(issues, row.get("gameVersion") == info.get("gameVersion"), f"{prefix}: gameVersion differs from raw")
        raw_version = info.get("gameVersion")
        expected_patch = None
        if isinstance(raw_version, str) and raw_version:
            version_parts = raw_version.split(".")
            expected_patch = ".".join(version_parts[:2]) if len(version_parts) >= 2 else raw_version
        add_issue(issues, row.get("patch") == expected_patch, f"{prefix}: patch differs from raw version")
        participant_id = row.get("participantId")
        participants = info.get("participants", [])
        raw_participants = [
            item for item in participants
            if isinstance(item, dict) and item.get("participantId") == participant_id
        ] if isinstance(participants, list) else []
        add_issue(issues, len(raw_participants) == 1, f"{prefix}: raw participant ID missing or ambiguous")
        if len(raw_participants) != 1:
            continue
        participant = raw_participants[0]
        add_issue(issues, row.get("participantStats") == participant, f"{prefix}: participantStats differ from raw")
        add_issue(issues, row.get("champion") == participant.get("championName"), f"{prefix}: champion differs from raw")
        add_issue(issues, row.get("teamId") == participant.get("teamId"), f"{prefix}: teamId differs from raw")
        expected_win = participant.get("win") if isinstance(participant.get("win"), bool) else None
        add_issue(issues, row.get("win") is expected_win, f"{prefix}: win differs from raw")
        raw_role = participant.get("teamPosition")
        expected_role = raw_role.strip().upper() if isinstance(raw_role, str) else None
        add_issue(issues, expected_role in ROLES and row.get("role") == expected_role,
                  f"{prefix}: role differs from raw teamPosition")
        add_issue(issues, participant.get("puuid") == row.get("puuid"), f"{prefix}: PUUID differs from raw participant")
        assignment = assignments.get(match_id, {}) if isinstance(assignments.get(match_id), dict) else {}
        add_issue(issues, assignment.get("tier") == tier, f"{prefix}: match assignment tier differs")
        add_issue(issues, assignment.get("seedPuuid") == row.get("seedPuuid"), f"{prefix}: match assignment seed differs")
        add_issue(issues, assignment.get("seedDivision") == row.get("seedDivision"),
                  f"{prefix}: match assignment division differs")
        add_issue(issues, any(
            isinstance(item, dict) and item.get("puuid") == row.get("seedPuuid")
            for item in participants
        ), f"{prefix}: seed account is not present in raw match participants")

        duration_minutes = duration / 60.0 if duration else None
        team_id = participant.get("teamId")
        team_kills: dict[int, int] = defaultdict(int)
        for item in participants if isinstance(participants, list) else []:
            if isinstance(item, dict) and isinstance(item.get("teamId"), int) and not isinstance(item.get("teamId"), bool) and number(item.get("kills")):
                team_kills[item["teamId"]] += int(item["kills"])
        minions = participant.get("totalMinionsKilled")
        neutral = participant.get("neutralMinionsKilled")
        cs = minions + neutral if number(minions) and number(neutral) else None
        kills, deaths, assists = (participant.get(key) for key in ("kills", "deaths", "assists"))
        kda = safe_div(float(kills) + float(assists), max(1.0, float(deaths))) if all(
            number(value) for value in (kills, deaths, assists)
        ) else None
        kp = safe_div(float(kills) + float(assists), team_kills.get(team_id)) if all(
            number(value) for value in (kills, assists)
        ) else None
        expected_metrics = {
            "csPerMinute": safe_div(cs, duration_minutes) if duration_minutes else None,
            "visionPerMinute": safe_div(participant.get("visionScore"), duration_minutes) if duration_minutes else None,
            "goldPerMinute": safe_div(participant.get("goldEarned"), duration_minutes) if duration_minutes else None,
            "kda": kda,
            "killParticipation": kp,
        }
        actual_metrics = row.get("derivedMetrics", {})
        for metric, expected in expected_metrics.items():
            add_issue(issues, equal_number(actual_metrics.get(metric), expected),
                      f"{prefix}: derived metric {metric} differs from raw")
            add_issue(issues, row.get("metricAvailability", {}).get(metric) is (expected is not None),
                      f"{prefix}: availability for {metric} differs")
        add_issue(issues, row.get("deathsBefore10") is None, f"{prefix}: deathsBefore10 must remain null")
        add_issue(issues, row.get("metricAvailability", {}).get("deathsBefore10") is False,
                  f"{prefix}: deathsBefore10 must be marked unavailable")

    add_issue(issues, all(len(tiers) == 1 for tiers in match_tiers.values()), "a match is reused across tiers")
    add_issue(issues, all(count <= MAX_APPEARANCES for tier in TIERS for count in tier_player_counts[tier].values()),
              "a player exceeds five appearances in a tier")
    unique_match_ids = set().union(*tier_matches.values()) if tier_matches else set()
    record_match_ids = {row.get("matchId") for row in rows}
    accepted_assignment_ids = {
        match_id for match_id, assignment in assignments.items()
        if isinstance(assignment, dict) and assignment.get("status") == "accepted"
    }
    add_issue(issues, record_match_ids <= accepted_assignment_ids,
              "a match represented by records is not marked accepted")
    raw_detail_directory = dataset / "cache" / "match_details"
    raw_detail_cache_count = len(list(raw_detail_directory.glob("*.json"))) if raw_detail_directory.is_dir() else 0

    expected_tier_counts = {tier: TARGET * len(ROLES) for tier in TIERS}
    actual_tier_counts = {tier: sum(tier_role_counts[tier].values()) for tier in TIERS}
    for tier in TIERS:
        for role in ROLES:
            add_issue(issues, tier_role_counts[tier][role] == TARGET, f"{tier}/{role}: audited count is not 50")

    summary_overall = summary.get("overall", {}) if isinstance(summary.get("overall"), dict) else {}
    manifest_counts = manifest.get("counts", {}) if isinstance(manifest.get("counts"), dict) else {}
    add_issue(issues, state.get("status") == "complete", "state status is not complete")
    add_issue(issues, manifest.get("status") == "complete", "manifest status is not complete")
    add_issue(issues, summary_overall.get("complete") is True, "summary complete flag is not true")
    add_issue(issues, manifest_counts.get("totalRecords") == 1500, "manifest totalRecords is not 1500")
    add_issue(issues, summary_overall.get("recordCount") == 1500, "summary recordCount is not 1500")
    add_issue(issues, manifest_counts.get("byTierAndRole") == tier_role_counts,
              "manifest byTierAndRole counts differ from audited rows")
    add_issue(issues, manifest_counts.get("byTier") == actual_tier_counts, "manifest byTier counts differ")
    add_issue(issues, actual_tier_counts == expected_tier_counts, "audited per-tier totals differ from 250")
    add_issue(issues, len(assignments) == manifest_counts.get("uniqueMatches"),
              "manifest uniqueMatches differs from processed match assignments")
    add_issue(issues, manifest_counts.get("uniqueMatches", 0) >= len(unique_match_ids),
              "manifest uniqueMatches is lower than matches represented in records")
    add_issue(issues, summary_overall.get("matchCount") == manifest_counts.get("uniqueMatches"),
              "summary matchCount differs from manifest")
    add_issue(issues, summary_overall.get("uniqueParticipantCount") == len({row.get("puuid") for row in rows}),
              "summary uniqueParticipantCount differs from audited rows")
    add_issue(issues, manifest_counts.get("uniqueParticipants") == len({row.get("puuid") for row in rows}),
              "manifest uniqueParticipants differs from audited rows")
    filters = manifest.get("selectionFilters", {}) if isinstance(manifest.get("selectionFilters"), dict) else {}
    add_issue(issues, filters.get("queueId") == QUEUE_ID, "manifest queue filter differs")
    add_issue(issues, filters.get("roleField") == "teamPosition", "manifest role source differs")
    add_issue(issues, filters.get("minimumDurationSeconds") == MIN_DURATION, "manifest duration filter differs")
    add_issue(issues, filters.get("excludeEarlySurrenderRemakes") is True, "manifest remake filter is missing")
    add_issue(issues, filters.get("maximumAcceptedAppearancesPerPlayerPerTier") == MAX_APPEARANCES,
              "manifest appearance cap differs")
    add_issue(issues, manifest.get("labeling", {}).get("rankLabelMethod") == "seed-account-tier",
              "manifest label method differs")
    add_issue(issues, len(state.get("tierCompletedAt", {})) == len(TIERS), "not all tiers have completion timestamps")

    # Recompute category summaries from per-row metric values instead of trusting the stored summary.
    summary_categories = summary.get("categories", {}) if isinstance(summary.get("categories"), dict) else {}
    rows_by_category: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        rows_by_category[(row.get("tier"), row.get("role"))].append(row)
    for tier in TIERS:
        for role in ROLES:
            category = summary_categories.get(tier, {}).get(role, {})
            add_issue(issues, category.get("count") == TARGET, f"summary {tier}/{role} count differs")
            add_issue(issues, category.get("complete") is True, f"summary {tier}/{role} complete flag differs")
            for metric in METRICS:
                values = [row.get("derivedMetrics", {}).get(metric) for row in rows_by_category[(tier, role)]]
                numeric = [float(value) for value in values if number(value)]
                expected = {
                    "count": len(numeric),
                    "average": round(statistics.fmean(numeric), 6) if numeric else None,
                    "median": round(statistics.median(numeric), 6) if numeric else None,
                }
                actual = category.get("metrics", {}).get(metric, {})
                for key, value in expected.items():
                    add_issue(issues, equal_number(actual.get(key), value),
                              f"summary {tier}/{role}/{metric} {key} differs")

    credential_patterns = (
        re.compile(r"RGAPI-[A-Za-z0-9_-]{20,}"),
        re.compile(r"(?i)(?:riot[_ -]?api[_ -]?key|x-riot-token)\s*[:=]\s*[^,\s\"'}]+"),
    )
    scanned_files = 0
    credential_pattern_hits = 0
    for path in dataset.rglob("*"):
        if path.is_file() and path.suffix.lower() in {".json", ".csv", ".txt"}:
            scanned_files += 1
            content = path.read_text(encoding="utf-8", errors="replace")
            credential_pattern_hits += sum(len(pattern.findall(content)) for pattern in credential_patterns)
    add_issue(issues, credential_pattern_hits == 0, "credential-like values found in dataset artifacts; values withheld")

    request_stats = manifest.get("requestStats", {}) if isinstance(manifest.get("requestStats"), dict) else {}
    assignment_status_counts = Counter(
        assignment.get("status") for assignment in assignments.values() if isinstance(assignment, dict)
    )
    rejected_reason_counts = Counter(
        assignment.get("reason")
        for assignment in assignments.values()
        if isinstance(assignment, dict) and assignment.get("status") == "rejected"
    )
    bucket_jsons_complete = all(value == TARGET for value in bucket_json_counts.values())
    bucket_csvs_complete = all(value == TARGET for value in bucket_csv_counts.values())
    bucket_ids_all_match = all(bucket_ids_match.values()) and len(bucket_ids_match) == len(TIERS) * len(ROLES)

    return {
        "dataset": str(dataset),
        "decision": "PASS" if not issues else "FAIL",
        "issues": issues,
        "stateStatus": state.get("status"),
        "manifestStatus": manifest.get("status"),
        "summaryComplete": summary_overall.get("complete"),
        "stateRecordCount": len(records),
        "bucketJsonCounts": bucket_json_counts,
        "bucketCsvCounts": bucket_csv_counts,
        "bucketIdsMatch": bucket_ids_match,
        "allJsonBucketsHave50": bucket_jsons_complete,
        "allCsvBucketsHave50": bucket_csvs_complete,
        "allBucketRecordIdsMatch": bucket_ids_all_match,
        "auditedTierRoleCounts": tier_role_counts,
        "auditedTierTotals": actual_tier_counts,
        "recordCount": len(rows),
        "uniqueRecordIds": len(set(record_ids)),
        "uniqueMatchParticipants": len(set(match_participant_keys)),
        "uniqueMatchesInRecords": len(unique_match_ids),
        "acceptedMatchAssignments": len(accepted_assignment_ids),
        "acceptedMatchesRepresentedByRecords": len(record_match_ids & accepted_assignment_ids),
        "processedMatchAssignments": len(assignments),
        "processedMatchStatusCounts": dict(assignment_status_counts),
        "rejectedMatchReasonCounts": dict(rejected_reason_counts),
        "uniqueParticipants": len({row.get("puuid") for row in rows}),
        "rawDetailsReferenced": len(raw_cache),
        "rawDetailCacheCount": raw_detail_cache_count,
        "maxAppearanceInAnyTier": max(
            (count for tier in TIERS for count in tier_player_counts[tier].values()), default=0
        ),
        "credentialPatternHits": credential_pattern_hits,
        "credentialScanPass": credential_pattern_hits == 0,
        "summaryRecalculationPass": not any(issue.startswith("summary ") for issue in issues),
        "seedProvenancePass": not any(
            "seed" in issue.lower() or "provenance" in issue.lower() for issue in issues
        ),
        "rawParticipantTraceabilityPass": not any(
            issue.startswith("row[") and ("raw" in issue.lower() or "participant" in issue.lower())
            for issue in issues
        ),
        "requestStats": request_stats,
        "requestStatsCumulativeAcrossResumes": True,
        "lastRunStartedAt": manifest.get("lastRunStartedAt"),
        "lastRunFinishedAt": manifest.get("lastRunFinishedAt"),
        "lastRunElapsedSeconds": manifest.get("lastRunElapsedSeconds"),
        "scannedArtifactFileCount": scanned_files,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path, help="ranked-reference dataset directory")
    parser.add_argument("--report", type=Path, help="optional JSON report path")
    args = parser.parse_args()
    report = audit(args.dataset.expanduser().resolve())
    serialized = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.report:
        args.report.expanduser().resolve().write_text(serialized, encoding="utf-8")
    print(serialized, end="")
    return 0 if report["decision"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
