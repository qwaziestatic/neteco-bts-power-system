# Trained models

Model files are generated, not committed. To create them:

```bash
python ml/synth/generate_neteco.py --days 60 --seed 42 --out data/synthetic
python ml/predict/backup_time.py --data data/synthetic
```

This writes:

| File | What it is |
|---|---|
| `backup_time_gbm.json` | The gradient-boosting model (scikit-learn trees exported to JSON). The backend loads it and runs it live. |
| `js_port_check.json` | 300 feature rows with scikit-learn's predictions. `npm run check-model` in `backend/` uses them to prove the backend gives the same answers. |

The metrics from the same run are in `ml/reports/model_comparison.json`, which is committed.
