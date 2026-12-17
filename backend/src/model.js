import fs from 'node:fs';

/**
 * Runs the gradient-boosting model trained by ml/predict/backup_time.py.
 * The trees are exported from scikit-learn as JSON; each tree sends a row left when
 * x <= threshold (or when x is missing and missing_left is set), and the prediction is
 * the baseline plus the leaf value of every tree.
 */
export class BackupTimeModel {
  constructor(spec) {
    this.spec = spec;
    this.features = spec.features;
    this.baseline = spec.baseline;
    this.maxHours = spec.max_hours;
    this.trees = spec.trees;
    this.trainedSites = new Set(spec.trained_sites ?? []);
  }

  static load(path) {
    if (!fs.existsSync(path)) return null;
    return new BackupTimeModel(JSON.parse(fs.readFileSync(path, 'utf8')));
  }

  /** Raw model output for a feature vector (array in this.features order). */
  raw(x) {
    let sum = this.baseline;
    for (const tree of this.trees) {
      let n = 0;
      while (!tree.leaf[n]) {
        const v = x[tree.feature[n]];
        const goLeft = Number.isNaN(v) ? tree.missing_left[n] === 1 : v <= tree.threshold[n];
        n = goLeft ? tree.left[n] : tree.right[n];
      }
      sum += tree.value[n];
    }
    return sum;
  }

  /** Predicted hours until LLVD, from a { featureName: value } object. */
  predict(values) {
    const x = this.features.map((f) => {
      const v = values[f];
      return v === null || v === undefined ? NaN : v;
    });
    return Math.min(this.maxHours, Math.max(0, this.raw(x)));
  }

  info() {
    return {
      name: this.spec.name,
      target: this.spec.target,
      features: this.features,
      trees: this.trees.length,
      trained_sites: [...this.trainedSites],
    };
  }
}

/** Used when no trained model file exists yet: the configuration still works, on estimates only. */
export const FALLBACK_MODEL_CONSTANTS = {
  nominal_soc_at_llvd: { VRLA: 0.2, LFP: 0.05 },
  discharge_a: -0.5,
  max_hours: 12,
};
