"""Harbor benchmark runner for Cairn s181 (Arm A single-agent vs Arm B Cairn orchestrated)."""

from __future__ import annotations

import argparse
import asyncio
import atexit
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from harbor.models.agent.context import AgentContext

from harbor_agents import CairnOrchestratedAgent, RunMetrics, SingleAgentHarness
from harvest_cairn import TaskManifest

_ACTIVE_TEMP_DIRS: set[Path] = set()


def _cleanup_active_temp_dirs() -> None:
    for d in list(_ACTIVE_TEMP_DIRS):
        shutil.rmtree(d, ignore_errors=True)
        _ACTIVE_TEMP_DIRS.discard(d)


atexit.register(_cleanup_active_temp_dirs)


def _install_signal_cleanup() -> None:
    def _handler(signum: int, _frame: Any) -> None:
        _cleanup_active_temp_dirs()
        raise SystemExit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handler)
        except (ValueError, OSError):
            pass


@dataclass(slots=True)
class TrialResult:
    task_id: str
    set_name: str
    arm: str
    model: str
    passed: bool
    wall_clock_sec: float
    input_tokens: int
    output_tokens: int
    total_tokens: int
    cost_usd: float
    human_steps: int
    budget_exceeded: bool
    disk_mb: float
    error: str | None = None
    harbor_trial_id: str | None = None
    difficulty: str = "medium"
    failure_root_cause: str | None = None
    cairn_thread_id: str | None = None
    cairn_worker_ids: list[str] = field(default_factory=list)
    ui_dispatched: bool = False
    orchestration_trace: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _bench_tmpdir() -> Path:
    root = Path(os.environ.get("CAIRN_BENCH_TMPDIR") or (Path.home() / ".cache" / "cairn-bench-tmp"))
    root.mkdir(parents=True, exist_ok=True)
    return root


def _classify_failure_root_cause(
    passed: bool,
    error: str | None,
    budget_exceeded: bool,
    cost_usd: float,
    extra: dict[str, Any] | None = None,
) -> str | None:
    if passed:
        return None
    err_l = (error or "").lower()
    if budget_exceeded:
        return f"Budget ceiling exceeded (${cost_usd:.4f})"
    if "no space left on device" in err_l:
        return "Workspace disk/tmpfs exhausted (ENOSPC)"
    if "timed out" in err_l or "timeout" in err_l:
        return "Execution or verifier timed out"
    if "worker(s) failed" in err_l:
        return "Cairn worker session failed before shipping patch"
    if cost_usd == 0.0 and not error:
        return "Agent exited early with zero tokens/cost (unbilled or CLI error)"
    if "cannot find module" in err_l or "err_module_not_found" in err_l or "failed to resolve import" in err_l:
        return "Missing dependency/import mismatch in historical commit snapshot"
    if "assertionerror" in err_l or "expected" in err_l or "fail" in err_l:
        return "Verifier test assertions failed after agent edits"
    if error:
        first_line = next((ln.strip() for ln in error.splitlines() if ln.strip()), error[:120])
        return first_line[:160]
    if extra and extra.get("worker_count") == 0:
        return "Coordinator replied without dispatching a worker"
    return "Harbor verifier reward < 1.0 (patch incomplete or test failed)"


@dataclass(slots=True)
class ArmSummary:
    arm: str
    trials: int
    passed: int
    success_rate: float
    avg_wall_clock_sec: float
    total_wall_clock_sec: float
    total_tokens: int
    avg_tokens: float
    total_cost_usd: float
    avg_cost_usd: float
    avg_human_steps: float
    disk_mb: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(slots=True)
class BenchmarkReport:
    schema_version: str
    created_at: str
    mode: str
    model: str
    equal_cost_budget_usd: float | None
    dry_run: bool
    harbor_agents: list[str]
    sets: dict[str, dict[str, Any]]
    throughput: dict[str, Any] | None = None
    trials: list[dict[str, Any]] = field(default_factory=list)
    disk_mb_total: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class _LocalExecResult:
    def __init__(self, return_code: int, stdout: str, stderr: str) -> None:
        self.return_code = return_code
        self.stdout = stdout
        self.stderr = stderr


