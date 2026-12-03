# syntax=docker/dockerfile:1.7
# Kenshio Sidecar 沙箱镜像（Python/Bash 执行 + 中文图表 / PDF / Office / EPUB）。
#
# 协调器使用最小 capabilities，脚本降权到独立 UID 并禁网。
FROM python:3.12-slim

ARG APT_MIRROR=""
ARG PIP_INDEX_URL=""

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# 中文字体（matplotlib 中文标签必须）+ 最小运行依赖。
RUN set -eu; \
    if [ -n "${APT_MIRROR}" ]; then \
      mirror="${APT_MIRROR#https://}"; \
      mirror="${mirror#http://}"; \
      mirror="${mirror%/}"; \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        [ -f "$f" ] && sed -i -E "s|https?://deb\.debian\.org|https://${mirror}|g; s|https?://security\.debian\.org|https://${mirror}|g" "$f"; \
      done; \
    fi; \
    apt-get update && apt-get install -y --no-install-recommends \
      acl \
      fonts-noto-cjk \
      ca-certificates \
      libseccomp2 \
      util-linux \
    && rm -rf /var/lib/apt/lists/*

# 高频数据处理 / 图表 / 表格 / PDF / Office / EPUB 库；不安装任何 Web 框架。
COPY requirements.txt /opt/sandbox/requirements.txt
RUN --mount=type=cache,target=/root/.cache/pip \
    set -eu; \
    if [ -n "${PIP_INDEX_URL}" ]; then \
      PIP_NO_CACHE_DIR=0 pip install -i "${PIP_INDEX_URL}" -r /opt/sandbox/requirements.txt; \
    else \
      PIP_NO_CACHE_DIR=0 pip install -r /opt/sandbox/requirements.txt; \
    fi

RUN install -d -m 0711 -o 1000 -g 1000 /workspaces

WORKDIR /opt/sandbox
COPY matplotlibrc /opt/sandbox/matplotlibrc
COPY server.py /opt/sandbox/server.py
COPY runner.py /opt/sandbox/runner.py
RUN chmod 0755 /opt/sandbox/server.py \
    && chmod 0644 /opt/sandbox/runner.py \
    && chmod 0644 /opt/sandbox/matplotlibrc

ENV MPLBACKEND=Agg \
    MATPLOTLIBRC=/opt/sandbox

USER 0:0
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3).read()" || exit 1

CMD ["python3", "/opt/sandbox/server.py"]
