"""Risk-scoring job (ML task 16): read new access logs, score them, write the scores to the backend.

    python -m ce_analytics.score_job                       # one run; schedule it (cron, every 15-60 min)
    python -m ce_analytics.score_job --dry-run --out scores.json

What one run does (contract: docs CE-RISK answers from SW, SW-T33):
1. reads the last HISTORY_DAYS of `GET /api/v1/access-logs?from=...` with a service token
   (`POST /api/v1/auth/service-token`, clientId `ce-risk`, scopes logs:read risk:write);
2. picks the events not scored yet (their AccessLog.id is not in the state file);
3. trains the Isolation Forest on the whole window and scores the new events against it;
4. sends them as `RiskScore` objects to `POST /api/v1/risk/scores`, in batches; the backend stores
   them in `risk_scores` (unique per logId and modelVersion) and pushes `risk-update` to the dashboard;
5. remembers which ids are done, so the next run only sends what is new.

Reading a window instead of "since the last run" also catches door records that arrive late (a door
that was offline uploads its queue when it reconnects). The score is advisory only.

Configuration: CE_BACKEND_URL, CE_CLIENT_ID (default ce-risk), CE_CLIENT_SECRET or CE_BACKEND_TOKEN,
CE_SCORE_STATE (default data/score_state.json). Alarm shares (team decision, 5 Dec): CE_ALARM_SHARE, the
share of events flagged (default 0.05, about 7 alerts a day at 200 events), and CE_DOOR_ALARM_SHARE, a JSON
object of door id -> share for sensitive doors, e.g. {"<server-room door id>": 0.08}.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import time
from dataclasses import dataclass, field
from pathlib import Path

import pandas as pd

from .model import MODEL_VERSION, RiskModel, check_alarm_share
from .sources import RestSource, one_row_per_attempt

log = logging.getLogger(__name__)

HISTORY_DAYS = 30           # window the model learns habits from (the synthetic-log retention period)
MIN_EVENTS = 100            # fewer events than this: too little to learn what is normal; skip the run
BATCH_SIZE = 200            # RiskScore objects per POST, like the contract's page limit
SCORES_PATH = "/api/v1/risk/scores"
DEFAULT_STATE = Path(__file__).resolve().parents[1] / "data" / "score_state.json"


@dataclass
class RunResult:
    window_events: int = 0
    new_events: int = 0
    sent: int = 0
    rejected: list[str] = field(default_factory=list)
    flagged: int = 0
    skipped_reason: str | None = None
    scores: list[dict] = field(default_factory=list)


def load_state(path: Path) -> dict:
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return {"modelVersion": MODEL_VERSION, "scored": {}}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1, sort_keys=True), encoding="utf-8")
    tmp.replace(path)                                     # never leave a half-written state file


def to_risk_scores(scored: pd.DataFrame, scored_at: str) -> list[dict]:
    """Rows of RiskModel.score() -> RiskScore objects (contracts/api/openapi.yaml)."""
    return [{"logId": str(r.event_id), "score": float(r.risk), "label": r.risk_label,
             "topFactors": list(r.top_factors), "scoredAt": scored_at, "modelVersion": MODEL_VERSION}
            for r in scored.itertuples()]


def _rejected_ids(response) -> list[str]:
    """The backend rejects unknown logIds one by one and stores the rest. Its answer's exact shape is
    not in the contract yet, so accept a list of ids or of {"logId": ...} under a few likely keys."""
    if not isinstance(response, dict):
        return []
    for key in ("rejected", "rejectedLogIds", "errors"):
        items = response.get(key)
        if isinstance(items, list):
            return [str(i.get("logId")) if isinstance(i, dict) else str(i) for i in items]
    return []


def alarm_settings(env=os.environ) -> tuple[float, dict[str, float]]:
    """(alarm share, door id -> share) from CE_ALARM_SHARE and CE_DOOR_ALARM_SHARE; bad values stop the job."""
    share = check_alarm_share(env.get("CE_ALARM_SHARE") or 0.05)
    doors = json.loads(env.get("CE_DOOR_ALARM_SHARE") or "{}")
    if not isinstance(doors, dict):
        raise ValueError("CE_DOOR_ALARM_SHARE must be a JSON object of door id -> share")
    return share, {str(k): check_alarm_share(v) for k, v in doors.items()}


def run(source: RestSource, state_path: Path = DEFAULT_STATE, *, dry_run: bool = False,
        now: pd.Timestamp | None = None, history_days: int = HISTORY_DAYS,
        alarm_share: float = 0.05, door_alarm_share: dict[str, float] | None = None) -> RunResult:
    now = (now or pd.Timestamp.now("UTC")).floor("s")
    result = RunResult()
    state = load_state(state_path)
    if state.get("modelVersion") != MODEL_VERSION:       # new model: score everything again under its version
        state = {"modelVersion": MODEL_VERSION, "scored": {}}

    source.since = (now - pd.Timedelta(days=history_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    window = source.records()
    # Paging while new logs arrive can return the same log on two pages. The backend
    # answers 400 to a batch with the same (logId, modelVersion) twice, and the job
    # would then fail on the same batch every run, so keep one row per log id.
    window = window.drop_duplicates("event_id", keep="last").reset_index(drop=True)
    # A granted credential decision and the door event it led to are one attempt (PR #61).
    window = one_row_per_attempt(window)
    result.window_events = len(window)
    if len(window) < MIN_EVENTS:
        result.skipped_reason = f"only {len(window)} events in the last {history_days} days (need {MIN_EVENTS})"
        return result

    done = state["scored"]
    new = window[~window["event_id"].astype(str).isin(done)]
    result.new_events = len(new)
    if new.empty:
        return result

    model = RiskModel(contamination=alarm_share).fit(window)
    scored = model.score(new, history=window, door_alarm_share=door_alarm_share)
    result.flagged = int(scored.flagged.sum())
    result.scores = to_risk_scores(scored, now.strftime("%Y-%m-%dT%H:%M:%SZ"))
    if dry_run:
        return result

    for i in range(0, len(result.scores), BATCH_SIZE):
        batch = result.scores[i:i + BATCH_SIZE]
        response = source.post_json(SCORES_PATH, batch)    # raises on HTTP errors: nothing below runs
        rejected = set(_rejected_ids(response))
        result.rejected += sorted(rejected)
        result.sent += len(batch) - len(rejected)
        stamp = now.isoformat()
        for s in batch:                                    # rejected ids are unknown to the backend: do not retry them
            done[s["logId"]] = stamp
        save_state(state_path, state)                      # after every batch, so a crash loses at most one

    # forget ids older than the window: they will never be read again
    cutoff = (now - pd.Timedelta(days=history_days + 1)).isoformat()
    state["scored"] = {k: v for k, v in done.items() if v >= cutoff}
    save_state(state_path, state)
    if result.rejected:
        log.warning("backend rejected %d unknown logIds, e.g. %s", len(result.rejected), result.rejected[:3])
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description="Score new access logs and write them to the backend.")
    ap.add_argument("--state", type=Path, default=Path(os.environ.get("CE_SCORE_STATE", DEFAULT_STATE)))
    ap.add_argument("--dry-run", action="store_true", help="score but do not send; see --out")
    ap.add_argument("--out", type=Path, help="also write the RiskScore objects to this JSON file")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    url = os.environ.get("CE_BACKEND_URL")
    if not url:
        raise SystemExit("CE_BACKEND_URL is not set")
    source = RestSource(url, os.environ.get("CE_BACKEND_TOKEN", ""),
                        client_id=os.environ.get("CE_CLIENT_ID", "ce-risk"),
                        client_secret=os.environ.get("CE_CLIENT_SECRET", ""))
    t0 = time.perf_counter()
    share, door_share = alarm_settings()
    r = run(source, a.state, dry_run=a.dry_run, alarm_share=share, door_alarm_share=door_share)
    if a.out:
        a.out.write_text(json.dumps(r.scores, indent=1), encoding="utf-8")
    if r.skipped_reason:
        print(f"skipped: {r.skipped_reason}")
        return 0
    print(f"{r.window_events} events in window, {r.new_events} new, {r.flagged} flagged, "
          f"{'not sent (dry run)' if a.dry_run else f'{r.sent} stored, {len(r.rejected)} rejected'}"
          f" in {time.perf_counter() - t0:.1f} s ({MODEL_VERSION})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
