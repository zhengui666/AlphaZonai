# 参与贡献与发行
AlphaZonai 以 MIT 协议开源。贡献时尊重架构分工：Codex 做研究判断，NautilusTrader 做量化计算，AlphaZonai 连接彼此。

[GitHub 仓库](https://github.com/zhengui666/AlphaZonai) · [Issues](https://github.com/zhengui666/AlphaZonai/issues) · [Releases](https://github.com/zhengui666/AlphaZonai/releases) · [MIT 协议](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/LICENSE)

## 贡献边界

阅读 `AGENTS.md` 与相关 Skill。研究假设、公式和策略通常应改因子/技能；原生计算缺口补 Nautilus 扩展；平台只负责结构、调用和记录。不要在界面、调度器及回测代码分别重复实现收益口径或决策逻辑。

## 开发及验证

```sh
npm ci --ignore-scripts
python3 -m pip install -r quant/requirements.txt
npm run typecheck
npm run build:web
npm run check:codex-protocol
npm test
```

`npm run dev:web` 用于 Web 开发，`npm start` 构建后运行源码服务。源码默认 `state/` 和 loopback 绑定，开发请使用独立状态目录，不占用共享生产实例。

发行级验证：

```sh
docker build -t alphazonai:test .
bash tests/check_image.sh alphazonai:test http
bash tests/check_image.sh alphazonai:test isolated
bash tests/check_image.sh alphazonai:test codex
```

以上用于 HTTP、原生隔离与 Codex 隔离验证，不证明策略盈利。使用 CI 对应 Linux/Node/Python/Rust 工具链。参阅[CI 源码](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/.github/workflows/ci.yml)。

## 提交可复现问题

说明发行版本、影响路径、最小可复现输入、预期与实际输出、必要的不敏感回执/报错。量化问题注明历史时间窗、行情单位和可用时刻、是否真实原生资金回放、费用和延迟。不要上传个人账户、私有策略、行情许可证不允许公开的数据、策略令牌与模型凭据。测试聚焦真实问题，不以测试数量代替业务结果。

## 发行及本文档

CI 对类型、构建、Codex 协议、Python/Node 测试、Docker 镜像进行验证；`v*` 发行标签会将通过验收的镜像发布为 `ghcr.io/zhengui666/alphazonai:<tag>`。固定标签/摘要便于复现。本网站跟随 v{{VERSION}}（`{{REVISION}}`）；中英文文档源在 `docs/content/en/`、`docs/content/zh/`，CLI 参考由实际契约生成。更新站点前运行静态构建和链接检查。

项目不承诺投资收益，也不代表任何券商的实际账户资格；软件按 MIT 条款提供。
