import csv
import functools
import io
import json
import math
import os
import secrets
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from model import DATA, ROOT, POLLUTANTS, STATIONS, STATION_IDS, TEST_START, atomic_json, design, features, load_data, prepare, train

app = FastAPI(title="北京空气质量时空分析 API")
api = APIRouter(prefix="/api/v1")
jobs_lock = threading.Lock()
SOURCE = "UCI Beijing Multi-Site Air Quality"
TZ = "+08:00"
INDEX = [0, 50, 100, 150, 200, 300, 400, 500]
AQI = {
    "PM2.5": [0, 35, 60, 115, 150, 250, 350, 500],
    "PM10": [0, 50, 120, 250, 350, 420, 500, 600],
    "SO2": [0, 150, 500, 650, 800],
    "NO2": [0, 100, 200, 700, 1200, 2340, 3090, 3840],
    "CO": [0, 5, 10, 35, 60, 90, 120, 150],
    "O3": [0, 160, 200, 300, 400, 800, 1000, 1200],
}
CATEGORIES = ["优", "良", "轻度污染", "中度污染", "重度污染", "严重污染"]


def aqi(row):
    pieces = {m: (max(1, math.ceil(float(np.interp(round(float(v), 1 if m == "CO" else 0), AQI[m], INDEX[:len(AQI[m])])) - 1e-10))
                  if np.isfinite(v) else None) for m, v in zip(POLLUTANTS, row)}
    value = max((x for x in pieces.values() if x is not None), default=0)
    if len([x for x in pieces.values() if x is not None]) < 6 and value <= 100:
        value = 0
    category = next((label for limit, label in zip(INDEX[1:7], CATEGORIES) if value <= limit), CATEGORIES[-1]) if value else None
    return {"value": value or None, "category": category, "iaqi": pieces,
            "primary": [m for m, x in pieces.items() if value > 50 and x == value], "standard": "HJ 633—2026"}


def report(name):
    path = DATA / (name + ".json")
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


@functools.lru_cache(maxsize=2)
def dataset(_version):
    values, times = load_data()
    return values, times, features(values)


def data():
    path = DATA / "observations.npz"
    if not path.exists():
        raise HTTPException(503, "尚未导入历史数据")
    return dataset(path.stat().st_mtime_ns)


def stamp(t):
    return str(np.datetime64(t, "h")) + ":00:00" + TZ


def hour(value):
    try:
        t = pd.Timestamp(value)
        if pd.isna(t):
            raise ValueError()
        if t.tzinfo is not None:
            t = t.tz_convert("Asia/Shanghai").tz_localize(None)
        return np.datetime64(t, "h")
    except (ValueError, TypeError, OverflowError):
        raise HTTPException(422, "无效日期或时间")


def index(times, value):
    if value is None:
        return len(times)-1
    t = hour(value)
    i = int(np.searchsorted(times, t))
    if i == len(times) or times[i] != t:
        raise HTTPException(404, "该小时超出数据范围")
    return i


def station_indices(station=None, district=None):
    ids = station.split(",") if station else STATION_IDS
    if any(s not in STATION_IDS for s in ids) or (station and len(ids) > 4):
        raise HTTPException(422, "请选择最多 4 个有效站点")
    return [i for i,s in enumerate(STATIONS) if s[0] in ids and (not district or s[2] == district)]


def clean(v):
    return round(float(v), 3) if np.isfinite(v) else None


def metadata(metric="PM2.5"):
    if metric not in POLLUTANTS:
        raise HTTPException(422, "未知指标")
    return {"metric": metric, "unit": "mg/m³" if metric == "CO" else "μg/m³", "source": SOURCE, "mode": "historical"}


def point(i, v):
    return {"id": STATION_IDS[i], "value": clean(v), "quality": "observed" if np.isfinite(v) else "missing"}


@api.get("/stations")
def stations():
    return {"stations": [dict(zip(("id", "name", "district", "lon", "lat"), s), crs="WGS84", coordinate_quality="approximate") for s in STATIONS]}


@api.get("/boundary")
def boundary():
    return FileResponse(ROOT / "data/beijing.geojson", media_type="application/geo+json")


