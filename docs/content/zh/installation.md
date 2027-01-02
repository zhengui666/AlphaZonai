# 安装与部署

在 Linux 主机上运行 Docker 容器。镜像包含 Node.js 24、Python 3.14、Codex App Server、NautilusTrader 2.0.0rc12、Rust 排名扩展和网页应用。

## 构建当前源码版本

```sh
git clone https://github.com/zhengui666/AlphaZonai.git
cd AlphaZonai
git checkout {{REVISION}}
docker build -t alphazonai:local .
```

**主分支与正式版：** 本文档对应 main 的 `{{REVISION}}`。已发布的 v0.13.0 标签使用 NautilusTrader 1.231.0，尚未包含组合库和模型供应商路由。需要这些功能请按上文构建。使用正式版时，在 [GitHub Releases](https://github.com/zhengui666/AlphaZonai/releases) 选择标签，拉取 `ghcr.io/zhengui666/alphazonai:<tag>` 并查阅对应版本文档。

## 启动

```sh
docker volume create alphazonai-state
mkdir -p "$PWD/alpha-catalog"
docker run -d --name alphazonai --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v alphazonai-state:/state \
  -v "$PWD/alpha-catalog:/catalog:ro" \
  alphazonai:local
```

将合法取得的历史数据导入行情目录。回测 profile 的路径必须在容器内可见。容器内用户 UID 为 10001；自定义状态目录需允许该用户写入。行情目录建议只读挂载。根据目录大小和回测并发准备内存、CPU 与磁盘。

浏览器打开 `http://127.0.0.1:8787`。检查服务：

```sh
docker exec alphazonai alphazonai version --format text
docker exec alphazonai alphazonai doctor --format text
curl -fsS http://127.0.0.1:8787/api/studies
```

在设置页配置模型、策略 Token 和回测目标。

## 主机要求

隔离的 Codex 与回测进程依赖 Linux user namespace 和 Bubblewrap。遇到 `SANDBOX_UNAVAILABLE`，检查容器运行时与内核，参见[运维](/zh/operations/)。模型请求和文献检索需要联网，行情在本地读取。

| 路径 | 用途 |
|---|---|
| `/state` | 设置、SQLite 研究记录、模型状态、文献缓存、协议标记 |
| `/catalog` | 默认行情目录 |
| `8787/tcp` | HTTP 服务 |

远程访问可使用可信私网或带认证的反向代理。部分读取接口无单独认证，需保护整个实例。

## 升级与回滚

记录旧镜像，等待任务结束或安排维护窗口。备份完整状态和行情目录，用原有卷、配置及端口启动新镜像，核对历史研究 ID 和目标版本。回滚时使用兼容的状态备份；遇到协议不兼容，按迁移方案处理。
