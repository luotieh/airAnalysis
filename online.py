"""Online adapter for an authorized station feed, plus an independent CAMS reference."""
import functools
import json
import os
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import psycopg
from fastapi import HTTPException

from model import DATA, POLLUTANTS, STATIONS, STATION_IDS, atomic_json

SHANGHAI = ZoneInfo("Asia/Shanghai")


def read_url(url, token=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=12) as response:
        blob = response.read(2_000_001)
    if len(blob) > 2_000_000:
        raise ValueError("上游响应过大")
    return json.loads(blob)


def iso(t):
    return t.astimezone(SHANGHAI).isoformat()


def connect():
    return psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=5)


def source_name():
    return os.getenv("AIR_FEED_NAME") or "已授权站点数据"


def normalize(payload, now):
    measurements = payload["observations"]
    if not isinstance(measurements, list):
        raise ValueError("observations 应为数组")
    results = []
    for row in measurements:
        sid, metric = row["station"], row["metric"]
        observed = datetime.fromisoformat(row["time"])
        if (sid not in STATION_IDS or metric not in POLLUTANTS or observed.tzinfo is None or
                observed.minute or observed.second or observed.microsecond or observed > now or observed < now-timedelta(days=7)):
            continue
        value = float(row["value"])
        unit = row["unit"]
        if not 0 <= value < 1_000_000 or unit not in {"μg/m³", "µg/m³", "ug/m3", "mg/m³", "mg/m3"}:
            continue
        is_mg = unit.startswith("mg")
        normalized = value * (1000 if is_mg and metric != "CO" else .001 if not is_mg and metric == "CO" else 1)
        results.append((source_name(), sid, metric, observed, value, unit, normalized, now))
    if not results:
        raise ValueError("上游未返回可用观测")
    return results


def collect():
    feed = os.getenv("AIR_FEED_URL")
    now = datetime.now(timezone.utc)
    if not feed or not os.getenv("DATABASE_URL"):
        return {"state":"unconfigured"}
    try:
        rows = normalize(read_url(feed, os.getenv("AIR_FEED_TOKEN")), now)
        with connect() as conn, conn.cursor() as cursor:
            cursor.executemany("""INSERT INTO online_observations (source,station,metric,observed_at,raw_value,raw_unit,value,received_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (source,station,metric,observed_at) DO UPDATE SET
                raw_value=EXCLUDED.raw_value, raw_unit=EXCLUDED.raw_unit, value=EXCLUDED.value, received_at=EXCLUDED.received_at""", rows)
            cursor.execute("SELECT max(observed_at) FROM online_observations WHERE source=%s", (source_name(),))
            observed = cursor.fetchone()[0]
            cursor.execute("""INSERT INTO online_runs (source,issued_at,data_cutoff,model,points)
                SELECT source,%s,observed_at,'persistence-v1',jsonb_object_agg(station,value)
                FROM online_observations WHERE source=%s AND observed_at=%s AND metric='PM2.5'
                GROUP BY source,observed_at""", (now,source_name(),observed)) if now-observed <= timedelta(hours=2) else None
        result = {"state":"stale" if now-observed>timedelta(hours=2) else "ready","time":iso(observed),"collected_at":iso(now)}
    except Exception as error:
        # Avoid recording provider URL, credentials or database strings.
        result = {"state":"error","error_type":type(error).__name__,"collected_at":iso(now)}
    DATA.mkdir(parents=True,exist_ok=True)
    atomic_json(DATA / "online-status.json", result)
    return result


