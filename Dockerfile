FROM node:22-bookworm-slim AS frontend
WORKDIR /build
COPY web/package*.json ./
RUN npm ci
COPY web/index.html web/main.tsx web/style.css web/vite.config.ts ./
RUN npm run build

FROM python:3.12-slim AS app
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py model.py online.py ./
COPY data/beijing.geojson data/stations.json data/uci.zip data/observations.npz data/quality.json data/model.txt data/metrics.json ./data/
COPY --from=frontend /build/dist ./web/dist
ENV PYTHONUNBUFFERED=1
EXPOSE 8765
CMD ["python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8765"]