@api.get("/data/status")
def status():
    return {"history": report("quality"), "forecast": bool(report("metrics")), "online": report("online-status") or {"state": "unconfigured"}}


@api.get("/observations/latest")
def latest(time: str | None = None, metric: str = "PM2.5", district: str | None = None, mode: str = "historical"):
    meta = metadata(metric)
    if mode == "online":
        from online import current
        return current(metric, district)
    if mode != "historical":
        raise HTTPException(422, "未知数据模式")
    values, times, _ = data()
    t = index(times, time)
    col = POLLUTANTS.index(metric)
    return {**meta, "time": stamp(times[t]),
            "stations": [{**point(i, values[t, i, col]), "aqi": aqi(values[t, i, :6])} for i in station_indices(district=district)]}


def select_period(times, start, end, maximum):
    end_time = hour(end) if end else times[-1]
    start_time = hour(start) if start else end_time - np.timedelta64(23, "h")
    if start_time > end_time or (end_time - start_time).astype(int) >= maximum:
        raise HTTPException(422, f"时间跨度应为 1～{maximum} 小时")
    first, last = np.searchsorted(times, [start_time, end_time], side="left")
    if last < len(times) and times[last] == end_time:
        last += 1
    return int(first), int(last)


@api.get("/observations")
def observations(start: str | None = None, end: str | None = None, metric: str = "PM2.5",
                 station: str | None = None, district: str | None = None):
    meta = metadata(metric)
    values, times, _ = data()
    a,b = select_period(times, start, end, 744)
    ids = station_indices(station, district)
    return {**meta, "times": [stamp(t) for t in times[a:b]],
            "series": [{"id": STATION_IDS[i], "values": [clean(x) for x in values[a:b,i,POLLUTANTS.index(metric)]]} for i in ids]}


@api.get("/statistics")
def statistics(start: str | None = None, end: str | None = None, metric: str = "PM2.5", station: str | None = None,
               district: str | None = None, grain: str = Query("day", pattern="^(day|month|hour)$")):
    meta = metadata(metric)
    values, times, _ = data()
    a,b = select_period(times, start, end, 24*366)
    ids = station_indices(station, district)
    matrix = values[a:b, ids, POLLUTANTS.index(metric)]
    local = pd.DatetimeIndex(times[a:b])
    keys = local.strftime({"hour":"%H", "day":"%Y-%m-%d", "month":"%Y-%m"}[grain])
    rows = []
    for key in sorted(set(keys)):
        cells = matrix[keys==key]
        good = cells[np.isfinite(cells)]
        if grain == "day":
            expected = 24 * len(ids)
        elif grain == "month":
            expected = pd.Period(key).days_in_month * 24 * len(ids)
        else:
            expected = cells.size
        rate = len(good) / expected if expected else 0
        rows.append({"period":key, "valid":len(good), "expected":expected, "coverage":round(rate,4),
                     "value":clean(good.mean()) if len(good) and rate >= .75 else None})
    return {**meta, "grain":grain, "stations":len(ids), "rows":rows}


@functools.lru_cache(maxsize=2)
def booster(_version):
    return lgb.Booster(model_file=str(DATA / "model.txt"))


