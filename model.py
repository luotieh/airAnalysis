import argparse
import io
import json
import os
import urllib.request
import zipfile
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("AIR_DATA", ROOT / "data"))
STATIONS = json.loads((ROOT / "data/stations.json").read_text(encoding="utf-8"))
POLLUTANTS = ["PM2.5", "PM10", "SO2", "NO2", "CO", "O3"]
WEATHER = ["TEMP", "PRES", "DEWP", "RAIN", "WSPM", "wd"]
COLS = POLLUTANTS + WEATHER
SOURCE = "https://archive.ics.uci.edu/static/public/501/beijing%2Bmulti%2Bsite%2Bair%2Bquality%2Bdata.zip"
WIND = "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split()
VERSION = "lgbm-pm25-v1.1"
TRAIN_END = np.datetime64("2016-01-01T00", "h")
TEST_START = np.datetime64("2016-07-01T00", "h")
STATION_IDS = [s[0] for s in STATIONS]


def atomic_json(path, payload):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    tmp.replace(path)


def read_archive(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        nested = next((i for i in archive.infolist() if i.filename.endswith("20170228.zip")), None)
        if nested:
            if nested.file_size > 30_000_000:
                raise ValueError("数据压缩包过大")
            return read_archive(archive.read(nested))
        entries = [i for i in archive.infolist() if i.filename.rsplit("/", 1)[-1].startswith("PRSA_Data_") and i.filename.endswith(".csv")]
        if not entries or sum(i.file_size for i in entries) > 65_000_000:
            raise ValueError("未发现 UCI 格式站点 CSV，或解压后超过大小限制")
        return pd.concat([pd.read_csv(archive.open(i)) for i in entries], ignore_index=True)


def prepare(path=None):
    DATA.mkdir(parents=True, exist_ok=True)
    local = DATA / "uci.zip"
    if path is None and not local.exists():
        with urllib.request.urlopen(SOURCE, timeout=90) as response:
            local.write_bytes(response.read())
    path = Path(path) if path else local
    frame = read_archive(path.read_bytes()) if zipfile.is_zipfile(path) else pd.read_csv(path)
    required = {"year", "month", "day", "hour", "station", *COLS}
    if not required.issubset(frame):
        raise ValueError(f"缺少字段：{', '.join(sorted(required - set(frame)))}")
    if set(frame.station) != set(STATION_IDS):
        raise ValueError("历史导入必须包含预设的全部 12 个站点")
    for field in ("year", "month", "day", "hour"):
        frame[field] = pd.to_numeric(frame[field], errors="coerce")
    frame["time"] = pd.to_datetime(frame[["year", "month", "day", "hour"]], errors="coerce")
    frame.loc[~frame.hour.between(0, 23) | frame.hour.mod(1).ne(0), "time"] = pd.NaT
    invalid_time = int(frame.time.isna().sum())
    frame = frame.dropna(subset=["time"])
    duplicate = int(frame.duplicated(["station", "time"]).sum())
    frame = frame.drop_duplicates(["station", "time"], keep="last")
    if frame.empty or frame.time.max() - frame.time.min() > pd.Timedelta(days=1830):
        raise ValueError("历史数据为空或跨度超过 5 年")
    times = pd.date_range(frame.time.min(), frame.time.max(), freq="h")
    if len(times) < 72:
        raise ValueError("历史数据至少需要 72 小时")
    for col in COLS[:-1]:
        frame[col] = pd.to_numeric(frame[col], errors="coerce").replace([np.inf, -np.inf], np.nan)
    frame["wd"] = frame.wd.map({d: k for k, d in enumerate(WIND)})
    invalid = int((frame[POLLUTANTS] < 0).sum().sum())
    frame[POLLUTANTS] = frame[POLLUTANTS].where(frame[POLLUTANTS].ge(0))
    frame["CO"] /= 1000
    values = np.stack([frame[frame.station == sid].set_index("time")[COLS].reindex(times).to_numpy(dtype="float32") for sid in STATION_IDS], axis=1)
    report = {
        "rows": len(frame), "stations": len(STATIONS), "invalid_time": invalid_time,
        "negative_values": invalid, "duplicates": duplicate,
        "jump_flags_pm25": int(np.sum(np.abs(np.diff(values[:, :, 0], axis=0)) >= 150)),
        "start": times[0].isoformat(), "end": times[-1].isoformat(),
        "missing": {col: round(float(np.isnan(values[:, :, i]).mean()), 5) for i, col in enumerate(COLS)},
    }
    tmp = DATA / "observations.tmp.npz"
    np.savez_compressed(tmp, values=values, times=times.to_numpy(dtype="datetime64[h]"))
    tmp.replace(DATA / "observations.npz")
    atomic_json(DATA / "quality.json", report)
    return report


def load_data():
    with np.load(DATA / "observations.npz") as data:
        return data["values"], data["times"]


def features(values):
    pm = values[:, :, 0]
    df = pd.DataFrame(pm)
    variables = [values[:, :, :-1]]
    variables.append(np.stack([np.sin(values[:, :, -1] * np.pi / 8), np.cos(values[:, :, -1] * np.pi / 8)], axis=2))
    for lag in (1, 3, 6, 12, 24, 48, 71):
        variables.append(df.shift(lag).to_numpy()[:, :, None])
    for window in (3, 6, 12, 24, 72):
        variables.append(df.rolling(window, min_periods=max(2, window // 2)).mean().to_numpy()[:, :, None])
    coords = np.array([s[3:] for s in STATIONS])
    distance = np.linalg.norm((coords[:, None] - coords[None, :]) * [0.766, 1], axis=2)
    neighbors = np.argsort(distance, axis=1)[:, 1:4]
    variables.append(pm[:, neighbors])
    return np.concatenate(variables, axis=2).astype("float32")


def design(base, times, origins, steps):
    origin, station, lead = [x.ravel() for x in np.meshgrid(origins, np.arange(len(STATIONS)), steps, indexing="ij")]
    targets = origin + lead
    valid_time = times[0] + targets.astype("timedelta64[h]")
    hour = valid_time.astype(int) % 24
    month = valid_time.astype("datetime64[M]").astype(int) % 12
    dow = (valid_time.astype("datetime64[D]").astype(int) + 3) % 7
    columns = np.column_stack((station, lead, np.sin(hour*np.pi/12), np.cos(hour*np.pi/12), dow, np.sin(month*np.pi/6), np.cos(month*np.pi/6)))
    return np.column_stack((base[origin, station], columns)).astype("float32"), origin, station, lead, targets


def score(truth, estimates, mask):
    return {
        name: {"mae": round(float(np.mean(np.abs(diff))), 3), "rmse": round(float(np.sqrt(np.mean(diff**2))), 3), "n": len(diff)}
        for name, est in estimates.items()
        if len(diff := (est[mask] - truth[mask]))
    }


def train():
    values, times = load_data()
    if times[0] >= TRAIN_END or times[-1] <= TEST_START + np.timedelta64(48, "h"):
        raise ValueError("数据未覆盖指定的训练、验证和测试区间")
    base = features(values)
    pm = values[:, :, 0]
    steps = np.arange(1, 25)
    train_end, test_start = np.searchsorted(times, [TRAIN_END, TEST_START])
    X, origin, station, lead, target = design(base, times, np.arange(71, train_end - 24, 6), steps)
    labels = pm[target, station]
    keep = np.isfinite(labels) & np.isfinite(pm[origin, station])
    model = lgb.LGBMRegressor(objective="regression_l1", n_estimators=115, learning_rate=.12, num_leaves=50,
                              min_child_samples=110, n_jobs=6, random_state=17, verbosity=-1)
    model.fit(X[keep], labels[keep])
    train_n = int(keep.sum())
    del X, labels, keep
    X, origin, station, lead, target = design(base, times, np.arange(train_end, test_start - 24, 6), [24])
    valid = np.isfinite(pm[target, station]) & np.isfinite(pm[origin, station])
    validation = score(pm[target, station], {"persistence": pm[origin, station],
                       "seasonal": pm[target-24, station]}, valid)
    baseline = min(validation, key=lambda k: validation[k]["mae"])
    X, origin, station, lead, target = design(base, times, np.arange(train_end, test_start - 24, 6), steps)
    calibration_truth = pm[target, station]
    calibration_prediction = np.maximum(model.predict(X), 0)
    calibration_valid = np.isfinite(calibration_truth) & np.isfinite(pm[origin, station])
    residuals = np.abs(calibration_prediction - calibration_truth)
    widths = {str(h): round(float(np.quantile(residuals[calibration_valid & (lead == h)], .8, method="higher")), 3)
              for h in steps if np.any(calibration_valid & (lead == h))}
    X, origin, station, lead, target = design(base, times, np.arange(test_start, len(times) - 24, 6), steps)
    truth = pm[target, station]
    estimates = {
        "lightgbm": np.maximum(model.predict(X), 0),
        "persistence": pm[origin, station],
        "seasonal": pm[target-24, station],
    }
    common = np.logical_and.reduce([np.isfinite(truth), *[np.isfinite(x) for x in estimates.values()]])
    if not np.any(common & (lead == 24)):
        raise ValueError("独立测试集没有可评分的 24 小时样本")
    by_lead = {str(step): score(truth, estimates, common & (lead == step)) for step in steps}
    coverage = {}
    for h in steps:
        mask = common & (lead == h)
        width = widths.get(str(h))
        if mask.any() and width is not None:
            hit = np.abs(truth[mask] - estimates["lightgbm"][mask]) <= width
            coverage[str(h)] = {"coverage": round(float(hit.mean()), 4), "n": int(mask.sum()), "half_width": width}
    ref = by_lead["24"][baseline]["mae"]
    gain = (ref - by_lead["24"]["lightgbm"]["mae"]) / ref if ref else 0
    report = {
        "version": VERSION, "baseline": baseline, "gain24": round(gain, 5),
        "selected": "lightgbm" if gain >= .1 else baseline, "training_samples": train_n,
        "train": [str(times[0]), str(times[train_end-1])],
        "validation": [str(times[train_end]), str(times[test_start-1])],
        "test": [str(times[test_start]), str(times[-1])],
        "overall": score(truth, estimates, common), "lead": by_lead, "interval": {"nominal": .8, "lead": coverage},
        "stations": {sid: score(truth, estimates, common & (station == i)) for i, sid in enumerate(STATION_IDS)},
        "bands": {label: score(truth, estimates, common & (truth >= low) & (truth < high))
                  for label, low, high in [("0–35", 0, 35), ("35–75", 35, 75), ("75–150", 75, 150), ("≥150", 150, np.inf)]},
    }
    tmp = DATA / "model.tmp"
    model.booster_.save_model(str(tmp))
    tmp.replace(DATA / "model.txt")
    atomic_json(DATA / "metrics.json", report)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["import", "train"])
    parser.add_argument("file", nargs="?")
    args = parser.parse_args()
    result = prepare(args.file) if args.command == "import" else train()
    print(json.dumps(result, ensure_ascii=True))


