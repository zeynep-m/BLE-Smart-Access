"""Check and evaluate the risk model on exported access logs (ML task 17).

    python -m ce_analytics.real_logs export.json                # data check, then evaluation
    python -m ce_analytics.real_logs export.csv --test-days 7 --out report.json

Input: `AccessLog` objects as `GET /api/v1/access-logs` returns them (contracts/api/openapi.yaml),
as a JSON list, a JSON page ({"data": [...]}) or a CSV with those field names. Optional ground
truth per record, for exports made by a simulator: `label` (1 = attack, 0 = normal) and `scenario`.

1. Data check: is this what the model expects? Unknown reason codes, decisions other than
   GRANTED/DENIED, records without a time, missing RSSI, users without habits, duplicate ids.
   A bad score on bad data says nothing about the model, so read this part first.
2. Evaluation: the model learns from all but the last `--test-days` days and scores those.
   With labels: detection, false positives and detection per scenario. Without: the most
   unusual events, for a person to look at.
"""
from __future__ import annotations

import argparse
import json
import uuid
from pathlib import Path

import numpy as np
import pandas as pd

from .model import MODEL_VERSION, RiskModel
from .sources import for_model, from_access_logs

# Reason codes the system produces (services/security/ce_security/protocol/reasons.py).
POLICY_REASONS = {"OK", "INVALID_REQUEST", "USER_UNKNOWN", "USER_INACTIVE", "USER_REVOKED", "DOOR_UNKNOWN",
                  "NO_PERMISSION", "OUTSIDE_SCHEDULE", "OUTSTANDING_CREDENTIAL"}
DOOR_REASONS = {"OK", "BAD_FORMAT", "TOO_FAR", "WRONG_DOOR", "STALE_CHALLENGE", "BAD_SIGNATURE", "REVOKED",
                "REPLAYED", "RATE_LIMITED", "OFFLINE_NOT_ALLOWED"}
KNOWN_REASONS = POLICY_REASONS | DOOR_REASONS
UNVERIFIED = {"BAD_FORMAT", "TOO_FAR", "WRONG_DOOR", "STALE_CHALLENGE", "BAD_SIGNATURE"}
MIN_DAYS_TO_LEARN = 7


def load_export(path: Path) -> list[dict]:
    """AccessLog objects from a JSON list, a JSON page or a CSV file."""
    path = Path(path)
    if path.suffix.lower() == ".csv":
        df = pd.read_csv(path, dtype=str, keep_default_na=False)
        rows = df.replace({"": None}).to_dict("records")
        for r in rows:                                  # CSV has no types: give back numbers and booleans
            for k in ("rssi", "label", "seq"):
                if r.get(k) is not None:
                    r[k] = pd.to_numeric(r[k], errors="coerce")
            if r.get("offlineGrant") is not None:
                r["offlineGrant"] = str(r["offlineGrant"]).lower() in ("true", "1")
        return rows
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    return data.get("data", []) if isinstance(data, dict) else data


def frame_to_access_logs(df: pd.DataFrame) -> list[dict]:
    """The analytics frame (e.g. synthetic logs) as AccessLog objects, the way the backend serves them:
    ids `evt-<uuid>` (a uuid5 per door and seq, like the backend's), upper-case decisions, ISO times
    with Z. Keeps `label` and `anomaly_type` (as `scenario`) when present. Used to test this pipeline before real exports exist."""
    t = pd.to_datetime(df["time"], utc=True)
    door_no = {d: i + 1 for i, d in enumerate(sorted(df["door_id"].astype(str).unique()))}
    seq: dict[str, int] = {}
    out = []
    for (i, r), when in zip(df.iterrows(), t):
        door = str(r["door_id"])
        seq[door] = seq.get(door, 0) + 1
        user = r.get("user_id")
        rec = {"id": f"evt-{uuid.uuid5(uuid.NAMESPACE_URL, f'door-{door_no[door]}:{seq[door]}')}",
               "occurredAt": when.strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
               "receivedAt": (when + pd.Timedelta(seconds=2)).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
               "userId": None if user is None or (isinstance(user, float) and np.isnan(user)) else str(user),
               "doorId": door, "decision": str(r["event"]).upper(), "reasonCode": str(r["reason"]),
               "source": "device", "seq": seq[door], "offlineGrant": False, "reviewStatus": "not_required",
               "rssi": None if pd.isna(r.get("rssi")) else float(r["rssi"])}
        if "label" in df.columns:
            rec["label"] = int(r["label"])
            rec["scenario"] = str(r.get("anomaly_type") or "")
        out.append(rec)
    return out


