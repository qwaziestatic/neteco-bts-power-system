# data/

Nothing in this folder is committed except this file. Real NetEco exports
contain operator data and must never go into Git.

## Synthetic data (for development)

Until real NetEco exports are available, generate a synthetic dataset that
follows [docs/neteco-data-spec.md](../docs/neteco-data-spec.md):

```bash
pip install -r ml/requirements.txt
python ml/synth/generate_neteco.py --days 60 --seed 42 --out data/synthetic
```

This writes four files to `data/synthetic/`:

| File | Contents |
|---|---|
| `neteco_export.csv` | What a NetEco export looks like: 5-minute rows, 14 features, export gaps, blank phase voltages during mains failure, one site with a dead battery-temperature sensor |
| `ground_truth.csv` | The complete series, plus hidden-state columns (`gt_*`): mains on, generator running, LLVD/BLVD open, site down |
| `events.csv` | One row per mains outage: duration, whether the generator started, time to LLVD and BLVD |
| `sites.json` | The six synthetic site profiles (battery type, capacity, health, load, outage pattern, thresholds) |

The same seed always gives the same data.

**This data is synthetic.** It exists so ingestion, storage, the dashboard and
the models can be built and tested before real data arrives. Results on it are
not findings about Ethio telecom sites.

## Real data

Place real NetEco exports in `data/raw/` (also git-ignored). If a deliberately
anonymised sample must be shared in the repo, add it with `git add -f`.