@api.get("/forecasts")
def forecasts(issued_at: str | None = None, station: str | None = None, district: str | None = None, mode: str = "historical"):
    if mode == "external":
        from online import reference
        return reference(station, district)
    if mode == "online":
        from online import prediction
        return prediction(station, district)
    if mode != "historical":
        raise HTTPException(422, "未知数据模式")
    values, times, base = data()
    path = DATA / "model.txt"
    metrics = report("metrics")
    if not path.exists() or not metrics:
        raise HTTPException(503, "请先完成预测模型训练")
    t = index(times, issued_at) if issued_at is not None else len(times)-25
    if times[t] < TEST_START or t < 71 or t + 24 >= len(times):
        raise HTTPException(422, "请选择独立测试区间内且有后续 24 小时的历史发布时刻")
    ids = station_indices(station,district)
    pm = values[:,:,0]
    X, origin, idx, lead, target = design(base, times, [t], np.arange(1,25))
    model = metrics["selected"]
    estimates = {"persistence": pm[origin,idx], "seasonal":pm[target-24,idx]}
    estimates["lightgbm"] = np.maximum(booster(path.stat().st_mtime_ns).predict(X, num_threads=2), 0)
    calibration = metrics.get("interval", {}).get("lead", {})
    def interval_for(i):
        return [
            [clean(max(0, v-width)), clean(v+width)] if model == "lightgbm" and width is not None and np.isfinite(pm[t,i]) else None
            for h,v in enumerate(estimates[model][idx==i], 1)
            for width in [calibration.get(str(h),{}).get("half_width")]
        ]
    return {**metadata(), "mode":"backtest", "issued_at":stamp(times[t]), "data_cutoff":stamp(times[t]),
            "interval_nominal": metrics.get("interval",{}).get("nominal") if model == "lightgbm" else None,
            "model_version":metrics["version"], "model":model,
            "targets":[stamp(x) for x in times[t+1:t+25]], "records":[
                {"id":STATION_IDS[i], "history_times":[stamp(x) for x in times[t-23:t+1]],
                 "history":[clean(v) for v in pm[t-23:t+1,i]],
                 "actual":[clean(v) for v in pm[t+1:t+25,i]],
                 "values":[clean(v) if np.isfinite(pm[t,i]) else None for v in estimates[model][idx==i]],
                 "interval":interval_for(i),
                 "candidate":[clean(v) if np.isfinite(pm[t,i]) else None for v in estimates["lightgbm"][idx==i]]} for i in ids]}


@api.get("/models/metrics")
def metrics():
    r = report("metrics")
    if not r:
        raise HTTPException(503, "评估报告尚未生成")
    return {**metadata(), **r, "mode":"backtest"}


@api.get("/exports")
def export(start: str | None = None, end: str | None = None, metric: str = "PM2.5",
           station: str | None = None, district: str | None = None, mode: str = "historical", issued_at: str | None = None):
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["time", "station", "value", "unit", "metric", "source", "mode", "quality", "issued_at", "model_version"])
    if mode == "backtest":
        r = forecasts(issued_at, station, district)
        for row in r["records"]:
            for t, v in zip(r["targets"], row["values"]):
                writer.writerow([t,row["id"],v,r["unit"],r["metric"],r["source"],mode,"predicted" if v is not None else "missing",r["issued_at"],r["model_version"]])
    elif mode == "historical":
        r = observations(start, end, metric, station, district)
        for row in r["series"]:
            for t, v in zip(r["times"], row["values"]):
                writer.writerow([t,row["id"],v,r["unit"],metric,r["source"],mode,"observed" if v is not None else "missing","",""])
    else:
        raise HTTPException(422,"未知导出模式")
    return Response("\ufeff"+out.getvalue(),media_type="text/csv; charset=utf-8",headers={"Content-Disposition":"attachment; filename=beijing-air.csv"})


@functools.lru_cache(maxsize=1)
def spatial_grid():
    geo = json.loads((ROOT / "data/beijing.geojson").read_text(encoding="utf-8"))
    polygons = [(f["properties"]["name"], p) for f in geo["features"]
                for p in (f["geometry"]["coordinates"] if f["geometry"]["type"]=="MultiPolygon" else [f["geometry"]["coordinates"]])]
    def inside(x,y,ring):
        return sum((ay>y)!=(by>y) and x < (bx-ax)*(y-ay)/(by-ay)+ax
                   for (ax,ay),(bx,by) in zip(ring,ring[1:])) % 2
    size = .023
    cells = []
    for x in np.arange(115.4,117.55,size):
        for y in np.arange(39.4,41.12,size):
            named = next((name for name,p in polygons if inside(x,y,p[0]) and not any(inside(x,y,h) for h in p[1:])),None)
            if named:
                cells.append((round(float(x),5),round(float(y),5),named))
    xy = np.array([(x,y) for x,y,_ in cells])
    st = np.array([s[3:] for s in STATIONS])
    dist = np.linalg.norm((xy[:,None]-st[None,:])*[85,111],axis=2)
    return cells,dist,size


