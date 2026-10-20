"""
Plot a training run's log.csv: is it still improving, and which reward terms moved?

    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 04_NN_training/f03_plot_training.py
        (newest run)   or   --run 04_NN_training/runs/<run>

Saves training_curves.png next to the log and opens a window.
"""
import argparse
import csv
import sys
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from m01_train_config import RUNS_DIR  # noqa: E402

SUMMARY = [("return", "episode return"), ("length_s", "episode length [s]"),
           ("fall_fraction", "share of episodes ending in a fall"), ("noise_std", "exploration noise std")]
NOT_TERMS = {"iteration", "env_steps", "wall_s", "lr", "value_loss", "surrogate_loss", "kl", "steps_per_s",
             *(k for k, _ in SUMMARY)}


def smooth(y, n=20):
    return np.convolve(y, np.ones(n) / n, mode="valid") if len(y) > n else y


def main():
    parser = argparse.ArgumentParser(description="plot a training run")
    parser.add_argument("--run", default=None, help="run folder (default: newest)")
    args = parser.parse_args()
    runs = sorted(RUNS_DIR.glob("*/log.csv"), key=lambda p: p.stat().st_mtime)
    if args.run is None and not runs:
        sys.exit(f"[plot] no runs in {RUNS_DIR}")
    log = Path(args.run) / "log.csv" if args.run else runs[-1]

    with open(log) as f:
        rows = list(csv.DictReader(f))
    data = {k: np.array([float(r[k]) for r in rows]) for k in rows[0]}
    it = data["iteration"]
    terms = [k for k in data if k not in NOT_TERMS]

    fig, axes = plt.subplots(2, 3, figsize=(16, 8))
    fig.suptitle(f"{log.parent.name}   ({int(it[-1])} iterations, {data['env_steps'][-1] / 1e6:.0f} M steps, "
                 f"{data['wall_s'][-1] / 60:.0f} min)")
    for ax, (key, title) in zip(axes.flat[:4], SUMMARY):
        ax.plot(it, data[key], color="0.8")
        ax.plot(it[len(it) - len(smooth(data[key])):], smooth(data[key]))
        ax.set_title(title)
    for ax, keep in ((axes.flat[4], lambda k: data[k].mean() >= 0), (axes.flat[5], lambda k: data[k].mean() < 0)):
        for k in filter(keep, terms):
            ax.plot(it[len(it) - len(smooth(data[k])):], smooth(data[k]), label=k)
        ax.legend(fontsize=7)
    axes.flat[4].set_title("positive reward terms (per second)")
    axes.flat[5].set_title("penalty terms (per second)")
    for ax in axes.flat:
        ax.set_xlabel("iteration")
        ax.grid(alpha=0.3)
    fig.tight_layout()
    out = log.parent / "training_curves.png"
    fig.savefig(out, dpi=100)
    print(f"[plot] saved {out}")
    plt.show()


if __name__ == "__main__":
    main()
