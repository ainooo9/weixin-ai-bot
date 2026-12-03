# Claude Code 沙箱镜像
# 目标：一个容器 = 一个用户的一间「黑箱」，只能看到 /work，看不到宿主机任何东西。
#
# 构建：
#   docker build -t claude-sandbox:3 ./sandbox/image
# 国内拉不动基础镜像时：
#   docker build --build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-slim -t claude-sandbox:3 ./sandbox/image

ARG BASE_IMAGE=node:22-slim
FROM ${BASE_IMAGE}

ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    TZ=Asia/Shanghai

# 直连 deb.debian.org 在国内常被卡住，构建时统一换成清华源
RUN set -eux; \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do \
      [ -f "$f" ] || continue; \
      sed -i 's|http://deb.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g; s|http://security.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g' "$f"; \
    done

# 常用工具：git 做代码操作，ripgrep 是 Claude Code 搜索依赖，curl 排障用，
# python3 用来跑数据处理类小任务；pip 装 Office/PDF 读写库，让沙箱用户也能生成表格和文档
RUN apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      ca-certificates git ripgrep curl less python3 python3-pip ffmpeg \
 && rm -rf /var/lib/apt/lists/*

# 生成 Excel / Word / PDF 所需的 Python 库；镜像源失败时回退官方源
RUN pip3 install --break-system-packages --no-cache-dir -i "${PIP_INDEX_URL}" \
      openpyxl python-docx reportlab pypdf \
 || pip3 install --break-system-packages --no-cache-dir \
      openpyxl python-docx reportlab pypdf

# 视频下载：yt-dlp + 浏览器指纹伪装 + YouTube 签名解析；ffmpeg 用于音视频合并
RUN pip3 install --break-system-packages --no-cache-dir -i "${PIP_INDEX_URL}" \
      yt-dlp curl_cffi yt-dlp-ejs \
 || pip3 install --break-system-packages --no-cache-dir \
      yt-dlp curl_cffi yt-dlp-ejs

# 沙箱内 yt-dlp 默认配置：伪装成 Chrome、用 node 解 YouTube 签名、输出 mp4
RUN printf '%s\n' \
      '--impersonate chrome' \
      '--js-runtimes node' \
      '--merge-output-format mp4' \
      '--no-playlist' \
      '--no-mtime' \
      '--retries 10' \
      > /etc/yt-dlp.conf \
 && chmod 644 /etc/yt-dlp.conf

# 装 Claude Code（走国内镜像源，装完清缓存压体积）
RUN npm config set registry "${NPM_REGISTRY}" \
 && npm install -g @anthropic-ai/claude-code \
 && npm cache clean --force

# 非 root 用户运行，容器内再降一层权限
RUN useradd -m -u 10001 -s /bin/bash agent \
 && mkdir -p /work /home/agent/.claude /home/agent/.config \
 && chown -R agent:agent /work /home/agent

USER agent
WORKDIR /work

# 关掉自动更新和非必要网络请求：容器是一次性的，这些只会拖慢启动
ENV DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    CLAUDE_CONFIG_DIR=/home/agent/.claude \
    HOME=/home/agent

ENTRYPOINT ["claude"]
CMD ["--help"]
