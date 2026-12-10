# syntax=docker/dockerfile:1
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    ANGELIT_DATA_DIR=/data \
    ANGELIT_DYNAMIC_TOOLS_DIR=/app/dynamic_tools \
    ANGELIT_HEALTH_PORT=8787

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py ./
RUN mkdir -p /data /app/dynamic_tools

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8787/health', timeout=3).read()" || exit 1

# stdio MCP is spoken over `docker exec -i angelit-mcp python /app/server.py`.
# The entrypoint is not an interactive shell, so the container stays healthy
# even when no MCP client is attached.
CMD ["python", "/app/server.py"]