def check(rows: list[dict]) -> dict:
    """What in the export differs from what the model expects. Problems stop the evaluation."""
    raw = pd.DataFrame(rows)
    n = len(raw)
    problems, notes = [], []

    def col(name):
        return raw[name] if name in raw.columns else pd.Series([None] * n)

    if n == 0:
        return {"records": 0, "problems": ["the export is empty"], "notes": []}
    missing = [c for c in ("id", "decision", "reasonCode", "doorId") if c not in raw.columns]
    if missing:
        problems.append(f"fields missing: {', '.join(missing)} (is this an AccessLog export?)")
        return {"records": n, "problems": problems, "notes": notes}

    decisions = col("decision").astype(str).str.upper()
    odd = sorted(set(decisions) - {"GRANTED", "DENIED"})
    if odd:
        problems.append(f"decision values other than GRANTED/DENIED: {odd}")
    reasons = col("reasonCode").astype(str)
    unknown = reasons[~reasons.isin(KNOWN_REASONS)].value_counts()
    if len(unknown):
        problems.append("reason codes the system does not produce (see reasons.py): "
                        + ", ".join(f"{k} x{v}" for k, v in unknown.head(8).items())
                        + ". The model's reason features will treat these events as ordinary.")
    granted_not_ok = ((decisions == "GRANTED") & (reasons != "OK")).sum()
    if granted_not_ok:
        problems.append(f"{granted_not_ok} granted records with a reason other than OK")
    dup = col("id").duplicated().sum()
    if dup:
        problems.append(f"{dup} duplicate ids (the same record sent twice?)")

    when = pd.to_datetime(col("occurredAt").fillna(col("receivedAt")), utc=True, errors="coerce", format="ISO8601")
    no_time = int(when.isna().sum())
    if no_time:
        notes.append(f"{no_time} records without any time are left out")
    if when.notna().any():
        span = (when.max() - when.min()).total_seconds() / 86400
        if span < MIN_DAYS_TO_LEARN + 1:
            problems.append(f"only {span:.1f} days of data: the model needs at least {MIN_DAYS_TO_LEARN} days "
                            "to learn habits plus the days it is tested on")
    else:
        span = 0.0

    users = col("userId")
    no_user = users.isna() | users.astype(str).isin(["", "None", "nan"])
    unverified = reasons.isin(UNVERIFIED)
    if (no_user & ~unverified).sum():
        notes.append(f"{int((no_user & ~unverified).sum())} records have no user although the door verified the "
                     "credential (expected only for BAD_FORMAT, TOO_FAR, WRONG_DOOR, STALE_CHALLENGE, BAD_SIGNATURE)")
    if (~no_user & unverified).sum():
        notes.append(f"{int((~no_user & unverified).sum())} records name a user although the door could not have "
                     "verified who it was (unlike the real door)")
    rssi = pd.to_numeric(col("rssi"), errors="coerce")
    if rssi.isna().mean() > 0.5:
        notes.append(f"RSSI missing on {rssi.isna().mean():.0%} of records: the signal-strength feature is constant")
    per_user = users[~no_user].value_counts()
    days = max(span, 1.0)
    if len(per_user) and (per_user / days).median() < 0.3:
        notes.append(f"users have few events (median {(per_user / days).median():.2f} a day): habits are hard to learn")
    issued = int(((col("source") == "issuance") & (decisions == "GRANTED")).sum())
    if issued:
        notes.append(f"{issued} granted credential decisions (source issuance) are left out of the evaluation: "
                     "the door event of the same attempt is scored instead")
    unplaced = int((col("timeSource") == "server_receipt").sum())
    if unplaced:
        notes.append(f"{unplaced} records have timeSource server_receipt (written before a door reboot, time = upload "
                     "time): they are left out of the evaluation")
    if "label" in raw.columns:
        lab = pd.to_numeric(col("label"), errors="coerce")
        notes.append(f"labels present: {int(lab.sum())} attack records ({lab.mean():.1%})")

    return {"records": n, "days": round(span, 1), "users": int(users[~no_user].nunique()),
            "doors": int(col("doorId").nunique()), "denied_share": round(float((decisions == "DENIED").mean()), 3),
            "no_user_share": round(float(no_user.mean()), 3), "problems": problems, "notes": notes}


