# What predicts a 45DTE trade — analysis of tools/theta-45dte-score.mjs output

Run the study with `--paths`, then (Python 3 + numpy):

    SCORE45_DIR=data/thetadata/results/score45-<date> python3 tools/analysis/score45/pred.py       # entry features by band
    SCORE45_DIR=... python3 tools/analysis/score45/contrasts.py                                     # contrasts with 95% ranges, both halves, simple rules
    SCORE45_DIR=... python3 tools/analysis/score45/exits.py                                         # target x stop x closing day on the same trades

Ranges are a bootstrap over whole entry months. Findings: project doc
`claude/45dte-predictive-quality-research-dec2026.md`.

Strike and wing-width grid (`tools/theta-45dte-strikes.mjs` → `strikes.csv`):

    STRIKES45_DIR=data/thetadata/results/strikes45-<date> SCORE45_DIR=... python3 tools/analysis/score45/strikes.py
