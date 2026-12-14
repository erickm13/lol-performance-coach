#!/usr/bin/env python3
"""Build offline ranked training references for the backend and collector."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from training_metrics import (
    DEFAULT_BENCHMARK,
    DEFAULT_CATALOG,
    DEFAULT_INPUT_DIR,
    TrainingMetricError,
    build_training_artifacts,
    verify_training_artifacts,
    _atomic_write_json,
)


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_VERIFICATION = ROOT / "output" / "verification" / "measurable-training" / "benchmarks" / "verification.json"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Build the offline expanded summary and sanitized backend benchmark artifact."
    )
    parser.add_argument("--input-dir", type=Path, default=DEFAULT_INPUT_DIR)
    parser.add_argument("--summary-output", type=Path, help="defaults to INPUT_DIR/summary.json")
    parser.add_argument("--benchmark-output", type=Path, default=DEFAULT_BENCHMARK)
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument(
        "--verify",
        action="store_true",
        help="check deterministic output, role eligibility, pooled deaths, source immutability and privacy before writing",
    )
    parser.add_argument("--verification-output", type=Path, default=DEFAULT_VERIFICATION)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        verification = None
        if args.verify:
            verification = verify_training_artifacts(args.input_dir, catalog_path=args.catalog)
            if not verification["passed"]:
                _atomic_write_json(args.verification_output, verification)
                failed = [name for name, result in verification["checks"].items() if not result]
                print(f"Verification failed: {', '.join(failed)}.", file=sys.stderr)
                return 1
        summary, benchmark = build_training_artifacts(
            args.input_dir,
            summary_path=args.summary_output,
            benchmark_path=args.benchmark_output,
            catalog_path=args.catalog,
            require_complete=True,
        )
        if verification is not None:
            verification["outputs"] = {
                "summary": str(args.summary_output or (args.input_dir / "summary.json")),
                "benchmark": str(args.benchmark_output),
                "contentSha256": benchmark["source"]["contentSha256"],
            }
            verification["checks"]["writtenContentMatchesVerifiedBuild"] = (
                benchmark["source"]["contentSha256"] == verification["source"]["contentSha256"]
            )
            verification["passed"] = all(verification["checks"].values())
            _atomic_write_json(args.verification_output, verification)
            if not verification["passed"]:
                print("Verification failed after writing the artifacts.", file=sys.stderr)
                return 1
        print(
            "Built training benchmark artifacts: "
            f"{summary['overall']['recordCount']} records, "
            f"{len(summary['metrics'])} metrics, "
            f"content {benchmark['source']['contentSha256']}."
        )
        if args.verify:
            print(f"Verification passed: {args.verification_output}.")
        return 0
    except TrainingMetricError as exc:
        print(f"Could not build training benchmarks: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