@api.get("/spatial/field")
def field(time: str | None = None, metric: str = "PM2.5", district: str | None = None, issued_at: str | None = None,
          step: int = Query(1, ge=1, le=24)):
    if issued_at:
        r = forecasts(issued_at, district=district)
        pts = [{"id":x["id"],"value":x["values"][step-1]} for x in r["records"]]
        mode, metric, valid = "forecast_interpolation", "PM2.5", r["targets"][step-1]
    else:
        r = latest(time, metric, district)
        pts, mode, valid = r["stations"], "observation_interpolation", r["time"]
    cells, distance, size = spatial_grid()
    known = {p["id"]:p["value"] for p in pts if p["value"] is not None}
    present = np.array([s in known for s in STATION_IDS])
    weights = np.where((distance<=30) & present, 1/np.maximum(distance,.15)**2,0)
    valid_cells = (weights>0).sum(axis=1)>=3
    estimates = (weights @ np.array([known.get(s,0) for s in STATION_IDS]))/np.maximum(weights.sum(axis=1),1e-12)
    return {**metadata(metric), "mode":mode,"time":valid,"grid_size":size,"radius_km":30,"min_neighbors":3,
            "cells":[[x,y,clean(estimates[i])] for i,(x,y,name) in enumerate(cells) if valid_cells[i] and (not district or district==name)]}


def admin(authorization: str | None = Header(None)):
    token = os.getenv("AIR_ADMIN_TOKEN")
    if not token or not authorization or not secrets.compare_digest(authorization.encode(), ("Bearer "+token).encode()):
        raise HTTPException(401,"管理员令牌无效或服务尚未配置令牌")


def job(kind, fn, cleanup=None):
    if not jobs_lock.acquire(blocking=False):
        if cleanup:
            cleanup()
        raise HTTPException(409,"已有任务正在运行")
    record = {"id":uuid.uuid4().hex,"kind":kind,"state":"running","time":datetime.now(timezone.utc).isoformat()}
    jobdir = DATA / "jobs"
    try:
        jobdir.mkdir(parents=True,exist_ok=True)
        path = jobdir/(record["id"]+".json")
        atomic_json(path,record)
    except Exception:
        jobs_lock.release()
        if cleanup:
            cleanup()
        raise

    def run():
        try:
            record.update(state="complete",result=fn())
        except Exception as exc:
            record.update(state="failed",error=str(exc))
        finally:
            try:
                atomic_json(path,record)
                if cleanup:
                    cleanup()
            finally:
                jobs_lock.release()
    threading.Thread(target=run,daemon=True).start()
    return record.copy()


@api.get("/admin/jobs",dependencies=[Depends(admin)])
def jobs():
    paths = sorted((DATA / "jobs").glob("*.json"),key=lambda p:p.stat().st_mtime,reverse=True)[:30]
    return [json.loads(p.read_text(encoding="utf-8")) for p in paths]


@api.post("/admin/imports",status_code=202,dependencies=[Depends(admin)])
def imports(file: UploadFile):
    if Path(file.filename or "").suffix.lower() not in {".csv", ".zip"}:
        raise HTTPException(415,"请上传 UCI 格式的 CSV 或 ZIP")
    blob = file.file.read(16_000_001)
    if len(blob)>16_000_000:
        raise HTTPException(413,"上传大小上限为 16 MB")
    DATA.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=DATA,delete=False) as tmp:
        tmp.write(blob)
        path = Path(tmp.name)
    def process():
        result = prepare(path)
        revision = DATA / "imports"
        revision.mkdir(exist_ok=True)
        path.replace(revision / (path.name + Path(file.filename).suffix.lower()))
        # A revised observation archive requires a corresponding new model.
        (DATA / "metrics.json").unlink(missing_ok=True)
        return result
    return job("import", process, lambda:path.unlink(missing_ok=True))


@api.post("/admin/training-jobs",status_code=202,dependencies=[Depends(admin)])
def training_jobs():
    return job("training",train)


app.include_router(api)
dist = ROOT / "web/dist"
if (dist / "index.html").exists():
    app.mount("/", StaticFiles(directory=dist, html=True), name="frontend")