class LocalWorktreeEnvironment:
    """Minimal Harbor BaseEnvironment-compatible local git worktree runner."""

    def __init__(self, cwd: Path) -> None:
        self.cwd = cwd

    async def exec(
        self,
        command: str,
        timeout_sec: int = 1800,
        env: dict[str, str] | None = None,
    ) -> _LocalExecResult:
        proc_env = {
            **os.environ,
            "CAIRN_LOCAL_HEAVY": "1",
            "npm_config_verify_deps_before_run": "false",
            "pnpm_config_verify_deps_before_run": "false",
            "pnpm_config_offline": "true",
            "npm_config_offline": "true",
            **(env or {}),
        }
        proc = await asyncio.create_subprocess_shell(
            command,
            cwd=str(self.cwd),
            env=proc_env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        except TimeoutError:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await proc.communicate()
            return _LocalExecResult(124, "", f"Command timed out after {timeout_sec}s")
        return _LocalExecResult(
            proc.returncode or 0,
            stdout_b.decode("utf-8", errors="replace"),
            stderr_b.decode("utf-8", errors="replace"),
        )


def _dir_size_mb(path: Path) -> float:
    if not path.exists():
        return 0.0
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            fp = Path(root) / name
            try:
                total += fp.stat().st_size
            except OSError:
                pass
    return round(total / (1024 * 1024), 3)


def load_manifests(
    tasks_dir: Path,
    limit_per_set: int | None = None,
    sets_filter: set[str] | None = None,
) -> dict[str, list[TaskManifest]]:
    sets: dict[str, list[TaskManifest]] = {}
    for set_key, filename in (
        ("set1_terminal_bench", "terminal_bench.json"),
        ("set2_swe_bench", "swe_bench.json"),
        ("set3_multi_part", "multi_part.json"),
        ("set4_single_file", "single_file.json"),
    ):
        if sets_filter and set_key not in sets_filter:
            continue
        path = tasks_dir / filename
        if not path.exists():
            continue
        raw = json.loads(path.read_text(encoding="utf-8"))
        items = [TaskManifest(**item) for item in raw]
        if limit_per_set is not None:
            items = items[:limit_per_set]
        sets[set_key] = items
    return sets


def compute_equal_cost_comparison(
    arm_a_trials: list[TrialResult],
    arm_b_trials: list[TrialResult],
    equal_cost_budget_usd: float | None = None,
) -> dict[str, Any]:
    """Compare Arm A vs Arm B at an equal per-task cost ceiling."""
    n_a = len(arm_a_trials)
    n_b = len(arm_b_trials)
    if n_a == 0 or n_b == 0:
        return {
            "budget_usd": equal_cost_budget_usd,
            "arm_a_equal_cost_pass_rate": 0.0,
            "arm_b_equal_cost_pass_rate": 0.0,
            "equal_cost_delta": 0.0,
            "cost_ratio": None,
            "wall_clock_speedup": None,
        }
    max_a = max((t.cost_usd for t in arm_a_trials), default=0.0)
    max_b = max((t.cost_usd for t in arm_b_trials), default=0.0)
    ceiling = equal_cost_budget_usd if equal_cost_budget_usd is not None else max(max_a, max_b)

    a_pass = sum(1 for t in arm_a_trials if t.passed and (ceiling <= 0 or t.cost_usd <= ceiling))
    b_pass = sum(1 for t in arm_b_trials if t.passed and (ceiling <= 0 or t.cost_usd <= ceiling))
    a_rate = round(a_pass / n_a, 4)
    b_rate = round(b_pass / n_b, 4)

    a_cost = sum(t.cost_usd for t in arm_a_trials)
    b_cost = sum(t.cost_usd for t in arm_b_trials)
    a_wall = sum(t.wall_clock_sec for t in arm_a_trials) / n_a
    b_wall = sum(t.wall_clock_sec for t in arm_b_trials) / n_b
    return {
        "budget_usd": ceiling,
        "arm_a_equal_cost_pass_rate": a_rate,
        "arm_b_equal_cost_pass_rate": b_rate,
        "equal_cost_delta": round(b_rate - a_rate, 4),
        "cost_ratio": round(b_cost / a_cost, 3) if a_cost > 0 else None,
        "wall_clock_speedup": round(a_wall / b_wall, 3) if b_wall > 0 else None,
    }


def summarize_arm(arm: str, trials: list[TrialResult]) -> ArmSummary:
    n = len(trials)
    if n == 0:
        return ArmSummary(arm, 0, 0, 0.0, 0.0, 0.0, 0, 0.0, 0.0, 0.0, 0.0, 0.0)
    passed = sum(1 for t in trials if t.passed)
    total_wall = sum(t.wall_clock_sec for t in trials)
    total_tok = sum(t.total_tokens for t in trials)
    total_cost = sum(t.cost_usd for t in trials)
    total_steps = sum(t.human_steps for t in trials)
    total_disk = sum(t.disk_mb for t in trials)
    return ArmSummary(
        arm=arm,
        trials=n,
        passed=passed,
        success_rate=round(passed / n, 4),
        avg_wall_clock_sec=round(total_wall / n, 3),
        total_wall_clock_sec=round(total_wall, 3),
        total_tokens=total_tok,
        avg_tokens=round(total_tok / n, 1),
        total_cost_usd=round(total_cost, 6),
        avg_cost_usd=round(total_cost / n, 6),
        avg_human_steps=round(total_steps / n, 2),
        disk_mb=round(total_disk, 3),
    )


async def _run_harbor_dataset_trial(
    task: TaskManifest,
    arm: str,
    model: str,
    harness: str,
    budget_usd: float | None,
    timeout_sec: int,
    logs_root: Path,
) -> TrialResult:
    """Execute a genuine Harbor registry dataset task (Terminal-Bench 2.0 / SWE-bench Verified)."""
    bench_dir = Path(__file__).resolve().parent
    trial_logs = logs_root / task.set / arm / task.id
    if trial_logs.exists():
        shutil.rmtree(trial_logs, ignore_errors=True)
    trial_logs.mkdir(parents=True, exist_ok=True)
    job_name = f"{task.id}-{arm}"
    agent_spec = (
        "harbor_agents:SingleAgentHarness"
        if arm == "arm_a_single"
        else "harbor_agents:CairnOrchestratedAgent"
    )
    harbor_model = model if "/" in model else f"anthropic/{model}"
    env = os.environ.copy()
    existing_py = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{bench_dir}:{existing_py}" if existing_py else str(bench_dir)
    env["SINGLE_AGENT_HARNESS"] = harness
    if not env.get("ANTHROPIC_API_KEY") and env.get("SELF_USE_ANTHROPIC_API_KEY"):
        env["ANTHROPIC_API_KEY"] = env["SELF_USE_ANTHROPIC_API_KEY"]

    cmd = [
        "uv",
        "run",
        "harbor",
        "run",
        "-d",
        task.harbor_dataset,
        "-i",
        task.harbor_task_name,
        "-a",
        agent_spec,
        "-m",
        harbor_model,
        "-o",
        str(trial_logs),
        "--job-name",
        job_name,
        "-n",
        "1",
        "--yes",
    ]
    if budget_usd is not None:
        cmd.extend(["--ak", f"max_budget_usd={budget_usd}"])
    cmd.extend(["--ak", f"harness={harness}", "--ak", f"timeout_sec={timeout_sec}"])

    t0 = time.monotonic()
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        cwd=str(bench_dir),
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(
            proc.communicate(), timeout=timeout_sec + 300
        )
    except TimeoutError:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        await proc.communicate()
        return TrialResult(
            task_id=task.id,
            set_name=task.set,
            arm=arm,
            model=model,
            passed=False,
            wall_clock_sec=round(time.monotonic() - t0, 3),
            input_tokens=0,
            output_tokens=0,
            total_tokens=0,
            cost_usd=0.0,
            human_steps=1,
            budget_exceeded=False,
            disk_mb=_dir_size_mb(trial_logs),
            error=f"Harbor trial timed out after {timeout_sec + 300}s",
        )
    elapsed = round(time.monotonic() - t0, 3)
    (trial_logs / "harbor_stdout.log").write_text(
        stdout_b.decode("utf-8", errors="replace"), encoding="utf-8"
    )
    (trial_logs / "harbor_stderr.log").write_text(
        stderr_b.decode("utf-8", errors="replace"), encoding="utf-8"
    )

    job_dir = trial_logs / job_name
    trial_result_files = [
        p for p in job_dir.glob("*/result.json") if p.is_file()
    ]
    if not trial_result_files:
        return TrialResult(
            task_id=task.id,
            set_name=task.set,
            arm=arm,
            model=model,
            passed=False,
            wall_clock_sec=elapsed,
            input_tokens=0,
            output_tokens=0,
            total_tokens=0,
            cost_usd=0.0,
            human_steps=1,
            budget_exceeded=False,
            disk_mb=_dir_size_mb(trial_logs),
            error=(stderr_b.decode("utf-8", errors="replace") or stdout_b.decode("utf-8", errors="replace"))[-500:],
        )

    raw = json.loads(trial_result_files[0].read_text(encoding="utf-8"))
    trial_id = str(raw.get("id") or raw.get("trial_name") or "")
    rewards = (raw.get("verifier_result") or {}).get("rewards") or {}
    reward_val = float(rewards.get("reward") or 0.0)
    agent_res = raw.get("agent_result") or {}
    meta = agent_res.get("metadata") or {}
    in_tok = int(agent_res.get("n_input_tokens") or 0)
    out_tok = int(agent_res.get("n_output_tokens") or 0)
    cost_usd = float(agent_res.get("cost_usd") or 0.0)
    human_steps = int(meta.get("human_steps") or 1)
    budget_exceeded = bool(meta.get("budget_exceeded") or False)
    wall = float(meta.get("wall_clock_sec") or elapsed)
    exc_info = raw.get("exception_info")
    err = None
    if exc_info:
        err = str(exc_info)[:500]
    elif meta.get("error"):
        err = str(meta.get("error"))[:500]
    passed = reward_val >= 1.0 and not budget_exceeded and exc_info is None
    orch_trace = meta.get("orchestration_trace")
    if orch_trace is None:
        for orch_file in job_dir.glob("*/agent/orchestration.json"):
            try:
                orch_trace = json.loads(orch_file.read_text(encoding="utf-8")).get("orchestration_trace")
                break
            except Exception:
                pass
    return TrialResult(
        task_id=task.id,
        set_name=task.set,
        arm=arm,
        model=model,
        passed=passed,
        wall_clock_sec=round(wall, 3),
        input_tokens=in_tok,
        output_tokens=out_tok,
        total_tokens=in_tok + out_tok,
        cost_usd=round(cost_usd, 6),
        human_steps=human_steps,
        budget_exceeded=budget_exceeded,
        disk_mb=_dir_size_mb(trial_logs),
        error=err,
        harbor_trial_id=trial_id or None,
        difficulty=task.difficulty or "medium",
        failure_root_cause=_classify_failure_root_cause(passed, err, budget_exceeded, cost_usd, meta),
        cairn_thread_id=meta.get("thread_id"),
        cairn_worker_ids=list(meta.get("worker_session_ids") or []),
        ui_dispatched=bool(meta.get("ui_dispatched")),
        orchestration_trace=orch_trace,
    )


async def _run_single_trial(
    task: TaskManifest,
    arm: str,
    repo: Path,
    model: str,
    harness: str,
    verify_url: str | None,
    budget_usd: float | None,
    timeout_sec: int,
    logs_root: Path,
) -> TrialResult:
    if task.harbor_dataset and task.harbor_task_name:
        return await _run_harbor_dataset_trial(
            task, arm, model, harness, budget_usd, timeout_sec, logs_root
        )
    trial_logs = logs_root / task.set / arm / task.id
    trial_logs.mkdir(parents=True, exist_ok=True)
    wt_dir = Path(tempfile.mkdtemp(prefix=f"s181-{arm}-{task.id[:12]}-", dir=str(_bench_tmpdir())))
    _ACTIVE_TEMP_DIRS.add(wt_dir)
    is_git_worktree = bool(task.parent_commit)
    try:
        if is_git_worktree:
            # Materialize parent_commit as an isolated standalone git repo on `main`
            # (git worktrees share refs with the host repo, causing Cairn's daemon clone
            # to check out host `main` with slow .agents/setup instead of parent_commit).
            subprocess.run(
                [
                    "sh",
                    "-c",
                    f"git -C {shlex.quote(str(repo))} archive {shlex.quote(task.parent_commit)} | tar -x -C {shlex.quote(str(wt_dir))}",
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            npmrc = wt_dir / ".npmrc"
            existing_npmrc = npmrc.read_text(encoding="utf-8") if npmrc.exists() else ""
            if "verify-deps-before-run" not in existing_npmrc:
                prefix = "\n" if existing_npmrc and not existing_npmrc.endswith("\n") else ""
                existing_npmrc = f"{existing_npmrc}{prefix}verify-deps-before-run=false\n"
            if "offline=" not in existing_npmrc:
                prefix = "\n" if existing_npmrc and not existing_npmrc.endswith("\n") else ""
                existing_npmrc = f"{existing_npmrc}{prefix}offline=true\n"
            npmrc.write_text(existing_npmrc, encoding="utf-8")
            subprocess.run(["git", "-C", str(wt_dir), "init", "-q", "-b", "main"], check=True, capture_output=True, text=True)
            subprocess.run(["git", "-C", str(wt_dir), "config", "user.email", "bench@cairn.local"], check=True, capture_output=True, text=True)
            subprocess.run(["git", "-C", str(wt_dir), "config", "user.name", "Cairn Bench"], check=True, capture_output=True, text=True)
            exclude_file = wt_dir / ".git" / "info" / "exclude"
            exclude_file.parent.mkdir(parents=True, exist_ok=True)
            with exclude_file.open("a", encoding="utf-8") as fh:
                fh.write("\nnode_modules\n")
            subprocess.run(["git", "-C", str(wt_dir), "add", "-A"], check=True, capture_output=True, text=True)
            subprocess.run(
                ["git", "-C", str(wt_dir), "-c", "commit.gpgsign=false", "commit", "-qm", "baseline"],
                check=True,
                capture_output=True,
                text=True,
            )
            def _mirror_nm(src_dir: Path, dst_dir: Path, depth: int = 0) -> None:
                if not src_dir.is_dir():
                    return
                dst_dir.mkdir(parents=True, exist_ok=True)
                skip = {".vitest-cache", ".vite", ".vite-temp"}
                for entry in src_dir.iterdir():
                    if depth == 0 and entry.name in skip:
                        continue
                    dst_entry = dst_dir / entry.name
                    if dst_entry.exists() or dst_entry.is_symlink():
                        continue
                    if entry.is_symlink():
                        target = entry.resolve()
                        try:
                            rel_to_repo = target.relative_to(repo.resolve())
                            if "node_modules" not in rel_to_repo.parts and (wt_dir / rel_to_repo).exists():
                                dst_entry.symlink_to(wt_dir / rel_to_repo)
                                continue
                        except ValueError:
                            pass
                        dst_entry.symlink_to(target)
                    elif entry.is_dir():
                        if depth == 0 and entry.name.startswith("@"):
                            _mirror_nm(entry, dst_entry, depth + 1)
                        else:
                            dst_entry.symlink_to(entry.resolve())
                    else:
                        dst_entry.symlink_to(entry.resolve())

            for rel in (
                "node_modules",
                "apps/server/node_modules",
                "apps/daemon/node_modules",
                "apps/web/node_modules",
                "packages/shared/node_modules",
                "packages/oar-runtime/node_modules",
                "eval/node_modules",
            ):
                src = (repo / rel).resolve()
                dst = wt_dir / rel
                if src.exists() and dst.parent.exists() and not dst.exists():
                    _mirror_nm(src, dst)
        else:
            subprocess.run(["git", "-C", str(wt_dir), "init", "-b", "main"], check=True, capture_output=True, text=True)
            subprocess.run(["git", "-C", str(wt_dir), "config", "user.email", "bench@cairn.local"], check=True, capture_output=True, text=True)
            subprocess.run(["git", "-C", str(wt_dir), "config", "user.name", "Cairn Bench"], check=True, capture_output=True, text=True)
            if task.setup_cmd:
                subprocess.run(["bash", "-eu", "-c", task.setup_cmd], cwd=str(wt_dir), check=True, capture_output=True, text=True)
            subprocess.run(["git", "-C", str(wt_dir), "add", "-A"], check=True, capture_output=True, text=True)
            subprocess.run(["git", "-C", str(wt_dir), "commit", "--allow-empty", "-m", "baseline"], check=True, capture_output=True, text=True)
        env = LocalWorktreeEnvironment(wt_dir)
        ctx = AgentContext()
        if arm == "arm_a_single":
            agent: Any = SingleAgentHarness(
                logs_dir=trial_logs,
                model_name=model,
                harness=harness,  # type: ignore[arg-type]
                max_budget_usd=budget_usd,
                timeout_sec=timeout_sec,
            )
        else:
            agent = CairnOrchestratedAgent(
                logs_dir=trial_logs,
                model_name=model,
                harness=harness,  # type: ignore[arg-type]
                verify_url=verify_url,
                max_budget_usd=budget_usd,
                timeout_sec=timeout_sec,
            )
        await agent.setup(env)
        await agent.run(task.prompt, env, ctx)

        # Verify solution with task's targeted test command
        ver = await env.exec(task.verify_cmd, timeout_sec=300)
        metrics: RunMetrics | None = agent._load_metrics()
        passed = ver.return_code == 0 and (metrics is None or not metrics.budget_exceeded)
        disk_mb = _dir_size_mb(trial_logs)
        extra = metrics.extra if metrics and isinstance(metrics.extra, dict) else {}
        err_text = (
            metrics.error
            if metrics and metrics.error
            else ((ver.stderr or ver.stdout)[-400:] if not passed else None)
        )
        return TrialResult(
            task_id=task.id,
            set_name=task.set,
            arm=arm,
            model=model,
            passed=passed,
            wall_clock_sec=round(metrics.wall_clock_sec, 3) if metrics else 0.0,
            input_tokens=metrics.input_tokens if metrics else 0,
            output_tokens=metrics.output_tokens if metrics else 0,
            total_tokens=metrics.total_tokens if metrics else 0,
            cost_usd=round(metrics.cost_usd, 6) if metrics else 0.0,
            human_steps=metrics.human_steps if metrics else 1,
            budget_exceeded=metrics.budget_exceeded if metrics else False,
            disk_mb=disk_mb,
            error=err_text,
            difficulty=task.difficulty or "medium",
            failure_root_cause=_classify_failure_root_cause(
                passed,
                err_text,
                metrics.budget_exceeded if metrics else False,
                metrics.cost_usd if metrics else 0.0,
                extra,
            ),
            cairn_thread_id=extra.get("thread_id"),
            cairn_worker_ids=list(extra.get("worker_session_ids") or []),
            ui_dispatched=bool(extra.get("ui_dispatched")),
            orchestration_trace=extra.get("orchestration_trace"),
        )
    except Exception as exc:  # noqa: BLE001
        return TrialResult(
            task_id=task.id,
            set_name=task.set,
            arm=arm,
            model=model,
            passed=False,
            wall_clock_sec=0.0,
            input_tokens=0,
            output_tokens=0,
            total_tokens=0,
            cost_usd=0.0,
            human_steps=1,
            budget_exceeded=False,
            disk_mb=_dir_size_mb(trial_logs),
            error=str(exc)[:500],
            difficulty=task.difficulty or "medium",
            failure_root_cause=str(exc)[:160],
        )
    finally:
        shutil.rmtree(wt_dir, ignore_errors=True)
        _ACTIVE_TEMP_DIRS.discard(wt_dir)


async def run_benchmark(
    *,
    repo: Path,
    tasks_dir: Path,
    out_path: Path,
    mode: str,
    model: str,
    harness: str = "opencode",
    verify_url: str | None = None,
    equal_cost_budget_usd: float | None = 1.0,
    throughput_n: int | None = None,
    timeout_sec: int = 900,
    dry_run: bool = False,
    sets_filter: set[str] | None = None,
    concurrency: int = 5,
    resume: bool = False,
) -> BenchmarkReport:
    limit = 5 if mode == "pilot" else None
    sets_map = load_manifests(tasks_dir, limit_per_set=limit, sets_filter=sets_filter)
    harbor_agents = [SingleAgentHarness.name(), CairnOrchestratedAgent.name()]

    if dry_run:
        set_reports: dict[str, Any] = {}
        est_cost_per_trial = equal_cost_budget_usd or 0.5
        for set_name, tasks in sets_map.items():
            set_reports[set_name] = {
                "task_count": len(tasks),
                "estimated_max_cost_usd": round(len(tasks) * 2 * est_cost_per_trial, 2),
                "estimated_disk_mb": round(len(tasks) * 2 * 1.5, 2),
                "arm_a_single": ArmSummary("arm_a_single", 0, 0, 0.0, 0.0, 0.0, 0, 0.0, 0.0, 0.0, 0.0, 0.0).to_dict(),
                "arm_b_cairn": ArmSummary("arm_b_cairn", 0, 0, 0.0, 0.0, 0.0, 0, 0.0, 0.0, 0.0, 0.0, 0.0).to_dict(),
                "equal_cost_delta": 0.0,
            }
        report = BenchmarkReport(
            schema_version="s181.v1",
            created_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            mode=mode,
            model=model,
            equal_cost_budget_usd=equal_cost_budget_usd,
            dry_run=True,
            harbor_agents=harbor_agents,
            sets=set_reports,
            throughput={"concurrency": throughput_n, "dry_run": True} if throughput_n else None,
            trials=[],
            disk_mb_total=0.0,
        )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report.to_dict(), indent=2) + "\n", encoding="utf-8")
        return report

    logs_root = out_path.parent / "logs"
    existing_by_key: dict[tuple[str, str], TrialResult] = {}
    if resume and out_path.exists():
        try:
            prev = json.loads(out_path.read_text(encoding="utf-8"))
            for row in prev.get("trials") or []:
                tr = TrialResult(**row)
                existing_by_key[(tr.task_id, tr.arm)] = tr
        except Exception:
            existing_by_key = {}

    all_trials: list[TrialResult] = []
    set_reports: dict[str, Any] = {}
    write_lock = asyncio.Lock()

    def _flush_checkpoint(throughput_rep: dict[str, Any] | None = None) -> None:
        rep = BenchmarkReport(
            schema_version="s181.v1",
            created_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            mode=mode,
            model=model,
            equal_cost_budget_usd=equal_cost_budget_usd,
            dry_run=False,
            harbor_agents=harbor_agents,
            sets=set_reports,
            throughput=throughput_rep,
            trials=[t.to_dict() for t in list(existing_by_key.values())],
            disk_mb_total=_dir_size_mb(logs_root),
        )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(rep.to_dict(), indent=2) + "\n", encoding="utf-8")

    sem = asyncio.Semaphore(max(1, concurrency))

    async def _bounded_trial(task: TaskManifest, arm: str) -> TrialResult:
        cached = existing_by_key.get((task.id, arm))
        if cached is not None:
            return cached
        async with sem:
            res = await _run_single_trial(
                task, arm, repo, model, harness, verify_url, equal_cost_budget_usd, timeout_sec, logs_root
            )
            async with write_lock:
                existing_by_key[(task.id, arm)] = res
                _flush_checkpoint()
            return res

    for set_name, tasks in sets_map.items():
        arm_a_trials, arm_b_trials = await asyncio.gather(
            asyncio.gather(*[_bounded_trial(t, "arm_a_single") for t in tasks]),
            asyncio.gather(*[_bounded_trial(t, "arm_b_cairn") for t in tasks]),
        )
        arm_a_trials = list(arm_a_trials)
        arm_b_trials = list(arm_b_trials)
        all_trials.extend(arm_a_trials)
        all_trials.extend(arm_b_trials)
        sum_a = summarize_arm("arm_a_single", arm_a_trials)
        sum_b = summarize_arm("arm_b_cairn", arm_b_trials)
        eq_cost = compute_equal_cost_comparison(arm_a_trials, arm_b_trials, equal_cost_budget_usd)
        set_reports[set_name] = {
            "task_count": len(tasks),
            "arm_a_single": sum_a.to_dict(),
            "arm_b_cairn": sum_b.to_dict(),
            "equal_cost": eq_cost,
            "equal_cost_delta": eq_cost["equal_cost_delta"],
        }

    throughput_report: dict[str, Any] | None = None
    if throughput_n and throughput_n > 0:
        pool = [t for tasks in sets_map.values() for t in tasks][:throughput_n]
        t0 = time.monotonic()
        a_batch: list[TrialResult] = []
        for t in pool:
            a_batch.append(
                await _run_single_trial(
                    t, "arm_a_single", repo, model, harness, verify_url, equal_cost_budget_usd, timeout_sec, logs_root / "throughput"
                )
            )
        a_wall = round(time.monotonic() - t0, 3)
        t1 = time.monotonic()
        b_batch = await asyncio.gather(
            *[
                _run_single_trial(
                    t, "arm_b_cairn", repo, model, harness, verify_url, equal_cost_budget_usd, timeout_sec, logs_root / "throughput"
                )
                for t in pool
            ]
        )
        b_wall = round(time.monotonic() - t1, 3)
        a_passed = sum(1 for r in a_batch if r.passed)
        b_passed = sum(1 for r in b_batch if r.passed)
        a_tpm = round((a_passed / a_wall) * 60.0, 4) if a_wall > 0 else 0.0
        b_tpm = round((b_passed / b_wall) * 60.0, 4) if b_wall > 0 else 0.0
        throughput_report = {
            "concurrency": len(pool),
            "arm_a_wall_clock_sec": a_wall,
            "arm_b_wall_clock_sec": b_wall,
            "speedup_ratio": round(a_wall / b_wall, 3) if b_wall > 0 else None,
            "arm_a_passed": a_passed,
            "arm_b_passed": b_passed,
            "arm_a_single": {
                "passed": a_passed,
                "trials": len(pool),
                "wall_clock_sec": a_wall,
                "tasks_per_min": a_tpm,
            },
            "arm_b_cairn": {
                "passed": b_passed,
                "trials": len(pool),
                "wall_clock_sec": b_wall,
                "tasks_per_min": b_tpm,
            },
        }

    report = BenchmarkReport(
        schema_version="s181.v1",
        created_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        mode=mode,
        model=model,
        equal_cost_budget_usd=equal_cost_budget_usd,
        dry_run=False,
        harbor_agents=harbor_agents,
        sets=set_reports,
        throughput=throughput_report,
        trials=[t.to_dict() for t in all_trials],
        disk_mb_total=_dir_size_mb(logs_root),
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report.to_dict(), indent=2) + "\n", encoding="utf-8")
    return report


