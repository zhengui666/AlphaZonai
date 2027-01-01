# 安装与部署
推荐运行官方发行 Docker 镜像，将平台与原生接收器的运行环境打包，持久状态和行情则分别挂载在自己的主机上。

## 环境要求

- Linux Docker 主机、支持隔离执行所需的用户命名空间与 Bubblewrap；研究前先确认环境可用。
- 与历史数据规模相匹配的 CPU、RAM、磁盘；回测并发不是越多越快。
- Codex 和文献检索所需的网络。历史回放读取本地数据。
- 若在宿主机使用源码 CLI，需要 Node.js 24+。发行构建使用 Python 3.14、NautilusTrader 2.0.0rc12 候选版。

## 运行发行镜像

GitHub CI 对发行标签构建并验证同一镜像后发布 GHCR。固定版本有助于重现结果。

```sh
docker pull ghcr.io/zhengui666/alphazonai:v{{VERSION}}
docker volume create alphazonai-state
mkdir -p "$PWD/alpha-catalog"
docker run -d --name alphazonai \
  --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v alphazonai-state:/state \
  -v "$PWD/alpha-catalog:/catalog:ro" \
  ghcr.io/zhengui666/alphazonai:v{{VERSION}}
```

`alpha-catalog` 是示例目录，替换为已有的真实 Nautilus Parquet Catalog 和 Profile。镜像内无赠送历史行情。Profile 如放在其他目录，也应挂载到容器可读的固定绝对路径。状态目录要允许容器内 UID 10001 的 `alpha` 用户写入；命名卷通常继承镜像目录权限，若绑定宿主目录则按实际用户配置权限。

打开 `http://127.0.0.1:8787`，先测试新实例：

```sh
curl -fsS http://127.0.0.1:8787/api/studies
docker exec alphazonai alphazonai version --format text
docker exec alphazonai alphazonai doctor --format text
```

新实例尚没有研究、模型账户、行情目标或策略令牌，需要[配置](/zh/configuration/)。若隔离回放出现 `SANDBOX_UNAVAILABLE`，检查宿主用户命名空间、Bubblewrap 和容器配置。项目 CI 在专用测试容器使用 `seccomp=unconfined` 与 `apparmor=unconfined`；不能因此不加区分地关闭生产主机的保护机制。

## 存储与远程访问

| 路径 | 用途 |
|---|---|
| `/state` | `settings.json`、`protocol.json`、`alpha.sqlite`、模型状态及文档缓存 |
| `/catalog` | 默认目录展示；实际回测以 Profile 指定的数据为准 |
| `8787` | 默认 HTTP 端口 |

持久化状态和历史数据。备份 SQLite 时停服务或使用一致性快照，不要只复制正在写入的一个数据库文件。`host`、`port`、`stateDir` 是启动配置，修改后需要计划重启。不要把私有研究实例直接暴露到公网：部分只读 API 本身不要求每个请求单独认证。远程运行应部署在可信私有网络或带认证的反向代理之后。可选的 Cloudflare Access 配置校验远程设置权限，不替代全站访问控制。

## 升级

1. 查看[发行记录](https://github.com/zhengui666/AlphaZonai/releases)，固定目标镜像标签与原版本摘要。
2. 在合理维护窗口备份状态，避免中断健康正在运行的研究。
3. 拉取新版本并以相同挂载、端口和配置替换容器。
4. 检查版本、模型、历史目标与已保存研究，确认可读后再启动新工作。
5. 若提示 `STATE_PROTOCOL_MISMATCH`，使用兼容状态或正式迁移步骤。不要手工改协议标记来强制加载数据库。

## 从源码构建（开发场景）

```sh
git clone https://github.com/zhengui666/AlphaZonai.git
cd AlphaZonai
git checkout v{{VERSION}}
docker build -t alphazonai:local .
```

Dockerfile 构建 Web、Rust 排名扩展、固定版本的模型及 Nautilus 依赖，以非 root 用户启动。开发方式和测试命令见[参与贡献](/zh/contributing/)。
