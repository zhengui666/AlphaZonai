# 参与贡献与发行

AlphaZonai 使用 MIT 许可证。变更研究流程前阅读 [AGENTS.md](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/AGENTS.md) 及对应 Skill。研究判断归模型指令，量化计算归 NautilusTrader，流程编排归 AlphaZonai。

## 开发

使用 Node.js 24+、Python 3.14 和固定版本依赖：

```sh
npm ci --ignore-scripts
python3 -m pip install -r quant/requirements.txt
npm run typecheck
npm run build:web
npm run check:codex-protocol
npm test
```

`npm run dev:web` 启动开发前端。`npm start` 构建并运行源码服务。开发状态与现有研究目录分开存放。

## 镜像验证

```sh
docker build -t alphazonai:test .
bash tests/check_image.sh alphazonai:test http
bash tests/check_image.sh alphazonai:test isolated
bash tests/check_image.sh alphazonai:test codex
```

参见 [CI](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/.github/workflows/ci.yml)。量化变更需说明输入语义、历史区间、决策与成交时钟、费用，以及预期和实际结果。

## 文档

文章存放于 `docs/content/en`、`docs/content/zh`；两种语言统一页面路径。接口参考取自 CLI schema。

```sh
python3 -m venv docs/.venv
. docs/.venv/bin/activate
pip install -r docs/requirements.txt
python docs/build.py
python docs/check.py
python -m http.server 8080 --directory docs/dist
```

生产地址为 Cloudflare Pages 的 `alphazonai.pages.dev`，只发布公开静态文档。[GitHub Issues](https://github.com/zhengui666/AlphaZonai/issues) · [Releases](https://github.com/zhengui666/AlphaZonai/releases) · [许可证](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/LICENSE)。

提交问题时附脱敏的复现输入、版本、相关回执。私密凭据、账户数据、受许可约束的原始目录和私有因子源码请勿公开。