def _extract_arm_b_throughput(tp: dict[str, Any] | None) -> tuple[int | None, float | None]:
    if not isinstance(tp, dict) or not tp:
        return None, None
    arm_b = tp.get("arm_b_cairn")
    if isinstance(arm_b, dict):
        passed = arm_b.get("passed")
        wall = arm_b.get("wall_clock_sec")
        tpm = arm_b.get("tasks_per_min")
        if tpm is None and passed is not None and wall:
            tpm = (float(passed) / float(wall)) * 60.0
        return (int(passed) if passed is not None else None), (float(tpm) if tpm is not None else None)
    passed = tp.get("arm_b_passed")
    wall = tp.get("arm_b_wall_clock_sec")
    if passed is not None and wall:
        return int(passed), (float(passed) / float(wall)) * 60.0
    return (int(passed) if passed is not None else None), None


def check_regression(
    current_path: Path,
    baseline_path: Path,
    *,
    max_drop: float = 0.05,
    max_throughput_drop_ratio: float = 0.10,
    open_issue: bool = False,
    github_repo: str = "xiechimon/cairn",
) -> dict[str, Any]:
    """Compare current Arm B success_rate and throughput against baseline and optionally file a deduplicated auto:failure issue."""
    current = json.loads(current_path.read_text(encoding="utf-8"))
    baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
    regressions: list[dict[str, Any]] = []

    for set_name, cur_set in (current.get("sets") or {}).items():
        base_set = (baseline.get("sets") or {}).get(set_name)
        if not base_set:
            continue
        cur_rate = float(cur_set.get("arm_b_cairn", {}).get("success_rate", 0.0))
        base_rate = float(base_set.get("arm_b_cairn", {}).get("success_rate", 0.0))
        drop = round(base_rate - cur_rate, 4)
        if drop > max_drop:
            regressions.append(
                {
                    "kind": "success_rate",
                    "set": set_name,
                    "baseline_success_rate": base_rate,
                    "current_success_rate": cur_rate,
                    "drop": drop,
                }
            )

    base_passed, base_tpm = _extract_arm_b_throughput(baseline.get("throughput"))
    cur_passed, cur_tpm = _extract_arm_b_throughput(current.get("throughput"))
    tp_passed_dropped = base_passed is not None and cur_passed is not None and cur_passed < base_passed
    tp_rate_dropped = (
        base_tpm is not None
        and base_tpm > 0
        and cur_tpm is not None
        and ((base_tpm - cur_tpm) / base_tpm) > max_throughput_drop_ratio
    )
    if tp_passed_dropped or tp_rate_dropped:
        regressions.append(
            {
                "kind": "throughput",
                "set": "throughput",
                "baseline_passed": base_passed,
                "current_passed": cur_passed,
                "baseline_tasks_per_min": round(base_tpm, 4) if base_tpm is not None else None,
                "current_tasks_per_min": round(cur_tpm, 4) if cur_tpm is not None else None,
            }
        )

    issue_url: str | None = None
    deduplicated = False
    if regressions and open_issue:
        set_names = sorted({str(r["set"]) for r in regressions if r.get("kind") == "success_rate"})
        has_tp = any(r.get("kind") == "throughput" for r in regressions)
        parts: list[str] = []
        if set_names:
            parts.append(f"{len(set_names)} set(s): {','.join(set_names)}")
        if has_tp:
            parts.append("throughput")
        title = f"s181 orchestration benchmark regression ({'; '.join(parts)})"

        list_res = subprocess.run(
            ["gh", "issue", "list", "--repo", github_repo, "--label", "auto:failure", "--state", "open", "--json", "number,title,url"],
            capture_output=True,
            text=True,
        )
        if list_res.returncode == 0:
            try:
                existing = json.loads(list_res.stdout or "[]")
            except json.JSONDecodeError:
                existing = []
            if isinstance(existing, list):
                for item in existing:
                    if isinstance(item, dict) and item.get("title") == title:
                        issue_url = str(item.get("url") or "") or None
                        deduplicated = True
                        break

        if not deduplicated:
            body = (
                "Weekly orchestration benchmark detected a regression in Arm B (Cairn orchestrated):\n\n"
                + "```json\n"
                + json.dumps(regressions, indent=2)
                + "\n```\n"
            )
            res = subprocess.run(
                ["gh", "issue", "create", "--repo", github_repo, "--label", "auto:failure", "--title", title, "--body", body],
                capture_output=True,
                text=True,
            )
            if res.returncode == 0:
                issue_url = res.stdout.strip()

    return {
        "ok": len(regressions) == 0,
        "regressions": regressions,
        "issue_url": issue_url,
        "deduplicated": deduplicated,
    }

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Cairn s181 Harbor benchmark.")
    parser.add_argument("--repo", type=Path, default=Path("../.."))
    parser.add_argument("--tasks-dir", type=Path, default=Path("tasks"))
    parser.add_argument("--out", type=Path, default=Path("results.json"))
    parser.add_argument("--pilot", action="store_true", help="Run 5 tasks per set per arm")
    parser.add_argument("--full", action="store_true", help="Run all harvested tasks per arm")
    parser.add_argument("--throughput", type=int, default=None, help="Run N concurrent tasks per arm")
    parser.add_argument("--equal-cost-budget", type=float, default=1.0)
    parser.add_argument("--model", type=str, default="opencode-go/deepseek-v4.1-flash")
    parser.add_argument("--harness", choices=["opencode", "claude"], default="opencode")
    parser.add_argument("--verify-url", type=str, default=None)
    parser.add_argument("--timeout-sec", type=int, default=900)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--sets", type=str, default=None, help="Comma-separated set keys to run")
    parser.add_argument("--concurrency", type=int, default=5, help="Max concurrent trials")
    parser.add_argument("--resume", action="store_true", help="Resume from existing --out checkpoint")
    parser.add_argument("--check-regression", type=Path, default=None, help="Path to baseline results.json")
    parser.add_argument("--open-issue", action="store_true")
    args = parser.parse_args(argv)

    mode = "full" if args.full else "pilot"
    _install_signal_cleanup()
    sets_filter = {s.strip() for s in args.sets.split(",") if s.strip()} if args.sets else None
    report = asyncio.run(
        run_benchmark(
            repo=args.repo.resolve(),
            tasks_dir=args.tasks_dir,
            out_path=args.out,
            mode=mode,
            model=args.model,
            harness=args.harness,
            verify_url=args.verify_url,
            equal_cost_budget_usd=args.equal_cost_budget,
            throughput_n=args.throughput,
            timeout_sec=args.timeout_sec,
            dry_run=args.dry_run,
            sets_filter=sets_filter,
            concurrency=args.concurrency,
            resume=args.resume,
        )
    )
    output: dict[str, Any] = {
        "ok": True,
        "out": str(args.out),
        "mode": report.mode,
        "dry_run": report.dry_run,
        "harbor_agents": report.harbor_agents,
        "sets": {k: {"task_count": v["task_count"], "equal_cost_delta": v["equal_cost_delta"]} for k, v in report.sets.items()},
    }
    if args.check_regression is not None:
        reg = check_regression(args.out, args.check_regression, open_issue=args.open_issue)
        output["regression"] = reg
        print(json.dumps(output, indent=2))
        return 0 if reg["ok"] else 2
    print(json.dumps(output, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
