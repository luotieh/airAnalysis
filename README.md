# 北京空气质量时空可视化与预测系统

使用真实历史数据的中文网页。包含综合概览、时空分析、历史分析、预测分析、模型评估和数据管理六个页面。建议先在“时空分析”播放小时回放，再到“预测分析”比较 LightGBM 预测与事后实测。

- [系统规格](SPEC.md)
- [模型评估报告](EVALUATION.md)
- FastAPI 接口文档位于启动后的 `/docs`，接口前缀为 `/api/v1`。

## 本机运行

需要 Python 3.11 或更新版本、Node.js 22.12 或更新版本。项目已附带 UCI 历史压缩包、规范化数据、模型及评估结果。

```powershell
python -m pip install -r requirements.txt
npm --prefix web ci
npm --prefix web run build
python -m uvicorn app:app --host 127.0.0.1 --port 8765
```

打开 <http://127.0.0.1:8765/>。安装依赖后，历史模式无需外部网络。CAMS 参考需要服务端联网。本地端口被占用时，可修改启动端口。

重新生成历史数据及模型：

```powershell
python model.py import
python model.py train
```

`model.py import` 也可接收自备 UCI 格式 ZIP 或合并后的 CSV。通过管理页操作时，启动服务前请设置 `AIR_ADMIN_TOKEN`，再在页面输入同一令牌。导入后运行训练任务生成匹配的模型。

## Docker Compose

```powershell
docker compose up --build -d
```

打开 <http://127.0.0.1:8765/>。Compose 包含 FastAPI、Nginx、PostgreSQL/PostGIS，默认绑定本机回环地址。历史演示直接读取版本化的本地数据和模型。在线数据与预测批次写入 PostgreSQL。生产环境应提供独立密码、令牌和合适的反向代理配置。

## 在线站点数据接入

设置 `AIR_FEED_URL`、`AIR_FEED_NAME`，按需提供 `AIR_FEED_TOKEN`。启用采集进程：

```powershell
docker compose --profile online up --build -d
```

数据源应返回带时区的整点观测，站点 ID 对应 `data/stations.json`。单位使用 `μg/m³` 或 `mg/m³`。例如：

```json
{
  "observations": [
    {"station": "Dongsi", "metric": "PM2.5", "time": "2026-11-30T08:00:00+08:00", "value": 32, "unit": "μg/m³"}
  ]
}
```

采集进程每小时尝试更新。观测超过 2 小时会标记数据延迟。当前在线推理采用持续性基线。在线 LightGBM 和预测区间需要用同口径近期数据完成训练、校准和独立验证后启用。CAMS 参考是约 0.4° 的模式网格数据，临近站点可能共享一个网格值。

## 口径与来源

- 历史数据来自 Song Chen 的北京多站点空气质量数据集。原始包按 CC BY 4.0 署名，标准化处理保留缺测并将 CO 转换为 mg/m³。[UCI 数据集](https://doi.org/10.24432/C5RK5G)
- 站点位置采用所引论文中的近似坐标。行政区边界来自阿里云 DataV，用作离线示意底图。[站点坐标表](https://www.mdpi.com/2071-1050/14/9/5104) · [DataV 北京边界](https://geo.datav.aliyun.com/areas_v3/bound/110000_full.json)
- 历史站点综合 AQI 按 HJ 633—2026 的实时报规则统一重算。日历及月统计展示污染物浓度，系统预测目标为 PM2.5 小时浓度。[HJ 633—2026](https://www.mee.gov.cn/ywgz/fgbz/bz/bzwb/jcffbz/202602/t20260225_1144441.shtml)
- 外部模式参考由 Open-Meteo 转发 Copernicus CAMS Global 数据。[Open-Meteo 空气质量 API](https://open-meteo.com/en/docs/air-quality-api)

## 本次验收

已验证前端生产构建、真实数据导入与训练、历史与预测 API、CAMS 接口、管理员未授权拦截、Compose 配置解析，以及浏览器地图、回放、插值开关、历史热力图、预测明细、模型对比、历史预测区间和质量报告。当前环境 Docker 引擎未运行，容器组合及授权在线站点源尚未联调。P2 扩展模型、气象关联与特征贡献尚未纳入本版。