def evaluate(rows: list[dict], test_days: int = 7) -> dict:
    """Train on all but the last `test_days`, score those. Metrics when labels are present."""
    frame = for_model(from_access_logs(rows))
    labels = {str(r["id"]): r for r in rows}
    t = pd.to_datetime(frame["time"], utc=True)
    split = t.max().normalize() - pd.Timedelta(days=test_days - 1)
    train, test = frame[t < split], frame[t >= split]
    if train.empty or test.empty:
        raise ValueError("not enough days to split into training and test periods")
    model = RiskModel().fit(train)
    scored = model.score(test)
    out = {"modelVersion": MODEL_VERSION, "train_events": len(train), "test_events": len(test),
           "flagged": int(scored.flagged.sum()), "flagged_share": round(float(scored.flagged.mean()), 3)}
    lab = pd.to_numeric(pd.Series([labels[e].get("label") for e in scored.event_id], index=scored.index),
                        errors="coerce")
    if lab.notna().any():
        scen = pd.Series([labels[e].get("scenario") or "" for e in scored.event_id], index=scored.index)
        pos, neg = scored[lab == 1], scored[lab == 0]
        out["detection"] = round(float(pos.flagged.mean()), 3) if len(pos) else None
        out["false_positives"] = round(float(neg.flagged.mean()), 3) if len(neg) else None
        out["attack_events"] = len(pos)
        out["by_scenario"] = {k: {"events": int(len(g)), "flagged": round(float(g.flagged.mean()), 3)}
                              for k, g in pos.groupby(scen[pos.index])}
    top = scored.sort_values("risk", ascending=False).head(15)
    out["most_unusual"] = [{"logId": r.event_id, "risk": float(r.risk), "label": r.risk_label,
                            "why": list(r.top_factors)} for r in top.itertuples()]
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Check and evaluate the risk model on an AccessLog export.")
    ap.add_argument("export", type=Path, help="JSON or CSV of AccessLog objects")
    ap.add_argument("--test-days", type=int, default=7)
    ap.add_argument("--out", type=Path, help="write the full report as JSON")
    ap.add_argument("--force", action="store_true", help="evaluate even if the data check found problems")
    a = ap.parse_args()

    rows = load_export(a.export)
    report = {"check": check(rows)}
    c = report["check"]
    print(f"DATA CHECK  {c['records']:,} records" + (f", {c.get('days')} days, {c.get('users')} users, "
          f"{c.get('doors')} doors, {c.get('denied_share', 0):.1%} denied" if "days" in c else ""))
    for p in c["problems"]:
        print(f"  PROBLEM  {p}")
    for n_ in c["notes"]:
        print(f"  note     {n_}")
    if c["problems"] and not a.force:
        print("\nFix the export (or ask its authors) before judging the model; --force evaluates anyway.")
    else:
        e = report["evaluation"] = evaluate(rows, a.test_days)
        print(f"\nEVALUATION  ({e['modelVersion']}) trained on {e['train_events']:,} events, "
              f"tested on {e['test_events']:,}: {e['flagged']} flagged ({e['flagged_share']:.1%})")
        if "detection" in e:
            print(f"  detection        {e['detection']:.1%} of {e['attack_events']} attack events   (target >= 85%)")
            print(f"  false positives  {e['false_positives']:.1%}   (target <= 10%)")
            for k, v in e["by_scenario"].items():
                print(f"    {k or '(no scenario)':<24} {v['flagged']:6.0%} of {v['events']}")
        else:
            print("  no labels in the export: the most unusual events, for a person to look at:")
            for r in e["most_unusual"][:10]:
                print(f"    {r['logId']:<22} {r['risk']:.2f} {r['label']:<10} {', '.join(r['why'])}")
    if a.out:
        a.out.write_text(json.dumps(report, indent=1, default=str), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
