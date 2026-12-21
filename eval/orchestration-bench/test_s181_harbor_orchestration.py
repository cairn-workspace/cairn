"""Unit and integration tests for Cairn s181 Harbor orchestration benchmark."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from harbor.models.agent.context import AgentContext

from harbor_agents import CairnOrchestratedAgent, RunMetrics, SingleAgentHarness
from harvest_cairn import build_verify_cmd, classify_area, is_test_file
from runner import (
    TrialResult,
    check_regression,
    compute_equal_cost_comparison,
    load_manifests,
    run_benchmark,
)


def test_harbor_agent_names_and_context(tmp_path: Path) -> None:
    assert SingleAgentHarness.name() == "cairn-bench-single-agent"
    assert CairnOrchestratedAgent.name() == "cairn-bench-orchestrated"

    agent = SingleAgentHarness(
        logs_dir=tmp_path / "single",
        model_name="opencode-go/iceman-contributor-free",
        harness="opencode",
        max_budget_usd=0.5,
    )
    metrics = RunMetrics(
        arm="arm_a_single",
        harness="opencode",
        model_name="opencode-go/iceman-contributor-free",
        input_tokens=1200,
        output_tokens=300,
        cost_usd=0.12,
        wall_clock_sec=4.2,
        human_steps=1,
        max_budget_usd=0.5,
    )
    agent._persist_metrics(metrics)
    ctx = AgentContext()
    agent.populate_context_post_run(ctx)
    assert ctx.n_input_tokens == 1200
    assert ctx.n_output_tokens == 300
    assert ctx.cost_usd == 0.12
    assert ctx.metadata["arm"] == "arm_a_single"
    assert ctx.metadata["budget_exceeded"] is False


def test_parse_opencode_json_usage() -> None:
    jsonl = "\n".join(
        [
            json.dumps({"type": "step_start", "sessionID": "ses_1"}),
            json.dumps(
                {
                    "type": "step_finish",
                    "part": {
                        "cost": 0.015,
                        "tokens": {"input": 1000, "output": 45, "reasoning": 15, "cache": {"read": 200, "write": 50}},
                    },
                }
            ),
            json.dumps(
                {
                    "type": "step_finish",
                    "part": {
                        "cost": 0.025,
                        "tokens": {"input": 500, "output": 20, "reasoning": 0, "cache": {"read": 100, "write": 0}},
                    },
                }
            ),
        ]
    )
    in_tok, out_tok, cache_tok, cost, human_steps = SingleAgentHarness._parse_cli_usage(jsonl)
    assert in_tok == 1500
    assert out_tok == 80
    assert cache_tok == 350
    assert abs(cost - 0.04) < 1e-6
    assert human_steps == 1


def test_equal_cost_comparison_and_manifests() -> None:
    a = [
        TrialResult("t1", "set3_multi_part", "arm_a_single", "m", True, 10.0, 100, 50, 150, 0.2, 1, False, 1.0),
        TrialResult("t2", "set3_multi_part", "arm_a_single", "m", False, 12.0, 100, 50, 150, 0.2, 1, False, 1.0),
    ]
    b = [
        TrialResult("t1", "set3_multi_part", "arm_b_cairn", "m", True, 8.0, 120, 60, 180, 0.25, 1, False, 1.0),
        TrialResult("t2", "set3_multi_part", "arm_b_cairn", "m", True, 9.0, 120, 60, 180, 0.50, 1, False, 1.0),
    ]
    eq_capped = compute_equal_cost_comparison(a, b, equal_cost_budget_usd=0.30)
    assert eq_capped["arm_a_equal_cost_pass_rate"] == 0.5
    assert eq_capped["arm_b_equal_cost_pass_rate"] == 0.5
    assert eq_capped["equal_cost_delta"] == 0.0
    assert eq_capped["wall_clock_speedup"] > 1.0

    real_tasks = Path(__file__).resolve().parent / "tasks"
    sets = load_manifests(real_tasks)
    assert "set1_terminal_bench" in sets and len(sets["set1_terminal_bench"]) >= 5
    assert "set2_swe_bench" in sets and len(sets["set2_swe_bench"]) >= 5
    assert "set3_multi_part" in sets and len(sets["set3_multi_part"]) >= 20
    assert "set4_single_file" in sets and len(sets["set4_single_file"]) >= 5
    for t in sets["set1_terminal_bench"]:
        assert t.harbor_dataset.startswith("terminal-bench") and t.harbor_task_name and not t.setup_cmd
    for t in sets["set2_swe_bench"]:
        assert t.harbor_dataset.startswith("swebench-verified") and t.harbor_task_name and not t.setup_cmd


def test_harvest_helpers() -> None:
    assert is_test_file("apps/server/test/foo.test.ts") is True
    assert is_test_file("apps/server/src/foo.ts") is False
    assert classify_area("packages/shared/src/types.ts") == "packages/shared"
    assert classify_area("apps/server/src/index.ts") == "apps/server"
    assert build_verify_cmd(["apps/server/test/a.test.ts"]) == "pnpm vitest run apps/server/test/a.test.ts"


def test_runner_dry_run_and_regression(tmp_path: Path) -> None:
    tasks_dir = tmp_path / "tasks"
    tasks_dir.mkdir()
    sample_multi = [
        {
            "id": "cairn-multi-001",
            "set": "set3_multi_part",
            "fix_commit": "aaaa",
            "parent_commit": "bbbb",
            "subject": "test multi",
            "product_files": ["packages/shared/a.ts", "apps/server/b.ts"],
            "test_files": ["apps/server/test/b.test.ts"],
            "areas": ["apps/server", "packages/shared"],
            "prompt": "do it",
            "verify_cmd": "pnpm vitest run apps/server/test/b.test.ts",
        }
    ]
    (tasks_dir / "multi_part.json").write_text(json.dumps(sample_multi), encoding="utf-8")
    (tasks_dir / "single_file.json").write_text(json.dumps([]), encoding="utf-8")

    out_path = tmp_path / "results.json"
    report = asyncio.run(
        run_benchmark(
            repo=tmp_path,
            tasks_dir=tasks_dir,
            out_path=out_path,
            mode="pilot",
            model="claude-sonnet-5-5",
            dry_run=True,
        )
    )
    assert report.dry_run is True
    assert report.sets["set3_multi_part"]["task_count"] == 1
    assert out_path.exists()

    baseline = tmp_path / "baseline.json"
    baseline.write_text(
        json.dumps({"sets": {"set3_multi_part": {"arm_b_cairn": {"success_rate": 0.8}}}}),
        encoding="utf-8",
    )
    reg = check_regression(out_path, baseline, max_drop=0.05, open_issue=False)
    assert reg["ok"] is False
    assert reg["regressions"][0]["set"] == "set3_multi_part"


def test_check_regression_opens_auto_failure_issue(tmp_path: Path, monkeypatch) -> None:
    baseline = tmp_path / "baseline.json"
    current = tmp_path / "current.json"
    baseline.write_text(
        json.dumps({"sets": {"set3_multi_part": {"arm_b_cairn": {"success_rate": 0.75}}}}),
        encoding="utf-8",
    )
    current.write_text(
        json.dumps({"sets": {"set3_multi_part": {"arm_b_cairn": {"success_rate": 0.50}}}}),
        encoding="utf-8",
    )
    calls: list[list[str]] = []

    class FakeCompleted:
        def __init__(self, stdout: str) -> None:
            self.returncode = 0
            self.stdout = stdout
            self.stderr = ""

    def fake_run(cmd, **kwargs):
        calls.append(list(cmd))
        if cmd[:3] == ["gh", "issue", "list"]:
            return FakeCompleted("[]")
        return FakeCompleted("https://github.com/xiechimon/cairn/issues/9999\n")

    import runner as runner_mod

    monkeypatch.setattr(runner_mod.subprocess, "run", fake_run)
    reg = check_regression(current, baseline, max_drop=0.05, open_issue=True, github_repo="xiechimon/cairn")
    assert reg["ok"] is False
    assert reg["regressions"][0]["drop"] == 0.25
    assert reg["issue_url"] == "https://github.com/xiechimon/cairn/issues/9999"
    assert len(calls) == 2
    assert calls[0][:3] == ["gh", "issue", "list"]
    assert calls[1][:6] == ["gh", "issue", "create", "--repo", "xiechimon/cairn", "--label"]
    assert "auto:failure" in calls[0]


def test_failure_root_cause_and_task_difficulty_metadata() -> None:
    from runner import _classify_failure_root_cause, load_manifests

    assert _classify_failure_root_cause(True, None, False, 0.05) is None
    assert "ENOSPC" in (_classify_failure_root_cause(False, "No space left on device", False, 0.02) or "")
    assert "Budget" in (_classify_failure_root_cause(False, None, True, 1.25) or "")
    assert "zero tokens" in (_classify_failure_root_cause(False, None, False, 0.0) or "")

    tasks_dir = Path(__file__).resolve().parent / "tasks"
    sets = load_manifests(tasks_dir)
    assert len(sets["set1_terminal_bench"]) >= 15
    assert len(sets["set2_swe_bench"]) >= 10
    assert len(sets["set3_multi_part"]) >= 20
    assert len(sets["set4_single_file"]) >= 10
    for tasks in sets.values():
        for t in tasks:
            assert t.difficulty in {"easy", "medium", "hard"}



def test_check_regression_detects_throughput_drop_and_deduplicates(tmp_path: Path, monkeypatch) -> None:
    baseline = tmp_path / "baseline.json"
    tp_drop = tmp_path / "tp_drop.json"
    rate_drop = tmp_path / "rate_drop.json"
    base_obj = {
        "sets": {"set3_multi_part": {"arm_a_single": {"success_rate": 0.7}, "arm_b_cairn": {"success_rate": 0.8}}},
        "throughput": {
            "arm_a_single": {"passed": 5, "wall_clock_sec": 100.0, "tasks_per_min": 3.0},
            "arm_b_cairn": {"passed": 5, "wall_clock_sec": 80.0, "tasks_per_min": 3.75},
        },
    }
    baseline.write_text(json.dumps(base_obj), encoding="utf-8")
    tp_drop.write_text(
        json.dumps(
            {
                **base_obj,
                "throughput": {
                    "arm_a_single": base_obj["throughput"]["arm_a_single"],
                    "arm_b_cairn": {"passed": 3, "wall_clock_sec": 180.0, "tasks_per_min": 1.0},
                },
            }
        ),
        encoding="utf-8",
    )
    rate_drop.write_text(
        json.dumps(
            {
                **base_obj,
                "sets": {"set3_multi_part": {"arm_a_single": {"success_rate": 0.7}, "arm_b_cairn": {"success_rate": 0.5}}},
            }
        ),
        encoding="utf-8",
    )

    open_issues: list[dict[str, object]] = []
    creates: list[list[str]] = []

    class FakeRes:
        def __init__(self, stdout: str, returncode: int = 0) -> None:
            self.stdout = stdout
            self.stderr = ""
            self.returncode = returncode

    def fake_run(cmd, **kwargs):
        args = list(cmd)
        if args[:3] == ["gh", "issue", "list"]:
            return FakeRes(json.dumps(open_issues))
        if args[:3] == ["gh", "issue", "create"]:
            creates.append(args)
            title = args[args.index("--title") + 1] if "--title" in args else ""
            num = 1000 + len(open_issues) + 1
            url = f"https://github.com/xiechimon/cairn/issues/{num}"
            open_issues.append({"number": num, "title": title, "url": url, "state": "OPEN"})
            return FakeRes(url + "\n")
        return FakeRes("")

    import runner as runner_mod

    monkeypatch.setattr(runner_mod.subprocess, "run", fake_run)

    r1 = check_regression(tp_drop, baseline, open_issue=True, github_repo="xiechimon/cairn")
    assert r1["ok"] is False
    assert any(item.get("set") == "throughput" for item in r1["regressions"])

    r2 = check_regression(rate_drop, baseline, open_issue=True, github_repo="xiechimon/cairn")
    assert r2["ok"] is False

    r3 = check_regression(rate_drop, baseline, open_issue=True, github_repo="xiechimon/cairn")
    assert r3["ok"] is False
    assert r3.get("deduplicated") is True
    assert len(creates) == 2


def test_opencode_setup_bootstraps_cli_for_both_arms(tmp_path: Path, monkeypatch) -> None:
    import shutil

    class FakeExecResult:
        def __init__(self, return_code: int, stdout: str = "", stderr: str = "") -> None:
            self.return_code = return_code
            self.stdout = stdout
            self.stderr = stderr

    class FakeEnv:
        def __init__(self, *, upload_works: bool = True, install_works: bool = True) -> None:
            self.commands: list[str] = []
            self.uploads: list[tuple[str, str]] = []
            self.installed = False
            self.upload_works = upload_works
            self.install_works = install_works

        async def upload_file(self, source_path: Path | str, target_path: str) -> None:
            self.uploads.append((str(source_path), target_path))
            if self.upload_works:
                self.installed = True

        async def exec(self, command: str, timeout_sec: int = 30, env: dict[str, str] | None = None) -> FakeExecResult:
            self.commands.append(command)
            if command == "pwd":
                return FakeExecResult(0, str(tmp_path) + "\n")
            if "command -v opencode" in command:
                return FakeExecResult(0, "/usr/local/bin/opencode\n") if self.installed else FakeExecResult(1, "", "")
            if "chmod +x /usr/local/bin/opencode" in command:
                if self.upload_works:
                    return FakeExecResult(0, "opencode v2.4.1\n")
                return FakeExecResult(127, "", "cannot execute binary file")
            if "https://opencode.ai/install" in command:
                if self.install_works:
                    self.installed = True
                    return FakeExecResult(0, "opencode v2.4.1\n")
                return FakeExecResult(1, "", "network unreachable")
            return FakeExecResult(0, "")

    fake_bin = tmp_path / "host-opencode"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setattr(shutil, "which", lambda name: str(fake_bin) if name == "opencode" else None)

    env_a = FakeEnv(upload_works=True)
    arm_a = SingleAgentHarness(logs_dir=tmp_path / "a", model_name="opencode-go/iceman-contributor-free", harness="opencode")
    asyncio.run(arm_a.setup(env_a))
    assert env_a.uploads == [(str(fake_bin), "/usr/local/bin/opencode")]
    assert not any("https://opencode.ai/install" in c for c in env_a.commands)

    env_b = FakeEnv(upload_works=False, install_works=True)
    arm_b = CairnOrchestratedAgent(logs_dir=tmp_path / "b", model_name="opencode-go/iceman-contributor-free", harness="opencode")
    asyncio.run(arm_b.setup(env_b))
    assert any("https://opencode.ai/install" in c for c in env_b.commands)

    monkeypatch.setattr(shutil, "which", lambda _name: None)
    env_fail = FakeEnv(upload_works=False, install_works=False)
    try:
        asyncio.run(arm_a.setup(env_fail))
        raise AssertionError("Expected RuntimeError when OpenCode CLI install fails")
    except RuntimeError as exc:
        assert "Failed to install OpenCode CLI" in str(exc)


def test_opencode_commands_export_install_path_for_both_arms(tmp_path: Path) -> None:
    arm_a = SingleAgentHarness(logs_dir=tmp_path / "a", model_name="opencode-go/iceman-contributor-free", harness="opencode")
    arm_b = CairnOrchestratedAgent(logs_dir=tmp_path / "b", model_name="opencode-go/iceman-contributor-free", harness="opencode")
    cmd_a = arm_a._build_command("fix bug")
    cmd_b = arm_b._build_worker_cmd("fix bug", 0.5)
    for cmd in (cmd_a, cmd_b):
        assert "$HOME/.opencode/bin" in cmd
        assert "$HOME/.local/bin" in cmd
        assert "opencode run" in cmd
