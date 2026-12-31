# CLI 命令参考
下方完整参数表直接从 v{{VERSION}} 的 CLI 契约自动生成，保留英文原始参数说明，避免手工复制导致版本对不上。文档构建不连接个人实例或账户。

## 使用方法

```sh
alphazonai --help --format text
alphazonai version --format text
alphazonai schema
alphazonai schema studies research
alphazonai studies research --help --format text
```

默认为 `http://127.0.0.1:8787`。访问自己配置的受保护远端用 `--url`。默认 `--format json`：成功 stdout 一个 JSON 对象、退出0；失败 stderr 一个 JSON 对象、退出非零。`--pretty` 缩进 JSON；`--format text` 便于阅读，但可能省略细节。`--dry-run` 只预览本地请求，不会验证远端数据或提交任务。支持 stdin 的文件选项可填 `-`，一次请求勿把两个输入都设为同一 stdin。策略令牌用私密文件；远程设置按配置用 Cloudflare Access JWT。

[下载机器可读 CLI 契约](/contract.json) · [HTTP API](/zh/api/)。应使用与服务发行版本匹配的 CLI；version 输出契约版本，而非证明服务器镜像标签。