def current(metric, district):
    from app import aqi
    if not os.getenv("AIR_FEED_URL") or not os.getenv("DATABASE_URL"):
        raise HTTPException(503,"在线站点数据源未配置。可切换至历史研究模式。")
    try:
        with connect() as conn:
            result = conn.execute("""SELECT station,metric,value,observed_at FROM online_observations
              WHERE source=%s AND observed_at=(SELECT max(observed_at) FROM online_observations WHERE source=%s)""",
              (source_name(),source_name())).fetchall()
    except psycopg.Error:
        raise HTTPException(503,"在线站点数据库暂不可用")
    if not result:
        raise HTTPException(503,"在线源尚无观测")
    t = result[0][3]
    values = {(sid,m):float(v) for sid,m,v,_ in result}
    return {"source":source_name(),"mode":"online","metric":metric,"unit":"mg/m³" if metric=="CO" else "μg/m³","time":iso(t),
            "state":"stale" if datetime.now(timezone.utc)-t>timedelta(hours=2) else "ready",
            "stations":[{"id":s[0],"value":values.get((s[0],metric)),
                         "quality":"observed" if (s[0],metric) in values else "missing",
                         "aqi":aqi([values.get((s[0],m),float("nan")) for m in POLLUTANTS])}
                        for s in STATIONS if not district or district==s[2]]}


def prediction(station, district):
    from app import station_indices
    if not os.getenv("AIR_FEED_URL") or not os.getenv("DATABASE_URL"):
        raise HTTPException(503,"在线站点数据源未配置。可查看历史回测或 CAMS 参考。")
    try:
        with connect() as conn:
            row = conn.execute("SELECT issued_at,data_cutoff,model,points FROM online_runs WHERE source=%s ORDER BY issued_at DESC LIMIT 1",(source_name(),)).fetchone()
    except psycopg.Error:
        raise HTTPException(503,"在线预测数据库暂不可用")
    if not row:
        raise HTTPException(503,"在线预测尚未生成")
    issued,observed,model,points = row
    clock = issued.replace(minute=0,second=0,microsecond=0)
    return {"source":source_name(),"mode":"online","metric":"PM2.5","unit":"μg/m³","model":"persistence","model_version":model,
            "state":"stale" if datetime.now(timezone.utc)-observed>timedelta(hours=2) else "ready",
            "data_cutoff":iso(observed),"issued_at":iso(issued),"targets":[iso(clock+timedelta(hours=h)) for h in range(1,25)],
            "records":[{"id":STATION_IDS[i],"history":[],"history_times":[],"values":[points.get(STATION_IDS[i])]*24}
                       for i in station_indices(station,district)]}


@functools.lru_cache(maxsize=2)
def cams(_bucket):
    base = "https://air-quality-api.open-meteo.com/v1/air-quality?"
    query = {"latitude":",".join(str(s[4]) for s in STATIONS),"longitude":",".join(str(s[3]) for s in STATIONS),
             "domains":"cams_global","hourly":"pm2_5","forecast_hours":26,"timezone":"Asia/Shanghai"}
    payload = read_url(base + urllib.parse.urlencode(query))
    if not isinstance(payload,list) or len(payload)!=len(STATIONS):
        raise ValueError("无效 CAMS 响应")
    return payload,datetime.now(timezone.utc)


def reference(station,district):
    from app import station_indices
    try:
        payload,fetched = cams(int(time.time()//3600))
        clock = fetched.astimezone(SHANGHAI).replace(minute=0,second=0,microsecond=0)
        targets = [clock+timedelta(hours=h) for h in range(1,25)]
        records = []
        for i in station_indices(station,district):
            hourly = payload[i]["hourly"]
            lookup = dict(zip(hourly["time"],hourly["pm2_5"]))
            records.append({"id":STATION_IDS[i],"history":[],"history_times":[],
                            "values":[lookup.get(t.isoformat(timespec="minutes")[:16]) for t in targets]})
        if records and not any(v is not None for r in records for v in r["values"]):
            raise ValueError("无未来时段数据")
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(503,"CAMS 参考暂不可用")
    return {"source":"Open-Meteo / Copernicus CAMS Global","mode":"external","metric":"PM2.5","unit":"μg/m³",
            "model":"CAMS Global","model_version":"全球网格 · 约 0.4°","issued_at":None,"fetched_at":iso(fetched),
            "data_cutoff":None,"targets":[iso(t) for t in targets],"records":records}


if __name__ == "__main__":
    while True:
        print(json.dumps(collect(),ensure_ascii=False),flush=True)
        time.sleep(3600)


