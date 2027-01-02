# CLI 命令参考

协议版本 4。下列命令及参数表由当前源码 CLI 自动生成。

## 调用

```sh
alphazonai --help --format text
alphazonai version --format text
alphazonai schema
alphazonai schema studies research
alphazonai studies research --help --format text
```

默认地址为 `http://127.0.0.1:8787`，通过 `--url` 修改。JSON 模式成功时 stdout 输出一个结果（退出码 0），失败时 stderr 输出一个错误（非零退出码）。`--pretty` 格式化 JSON，`--format text` 输出摘要，`--output` 保存结果。私有策略凭据通过 `--token-file` 传入。支持时可通过 `-` 使用 stdin 作为单个输入文件。`--dry-run` 预览本地请求，正式提交后服务端校验。

## 接口合同

[下载 contract.json](/contract.json) · [HTTP API](/zh/api/)。CLI 与运行实例使用匹配源码版本。
