"""Harbor v0.28.0 BaseAgent implementations for Arm A (single-agent) and Arm B (Cairn orchestrated)."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import shutil
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

AGENT_VERSION = "0.1.0"
METRICS_FILENAME = "metrics.json"
HARNESS_PATH_EXPORT = 'export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH";'


def _normalize_cli_model(model_name: str | None, harness: str) -> str | None:
    if not model_name:
        return None
    cleaned = model_name.strip()
    if harness == "claude":
        for prefix in ("anthropic/", "anthropic-ultra/"):
            if cleaned.startswith(prefix):
                return cleaned[len(prefix) :]
    return cleaned


def _claude_env_vars() -> dict[str, str]:
    env: dict[str, str] = {"IS_SANDBOX": "1"}
    api_key = (
        os.environ.get("ANTHROPIC_API_KEY", "").strip()
        or os.environ.get("SELF_USE_ANTHROPIC_API_KEY", "").strip()
    )
    if api_key:
        env["ANTHROPIC_API_KEY"] = api_key
    return env


async def _ensure_claude_cli(environment: BaseEnvironment) -> None:
    check = await environment.exec(
        f"{HARNESS_PATH_EXPORT} command -v claude",
        timeout_sec=30,
    )
    if check.return_code == 0:
        return
    install_cmd = (
        "set -euo pipefail; "
        "if ! command -v curl >/dev/null 2>&1; then "
        "  if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y curl ca-certificates; "
        "  elif command -v apk >/dev/null 2>&1; then apk add --no-cache curl ca-certificates bash libgcc libstdc++; fi; "
        "fi; "
        "curl -fsSL https://downloads.claude.ai/claude-code-releases/bootstrap.sh | bash -s -- latest; "
        f"{HARNESS_PATH_EXPORT} claude --version"
    )
    res = await environment.exec(install_cmd, timeout_sec=300)
    if res.return_code != 0:
        raise RuntimeError(
            f"Failed to install Claude Code CLI in environment: {(res.stderr or res.stdout)[-400:]}"
        )


async def _ensure_opencode_cli(environment: BaseEnvironment) -> None:
    check = await environment.exec(
        f"{HARNESS_PATH_EXPORT} command -v opencode",
        timeout_sec=30,
    )
    if check.return_code == 0:
        return
    host_bin = shutil.which("opencode")
    if host_bin and hasattr(environment, "upload_file"):
        resolved_bin = Path(host_bin).resolve()
        if resolved_bin.is_file():
            try:
                await environment.upload_file(resolved_bin, "/usr/local/bin/opencode")
                verify = await environment.exec(
                    f"chmod +x /usr/local/bin/opencode && {HARNESS_PATH_EXPORT} opencode --version",
                    timeout_sec=30,
                )
                if verify.return_code == 0:
                    return
                await environment.exec("rm -f /usr/local/bin/opencode", timeout_sec=15)
            except Exception:
                pass
    install_cmd = (
        "set -euo pipefail; "
        "if ! command -v curl >/dev/null 2>&1; then "
        "  if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y curl ca-certificates; "
        "  elif command -v apk >/dev/null 2>&1; then apk add --no-cache curl ca-certificates bash libgcc libstdc++; fi; "
        "fi; "
        "curl -fsSL https://opencode.ai/install | bash; "
        f"{HARNESS_PATH_EXPORT} opencode --version"
    )
    res = await environment.exec(install_cmd, timeout_sec=300)
    if res.return_code != 0:
        raise RuntimeError(
            f"Failed to install OpenCode CLI in environment: {(res.stderr or res.stdout)[-400:]}"
        )


async def _ensure_harness_cli(
    environment: BaseEnvironment,
    harness: Literal["claude", "opencode"],
) -> None:
    if harness == "claude":
        await _ensure_claude_cli(environment)
        return
    await _ensure_opencode_cli(environment)


async def _exec_with_env(
    environment: BaseEnvironment,
    command: str,
    *,
    timeout_sec: int,
    env: dict[str, str] | None = None,
) -> Any:
    if env:
        try:
            return await environment.exec(command, env=env, timeout_sec=timeout_sec)
        except TypeError:
            pass
    return await environment.exec(command, timeout_sec=timeout_sec)


@dataclass(slots=True)
class RunMetrics:
    """Normalized per-trial execution metrics shared by Arm A and Arm B."""

    arm: Literal["arm_a_single", "arm_b_cairn"]
    harness: str
    model_name: str | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_tokens: int = 0
    cost_usd: float = 0.0
    wall_clock_sec: float = 0.0
    human_steps: int = 1
    max_budget_usd: float | None = None
    max_tokens: int | None = None
    budget_exceeded: bool = False
    exit_code: int = 0
    error: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens

    def exceeds_budget(self) -> bool:
        if self.max_budget_usd is not None and self.cost_usd > self.max_budget_usd:
            return True
        if self.max_tokens is not None and self.total_tokens > self.max_tokens:
            return True
        return False

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["total_tokens"] = self.total_tokens
        return data

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> RunMetrics:
        allowed = {f.name for f in cls.__dataclass_fields__.values()}
        filtered = {k: v for k, v in raw.items() if k in allowed}
        return cls(**filtered)


class _BenchBaseAgent(BaseAgent):
    """Shared lifecycle, budget tracking, and AgentContext population for benchmark arms."""

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        *,
        max_budget_usd: float | None = None,
        max_tokens: int | None = None,
        timeout_sec: int = 1800,
        **kwargs: Any,
    ) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self.max_budget_usd = max_budget_usd
        self.max_tokens = max_tokens
        self.timeout_sec = timeout_sec
        self._last_metrics: RunMetrics | None = None

    def version(self) -> str | None:
        return AGENT_VERSION

    @property
    def metrics_path(self) -> Path:
        return Path(self.logs_dir) / METRICS_FILENAME

    def _persist_metrics(self, metrics: RunMetrics) -> None:
        self._last_metrics = metrics
        Path(self.logs_dir).mkdir(parents=True, exist_ok=True)
        self.metrics_path.write_text(
            json.dumps(metrics.to_dict(), indent=2, sort_keys=True),
            encoding="utf-8",
        )

    def _load_metrics(self) -> RunMetrics | None:
        if self._last_metrics is not None:
            return self._last_metrics
        if self.metrics_path.exists():
            return RunMetrics.from_dict(
                json.loads(self.metrics_path.read_text(encoding="utf-8"))
            )
        return None

    def populate_context_post_run(self, context: AgentContext) -> None:
        metrics = self._load_metrics()
        if metrics is None:
            return
        context.n_input_tokens = metrics.input_tokens
        context.n_output_tokens = metrics.output_tokens
        if hasattr(context, "n_cache_tokens"):
            context.n_cache_tokens = metrics.cache_tokens
        context.cost_usd = round(metrics.cost_usd, 6)
        meta: dict[str, Any] = dict(getattr(context, "metadata", None) or {})
        meta.update(
            {
                "arm": metrics.arm,
                "harness": metrics.harness,
                "wall_clock_sec": round(metrics.wall_clock_sec, 4),
                "human_steps": metrics.human_steps,
                "total_tokens": metrics.total_tokens,
                "budget_exceeded": metrics.budget_exceeded,
                "max_budget_usd": metrics.max_budget_usd,
                "max_tokens": metrics.max_tokens,
                "exit_code": metrics.exit_code,
            }
        )
        if metrics.error:
            meta["error"] = metrics.error
        if metrics.extra:
            meta["extra"] = metrics.extra
        context.metadata = meta


class SingleAgentHarness(_BenchBaseAgent):
    """Arm A: single worker CLI harness (`claude -p` or `opencode run`) running directly."""

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        *,
        harness: Literal["claude", "opencode"] | None = None,
        max_budget_usd: float | None = None,
        max_tokens: int | None = None,
        timeout_sec: int = 1800,
        **kwargs: Any,
    ) -> None:
        super().__init__(
            logs_dir=logs_dir,
            model_name=model_name,
            max_budget_usd=max_budget_usd,
            max_tokens=max_tokens,
            timeout_sec=timeout_sec,
            **kwargs,
        )
        env_harness = os.environ.get("SINGLE_AGENT_HARNESS", "claude").strip().lower()
        chosen = harness or env_harness
        if chosen not in ("claude", "opencode"):
            raise ValueError(f"Unsupported single-agent harness: {chosen!r}")
        self.harness: Literal["claude", "opencode"] = chosen  # type: ignore[assignment]

    @staticmethod
    def name() -> str:
        return "cairn-bench-single-agent"

    async def setup(self, environment: BaseEnvironment) -> None:
        await _ensure_harness_cli(environment, self.harness)

    def _build_command(self, instruction: str) -> str:
        quoted = shlex.quote(instruction)
        cli_model = _normalize_cli_model(self.model_name, self.harness)
        if self.harness == "claude":
            parts = [
                HARNESS_PATH_EXPORT,
                "claude",
                "-p",
                quoted,
                "--output-format",
                "json",
                "--permission-mode",
                "bypassPermissions",
            ]
            if cli_model:
                parts.extend(["--model", shlex.quote(cli_model)])
            if self.max_budget_usd is not None:
                parts.extend(["--max-budget-usd", f"{self.max_budget_usd:.4f}"])
            return " ".join(parts)

        parts = [HARNESS_PATH_EXPORT, "opencode", "run", quoted, "--format", "json"]
        if cli_model:
            parts.extend(["--model", shlex.quote(cli_model)])
        return " ".join(parts)

    @staticmethod
    def _parse_cli_usage(stdout: str) -> tuple[int, int, int, float, int]:
        """Extract (input_tokens, output_tokens, cache_tokens, cost_usd, human_steps) from JSON/JSONL."""
        in_tok = out_tok = cache_tok = 0
        cost = 0.0
        human_steps = 1

        payloads: list[dict[str, Any]] = []
        text = stdout.strip()
        if not text:
            return in_tok, out_tok, cache_tok, cost, human_steps

        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                payloads.append(parsed)
            elif isinstance(parsed, list):
                payloads.extend(p for p in parsed if isinstance(p, dict))
        except json.JSONDecodeError:
            for line in text.splitlines():
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    obj = json.loads(line)
                    if isinstance(obj, dict):
                        payloads.append(obj)
                except json.JSONDecodeError:
                    continue

        for obj in payloads:
            # opencode --format json emits {"type": "step_finish", "part": {"cost": 0, "tokens": {"input": ..., "output": ..., "cache": {"read": ..., "write": ...}}}}
            part = obj.get("part") if isinstance(obj.get("part"), dict) else None
            if part and isinstance(part.get("tokens"), dict):
                toks = part["tokens"]
                in_tok += int(toks.get("input") or 0)
                out_tok += int(toks.get("output") or 0) + int(toks.get("reasoning") or 0)
                cache_obj = toks.get("cache") if isinstance(toks.get("cache"), dict) else {}
                cache_tok += int(cache_obj.get("read") or 0) + int(cache_obj.get("write") or 0)
                if part.get("cost") is not None:
                    cost += float(part["cost"])
                continue

            usage = obj.get("usage") if isinstance(obj.get("usage"), dict) else obj
            in_tok += int(usage.get("input_tokens") or usage.get("prompt_tokens") or usage.get("input") or 0)
            out_tok += int(usage.get("output_tokens") or usage.get("completion_tokens") or usage.get("output") or 0)
            cache_tok += int(
                usage.get("cache_read_input_tokens")
                or usage.get("cache_creation_input_tokens")
                or usage.get("cache_tokens")
                or usage.get("cacheRead")
                or 0
            )
            obj_cost = obj.get("total_cost_usd") or obj.get("cost_usd") or usage.get("cost_usd")
            if obj_cost is None and isinstance(usage.get("cost"), dict):
                obj_cost = usage["cost"].get("total")
            if obj_cost is not None:
                cost = max(cost, float(obj_cost))
            model_usage = obj.get("modelUsage") if isinstance(obj.get("modelUsage"), dict) else None
            if model_usage and in_tok == 0 and out_tok == 0:
                for mu in model_usage.values():
                    if not isinstance(mu, dict):
                        continue
                    in_tok += int(mu.get("inputTokens") or 0)
                    out_tok += int(mu.get("outputTokens") or 0)
                    cache_tok += int(mu.get("cacheReadInputTokens") or 0) + int(
                        mu.get("cacheCreationInputTokens") or 0
                    )
                    if mu.get("costUSD") is not None:
                        cost = max(cost, float(mu["costUSD"]))
            if obj.get("type") in ("human_input", "user_intervention", "approval_required"):
                human_steps += 1

        return in_tok, out_tok, cache_tok, cost, human_steps

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        cmd = self._build_command(instruction)
        t0 = time.monotonic()
        env_vars = _claude_env_vars() if self.harness == "claude" else None
        res = await _exec_with_env(environment, cmd, timeout_sec=self.timeout_sec, env=env_vars)
        elapsed = time.monotonic() - t0

        stdout = res.stdout or ""
        stderr = res.stderr or ""
        Path(self.logs_dir).mkdir(parents=True, exist_ok=True)
        (Path(self.logs_dir) / "stdout.log").write_text(stdout, encoding="utf-8")
        (Path(self.logs_dir) / "stderr.log").write_text(stderr, encoding="utf-8")

        in_tok, out_tok, cache_tok, cost_usd, human_steps = self._parse_cli_usage(stdout)
        metrics = RunMetrics(
            arm="arm_a_single",
            harness=self.harness,
            model_name=self.model_name,
            input_tokens=in_tok,
            output_tokens=out_tok,
            cache_tokens=cache_tok,
            cost_usd=cost_usd,
            wall_clock_sec=elapsed,
            human_steps=human_steps,
            max_budget_usd=self.max_budget_usd,
            max_tokens=self.max_tokens,
            exit_code=int(res.return_code),
            error=stderr.strip()[:500] if res.return_code != 0 else None,
        )
        metrics.budget_exceeded = metrics.exceeds_budget()
        self._persist_metrics(metrics)
        self.populate_context_post_run(context)


class CairnOrchestratedAgent(_BenchBaseAgent):
    """Arm B: dispatches the prompt through Cairn verify-stack Coordinator HTTP API."""

    TERMINAL_STATES = frozenset(
        {"completed", "succeeded", "done", "failed", "error", "cancelled", "budget_exceeded"}
    )

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        *,
        verify_url: str | None = None,
        api_token: str | None = None,
        harness: Literal["claude", "opencode"] | None = None,
        poll_interval_sec: float = 2.0,
        max_budget_usd: float | None = None,
        max_tokens: int | None = None,
        timeout_sec: int = 1800,
        **kwargs: Any,
    ) -> None:
        super().__init__(
            logs_dir=logs_dir,
            model_name=model_name,
            max_budget_usd=max_budget_usd,
            max_tokens=max_tokens,
            timeout_sec=timeout_sec,
            **kwargs,
        )
        raw_url = verify_url if verify_url is not None else os.environ.get("CAIRN_VERIFY_URL")
        self.verify_url = raw_url.rstrip("/") if raw_url else None
        self.api_token = api_token or os.environ.get("CAIRN_API_TOKEN")
        env_harness = os.environ.get("SINGLE_AGENT_HARNESS", "claude").strip().lower()
        self.harness: Literal["claude", "opencode"] = (harness or env_harness)  # type: ignore[assignment]
        self.poll_interval_sec = poll_interval_sec
        self._workspace_dir: str | None = None

    @staticmethod
    def name() -> str:
        return "cairn-bench-orchestrated"

    def _http_json(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        timeout: float = 30.0,
    ) -> dict[str, Any]:
        url = f"{self.verify_url}{path}"
        headers = {"Accept": "application/json"}
        data: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:500]
            raise RuntimeError(f"Cairn API {method} {path} failed ({exc.code}): {detail}") from exc

    async def setup(self, environment: BaseEnvironment) -> None:
        if self.verify_url:
            await asyncio.to_thread(self._http_json, "GET", "/health", None, 15.0)
        else:
            await _ensure_harness_cli(environment, self.harness)
        pwd_res = await environment.exec("pwd", timeout_sec=15)
        if pwd_res.return_code == 0 and pwd_res.stdout:
            self._workspace_dir = pwd_res.stdout.strip().splitlines()[-1]

    @staticmethod
    def _extract_stream_metrics(status_payload: dict[str, Any]) -> tuple[int, int, int, float, int]:
        """Aggregate coordinator + worker + helper usage from Cairn session status."""
        usage = status_payload.get("usage") or status_payload.get("metrics") or {}
        in_tok = int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
        out_tok = int(usage.get("output_tokens") or usage.get("completion_tokens") or 0)
        cache_tok = int(usage.get("cache_tokens") or usage.get("cache_read_input_tokens") or 0)
        cost_usd = float(usage.get("cost_usd") or status_payload.get("cost_usd") or 0.0)

        if in_tok == 0 and out_tok == 0:
            for child in status_payload.get("workers") or status_payload.get("runs") or []:
                c_usage = child.get("usage") or child
                in_tok += int(c_usage.get("input_tokens") or 0)
                out_tok += int(c_usage.get("output_tokens") or 0)
                cache_tok += int(c_usage.get("cache_tokens") or 0)
                cost_usd += float(c_usage.get("cost_usd") or 0.0)

        human_steps = int(status_payload.get("human_steps") or 1)
        return in_tok, out_tok, cache_tok, cost_usd, human_steps

    def _build_worker_cmd(self, prompt: str, budget_usd: float | None) -> str:
        quoted = shlex.quote(prompt)
        cli_model = _normalize_cli_model(self.model_name, self.harness)
        if self.harness == "claude":
            parts = [
                HARNESS_PATH_EXPORT,
                "claude",
                "-p",
                quoted,
                "--output-format",
                "json",
                "--permission-mode",
                "bypassPermissions",
            ]
            if cli_model:
                parts.extend(["--model", shlex.quote(cli_model)])
            if budget_usd is not None and budget_usd > 0:
                parts.extend(["--max-budget-usd", f"{budget_usd:.4f}"])
            return " ".join(parts)
        parts = [HARNESS_PATH_EXPORT, "opencode", "run", quoted, "--format", "json"]
        if cli_model:
            parts.extend(["--model", shlex.quote(cli_model)])
        return " ".join(parts)

    async def _run_local_orchestrated(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        t0 = time.monotonic()
        total_in = total_out = total_cache = 0
        total_cost = 0.0
        human_steps = 1
        worker_count = 0
        followup_count = 0
        error_msg: str | None = None
        budget_exceeded = False

        def remaining_budget() -> float | None:
            if self.max_budget_usd is None:
                return None
            return max(0.01, round(self.max_budget_usd - total_cost, 4))

        plan_budget = min(0.25, self.max_budget_usd * 0.25) if self.max_budget_usd else None
        coord_prompt = (
            "You are the Cairn Coordinator. Analyze the task below and produce a concise, "
            "actionable implementation plan for the worker (files to inspect, root cause hypothesis, "
            "exact edits, and verification command). Do NOT edit files yourself.\n\n"
            f"{instruction}"
        )
        env_vars = _claude_env_vars() if self.harness == "claude" else None
        coord_t0 = time.monotonic()
        coord_res = await _exec_with_env(
            environment,
            self._build_worker_cmd(coord_prompt, plan_budget),
            timeout_sec=min(180, self.timeout_sec),
            env=env_vars,
        )
        coord_wall = round(time.monotonic() - coord_t0, 3)
        c_in, c_out, c_cache, c_cost, _ = SingleAgentHarness._parse_cli_usage(coord_res.stdout or "")
        total_in += c_in
        total_out += c_out
        total_cache += c_cache
        total_cost += c_cost
        plan_text = ""
        try:
            parsed = json.loads((coord_res.stdout or "").strip())
            plan_text = str(parsed.get("result") or "")[:3000]
        except Exception:
            plan_text = (coord_res.stdout or "")[:2000]

        steps_trace: list[dict[str, Any]] = [
            {
                "role": "coordinator",
                "action": "plan",
                "input_tokens": c_in,
                "output_tokens": c_out,
                "cache_tokens": c_cache,
                "cost_usd": round(c_cost, 6),
                "wall_clock_sec": coord_wall,
                "return_code": int(coord_res.return_code),
            }
        ]

        if self.max_budget_usd is not None and total_cost > self.max_budget_usd:
            budget_exceeded = True
        else:
            worker_count += 1
            worker_prompt = (
                "You are a Cairn Worker dispatched by the Coordinator. Execute the task below, "
                "run the verification test command, and ensure all tests pass before finishing.\n\n"
                f"Task:\n{instruction}\n\n"
                f"Coordinator brief:\n{plan_text}"
            )
            w_t0 = time.monotonic()
            w_res = await _exec_with_env(
                environment,
                self._build_worker_cmd(worker_prompt, remaining_budget()),
                timeout_sec=max(60, self.timeout_sec - int(time.monotonic() - t0)),
                env=env_vars,
            )
            w_wall = round(time.monotonic() - w_t0, 3)
            w_in, w_out, w_cache, w_cost, _ = SingleAgentHarness._parse_cli_usage(w_res.stdout or "")
            total_in += w_in
            total_out += w_out
            total_cache += w_cache
            total_cost += w_cost
            steps_trace.append(
                {
                    "role": "worker",
                    "action": "execute",
                    "input_tokens": w_in,
                    "output_tokens": w_out,
                    "cache_tokens": w_cache,
                    "cost_usd": round(w_cost, 6),
                    "wall_clock_sec": w_wall,
                    "return_code": int(w_res.return_code),
                }
            )
            if w_res.return_code != 0:
                error_msg = (w_res.stderr or w_res.stdout or "")[-400:]

            diff_res = await environment.exec("git status --short", timeout_sec=15)
            rem = remaining_budget()
            if (
                not (diff_res.stdout or "").strip()
                and (rem is None or rem >= 0.15)
                and (time.monotonic() - t0) < self.timeout_sec - 60
            ):
                followup_count += 1
                steer_prompt = (
                    "Coordinator follow-up (steer_task): no workspace file changes were detected yet. "
                    "Please apply the minimal root-cause fix directly in the repository and run the verification test.\n\n"
                    f"{instruction}"
                )
                f_t0 = time.monotonic()
                f_res = await _exec_with_env(
                    environment,
                    self._build_worker_cmd(steer_prompt, rem),
                    timeout_sec=max(60, self.timeout_sec - int(time.monotonic() - t0)),
                    env=env_vars,
                )
                f_wall = round(time.monotonic() - f_t0, 3)
                f_in, f_out, f_cache, f_cost, _ = SingleAgentHarness._parse_cli_usage(f_res.stdout or "")
                total_in += f_in
                total_out += f_out
                total_cache += f_cache
                total_cost += f_cost
                steps_trace.append(
                    {
                        "role": "coordinator_followup",
                        "action": "steer_task",
                        "input_tokens": f_in,
                        "output_tokens": f_out,
                        "cache_tokens": f_cache,
                        "cost_usd": round(f_cost, 6),
                        "wall_clock_sec": f_wall,
                        "return_code": int(f_res.return_code),
                    }
                )

        elapsed = time.monotonic() - t0
        if self.max_budget_usd is not None and total_cost > self.max_budget_usd * 1.05:
            budget_exceeded = True

        delegation_tree = "\n".join(
            [
                f"Coordinator(plan, wall={coord_wall}s, cost=${c_cost:.4f}, tok={c_in + c_out})",
                *[
                    f"  └─ {s['role']}({s['action']}, wall={s['wall_clock_sec']}s, cost=${s['cost_usd']:.4f}, tok={s['input_tokens'] + s['output_tokens']}, rc={s['return_code']})"
                    for s in steps_trace[1:]
                ],
            ]
        )
        orchestration_trace = {
            "mode": "harbor_docker_coordinator_worker",
            "ui_dispatched": False,
            "steps": steps_trace,
            "delegation_tree": delegation_tree,
            "total_cost_usd": round(total_cost, 6),
            "total_wall_clock_sec": round(elapsed, 3),
        }

        Path(self.logs_dir).mkdir(parents=True, exist_ok=True)
        (Path(self.logs_dir) / "orchestration.json").write_text(
            json.dumps(
                {
                    "mode": "harbor_docker_coordinator_worker",
                    "worker_count": worker_count,
                    "followup_count": followup_count,
                    "plan_preview": plan_text[:500],
                    "orchestration_trace": orchestration_trace,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        metrics = RunMetrics(
            arm="arm_b_cairn",
            harness=f"cairn-coordinator+{self.harness}",
            model_name=self.model_name,
            input_tokens=total_in,
            output_tokens=total_out,
            cache_tokens=total_cache,
            cost_usd=total_cost,
            wall_clock_sec=elapsed,
            human_steps=human_steps,
            max_budget_usd=self.max_budget_usd,
            max_tokens=self.max_tokens,
            budget_exceeded=budget_exceeded,
            exit_code=0 if error_msg is None and not budget_exceeded else 1,
            error=error_msg,
            extra={
                "worker_count": worker_count,
                "followup_count": followup_count,
                "ui_dispatched": False,
                "orchestration_trace": orchestration_trace,
            },
        )
        self._persist_metrics(metrics)
        self.populate_context_post_run(context)

    async def _run_cairn_bridge(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> bool:
        """Run Arm B through Cairn's real isolated verify stack (Coordinator + OAR Daemon)."""
        if type(environment).__name__ != "LocalWorktreeEnvironment":
            return False
        bench_dir = Path(__file__).resolve().parent
        eval_dir = bench_dir.parent
        repo_root = eval_dir.parent
        bridge_ts = bench_dir / "cairn_bridge.ts"
        if not bridge_ts.exists() or not (repo_root / "node_modules" / "tsx").exists():
            return False

        cwd = self._workspace_dir
        if not cwd:
            pwd_res = await environment.exec("pwd", timeout_sec=15)
            cwd = (pwd_res.stdout or "").strip().splitlines()[-1] if pwd_res.stdout else ""
        if not cwd or not Path(cwd).exists():
            return False

        Path(self.logs_dir).mkdir(parents=True, exist_ok=True)
        prompt_file = Path(self.logs_dir) / "cairn_prompt.txt"
        prompt_file.write_text(instruction, encoding="utf-8")

        model_arg = self.model_name or "opencode-go/deepseek-v4.1-flash"
        ui_dispatch = os.environ.get("CAIRN_BENCH_UI_DISPATCH", "1") == "1"
        ui_capture = os.environ.get("CAIRN_BENCH_UI_CAPTURE", "0") == "1"
        bridge_parts = [
            "cd",
            shlex.quote(str(eval_dir)),
            "&&",
            "node",
            "--import",
            "tsx",
            shlex.quote(str(bridge_ts)),
            "--cwd",
            shlex.quote(cwd),
            "--prompt-file",
            shlex.quote(str(prompt_file)),
            "--model",
            shlex.quote(model_arg),
            "--timeout-sec",
            str(self.timeout_sec),
        ]
        if ui_dispatch:
            bridge_parts.append("--ui-dispatch")
        if ui_capture:
            bridge_parts.extend(["--ui-capture-dir", shlex.quote(str(Path(self.logs_dir) / "ui-capture"))])
        cmd = " ".join(bridge_parts)
        bench_tmp = Path(os.environ.get("CAIRN_BENCH_TMPDIR") or (Path.home() / ".cache" / "cairn-bench-tmp"))
        bench_tmp.mkdir(parents=True, exist_ok=True)
        t0 = time.monotonic()
        res = await environment.exec(cmd, timeout_sec=self.timeout_sec + 90, env={"TMPDIR": str(bench_tmp)})
        elapsed = time.monotonic() - t0
        (Path(self.logs_dir) / "bridge_stdout.log").write_text(res.stdout or "", encoding="utf-8")
        (Path(self.logs_dir) / "bridge_stderr.log").write_text(res.stderr or "", encoding="utf-8")

        parsed: dict[str, Any] = {}
        for line in reversed((res.stdout or "").splitlines()):
            line = line.strip()
            if line.startswith("{") and line.endswith("}"):
                try:
                    parsed = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue

        if not parsed:
            metrics = RunMetrics(
                arm="arm_b_cairn",
                harness="cairn-verify-stack",
                model_name=model_arg,
                wall_clock_sec=elapsed,
                max_budget_usd=self.max_budget_usd,
                max_tokens=self.max_tokens,
                exit_code=int(res.return_code or 1),
                error=(res.stderr or res.stdout or "cairn_bridge produced no JSON")[-500:],
            )
            self._persist_metrics(metrics)
            self.populate_context_post_run(context)
            return True

        (Path(self.logs_dir) / "orchestration.json").write_text(
            json.dumps(parsed, indent=2, sort_keys=True),
            encoding="utf-8",
        )
        metrics = RunMetrics(
            arm="arm_b_cairn",
            harness="cairn-verify-stack",
            model_name=model_arg,
            input_tokens=int(parsed.get("input_tokens") or 0),
            output_tokens=int(parsed.get("output_tokens") or 0),
            cache_tokens=int(parsed.get("cache_tokens") or 0),
            cost_usd=float(parsed.get("cost_usd") or 0.0),
            wall_clock_sec=float(parsed.get("wall_clock_sec") or elapsed),
            human_steps=int(parsed.get("human_steps") or 1),
            max_budget_usd=self.max_budget_usd,
            max_tokens=self.max_tokens,
            exit_code=0 if parsed.get("ok") else 1,
            error=parsed.get("error"),
            extra={
                "project_id": parsed.get("project_id"),
                "thread_id": parsed.get("thread_id"),
                "ui_dispatched": bool(parsed.get("ui_dispatched")),
                "ui_screenshots": parsed.get("ui_screenshots") or [],
                "ui_video": parsed.get("ui_video"),
                "worker_count": int(parsed.get("worker_count") or 0),
                "helper_count": int(parsed.get("helper_count") or 0),
                "worker_session_ids": parsed.get("worker_session_ids") or [],
                "helper_session_ids": parsed.get("helper_session_ids") or [],
                "orchestration_trace": parsed.get("orchestration_trace"),
            },
        )
        metrics.budget_exceeded = metrics.exceeds_budget()
        self._persist_metrics(metrics)
        self.populate_context_post_run(context)
        return True

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not self.verify_url:
            if os.environ.get("CAIRN_BENCH_USE_BRIDGE", "1") == "1":
                if await self._run_cairn_bridge(instruction, environment, context):
                    return
            await self._run_local_orchestrated(instruction, environment, context)
            return
        t0 = time.monotonic()
        dispatch_body: dict[str, Any] = {
            "prompt": instruction,
            "model": self.model_name,
            "workspace": self._workspace_dir,
            "max_budget_usd": self.max_budget_usd,
            "max_tokens": self.max_tokens,
        }
        created = await asyncio.to_thread(
            self._http_json, "POST", "/api/sessions", dispatch_body, 30.0
        )
        session_id = str(created.get("session_id") or created.get("id") or "")
        if not session_id:
            raise RuntimeError(f"Cairn Coordinator did not return a session id: {created}")

        last_status: dict[str, Any] = created
        budget_exceeded = False
        error_msg: str | None = None

        while True:
            elapsed = time.monotonic() - t0
            if elapsed >= self.timeout_sec:
                error_msg = f"Timed out after {self.timeout_sec}s waiting for session {session_id}"
                await self._cancel_session(session_id)
                break

            last_status = await asyncio.to_thread(
                self._http_json, "GET", f"/api/sessions/{session_id}", None, 30.0
            )
            in_tok, out_tok, _, cost_usd, _ = self._extract_stream_metrics(last_status)
            if (
                (self.max_budget_usd is not None and cost_usd > self.max_budget_usd)
                or (self.max_tokens is not None and (in_tok + out_tok) > self.max_tokens)
            ):
                budget_exceeded = True
                await self._cancel_session(session_id)
                break

            state = str(last_status.get("status") or last_status.get("state") or "").lower()
            if state in self.TERMINAL_STATES:
                if state in ("failed", "error"):
                    error_msg = str(last_status.get("error") or f"Session ended with state={state}")
                if state == "budget_exceeded":
                    budget_exceeded = True
                break

            await asyncio.sleep(self.poll_interval_sec)

        elapsed = time.monotonic() - t0
        in_tok, out_tok, cache_tok, cost_usd, human_steps = self._extract_stream_metrics(
            last_status
        )
        Path(self.logs_dir).mkdir(parents=True, exist_ok=True)
        (Path(self.logs_dir) / "session.json").write_text(
            json.dumps(last_status, indent=2, sort_keys=True),
            encoding="utf-8",
        )

        metrics = RunMetrics(
            arm="arm_b_cairn",
            harness="cairn-coordinator",
            model_name=self.model_name,
            input_tokens=in_tok,
            output_tokens=out_tok,
            cache_tokens=cache_tok,
            cost_usd=cost_usd,
            wall_clock_sec=elapsed,
            human_steps=human_steps,
            max_budget_usd=self.max_budget_usd,
            max_tokens=self.max_tokens,
            budget_exceeded=budget_exceeded,
            exit_code=0 if error_msg is None and not budget_exceeded else 1,
            error=error_msg,
            extra={
                "session_id": session_id,
                "verify_url": self.verify_url,
                "worker_count": len(last_status.get("workers") or last_status.get("runs") or []),
            },
        )
        self._persist_metrics(metrics)
        self.populate_context_post_run(context)

    async def _cancel_session(self, session_id: str) -> None:
        try:
            await asyncio.to_thread(
                self._http_json, "POST", f"/api/sessions/{session_id}/cancel", {}, 15.0
            )
        except RuntimeError:
            pass
