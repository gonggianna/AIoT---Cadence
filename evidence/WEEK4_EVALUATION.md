# Cadence Week 4 Automated Reliability & Evaluation Report (Member C)

Generated: 2026-12-03T04:39:15.645Z

> **Verification boundary:** These metrics come from automated in-process simulation of `CadenceRecommender` against ordered `context_update.schema.json` fixtures. Physical speaker/headphone listening, browser MediaRecorder export, and live wearable filming must still be verified on the demo laptop.

## 1. Stable & Noisy Session Stability (False-Positive Check)

| Metric | Measured Value | Target |
|---|---|---|
| Repeated stable runs | 10 (50 updates) | Repeated multi-profile runs |
| False-positive crossfades | 0 | 0 |
| Stale/null sensor frames handled gracefully | 10 | All handled without crash or fade |
| Queue revisions during stable runs | 5 | Minimal churn |

## 2. Confirmed Transition & Retry Deduplication Reliability

| Metric | Measured Value |
|---|---|
| Repeated confirmed-transition runs | 10 |
| Expected unique confirmed transitions | 20 |
| Actual crossfade commands issued | 20 |
| Duplicate (session_id, event_id) retries suppressed | 10 |
| Auto-selected sudden fades (3000 ms) | 10 |
| Auto-selected gradual fades (10000 ms) | 10 |
| Recommender decision latency (mean / p95) | 0.041 ms / 0.252 ms |

## 3. Two-User Contrasting Profile Check (Comparable Context)

Profiles produced different tracks for comparable outdoor walking context: **YES**

| Listener | Initial Track | Transition 1 (outdoor_street / walking) | Transition 2 (running) |
|---|---|---|---|
| User A — Warm acoustic (sequential session A) | track_06 | track_07 (3000 ms) | track_08 (10000 ms) |
| User B — Rhythm-forward (sequential session B, comparable surroundings) | track_03 | track_05 (3000 ms) | track_02 (10000 ms) |
