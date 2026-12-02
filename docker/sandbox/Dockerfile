# Kenshio Sidecar 沙箱镜像（Python/Bash 执行 + 中文图表 / PDF / Office / EPUB）。
#
# 安全约束由 docker-compose 提供：internal 网络、只读根、非 root、tmpfs /tmp、
# 只挂载 data/workspaces。镜像本身不包含任何 API Key 或业务源码。
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# 中文字体（matplotlib 中文标签必须）+ 最小运行依赖。
RUN apt-get update && apt-get install -y --no-install-recommends \
      acl \
      fonts-noto-cjk \
      ca-certificates \
      util-linux \
    && rm -rf /var/lib/apt/lists/*

# 高频数据处理 / 图表 / 表格 / PDF / Office / EPUB 库；不安装任何 Web 框架。
COPY requirements.txt /opt/sandbox/requirements.txt
RUN pip install --no-cache-dir -r /opt/sandbox/requirements.txt

RUN groupadd -g 1000 sandbox-srv \
    && useradd -u 1000 -g 1000 -M -s /usr/sbin/nologin sandbox-srv \
    && groupadd -g 1001 sandbox-runner \
    && useradd -u 1001 -g 1001 -M -s /usr/sbin/nologin sandbox-runner \
    && install -d -m 0711 -o 1000 -g 1000 /workspaces

WORKDIR /opt/sandbox
COPY matplotlibrc /opt/sandbox/matplotlibrc
COPY server.py /opt/sandbox/server.py
RUN chmod 0755 /opt/sandbox/server.py \
    && chmod 0644 /opt/sandbox/matplotlibrc

ENV MPLBACKEND=Agg \
    MATPLOTLIBRC=/opt/sandbox

USER 1000:1000
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3).read()" || exit 1

CMD ["python3", "/opt/sandbox/server.py"]
