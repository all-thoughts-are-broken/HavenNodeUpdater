# Haven {天堂，隐指 JMComic} Node Updater

[English](README.en.md)

这是一个 Node.js 工具，用于检查 Haven 上游热更新版本，下载并解密热更新包，从构建后的 JavaScript 中提取硬编码环境配置，最后生成可供下游稳定消费的 `env.json`。仓库的自动化只会在发现新的上游版本时构建并发布产物。

## 工作方式

一次完整更新分为以下阶段：

1. 请求上游版本接口并严格校验版本号。
2. 以 `upstream-v<version>` 检查 GitHub Release、tag 与 `env.json` 资产是否一致。
3. 仅在新版本出现时下载热更新包，取得远端 AES key/IV，解密并解压。
4. 扫描构建清单列出的 JavaScript，提取唯一、可信的环境对象。
5. 以确定性格式写入 `dist/env.json`。
6. 创建 draft Release，上传并校验资产，随后发布并将该 Release 标记为 latest。

## `env.json` schema

发布资产固定命名为 `env.json`，结构如下：

```json
{
	"schemaVersion": 1,
	"version": "2.0.33",
	"env": {
		"NODE_ENV": "production",
		"REACT_APP_VERSION": "2.0.33"
	}
}
```

- `schemaVersion`：整数，当前为 `1`；结构发生不兼容变更时递增。
- `version`：字符串，上游热更新版本。
- `env`：从上游构建产物提取的 JSON 对象。
- 所有对象键按名称排序；文件使用两个空格缩进并以换行结尾。
- 文件不包含构建时间、工作流运行编号等易变字段。来源信息与校验和记录在 Release 说明中。

## 获取发布产物

始终获取最新完整发布：

```text
https://github.com/all-thoughts-are-broken/HavenNodeUpdater/releases/latest/download/env.json
```

每个上游版本也有不可变 Release，tag 格式为 `upstream-v<version>`。例如：

```text
https://github.com/all-thoughts-are-broken/HavenNodeUpdater/releases/download/upstream-v2.0.33/env.json
```

历史 Release 不会被覆盖，便于固定版本和回滚。`latest` 是 GitHub Release 指针，不是一个会被移动的 Git tag；它只在新资产上传并校验成功后更新。

## 本地运行

要求 Node.js 24 和 npm。

```bash
npm ci
npm test
npm run build
```

`npm run build` 执行一次完整更新，并将结果写入 `dist/env.json`。如需切换上游 API 根地址，可设置：

```bash
HAVEN_API_URL="https://example.com" npm run build
```

在 PowerShell 中：

```powershell
$env:HAVEN_API_URL = "https://example.com"
npm run build
```

请以 `package.json` 中实际提供的 scripts 为准。网络请求、版本校验、解密、ZIP 校验、目标构建文件检查或环境对象判定失败时，命令应以非零状态退出且不发布结果。

## 自动更新

`.github/workflows/update.yml` 支持手动触发，并每天运行两次：

- 北京时间 04:00，对应 UTC cron `0 20 * * *`（前一 UTC 日 20:00）；
- 北京时间 20:00，对应 UTC cron `0 12 * * *`。

工作流使用合并表达式 `0 20,12 * * *`。北京不实行夏令时。并发运行不会取消正在发布的任务。

工作流先安装依赖并测试，再只查询版本和核对 Release/tag/asset 状态。已有且完整的正式 Release 会直接跳过；不一致状态会失败。只有新版本才运行构建。发布过程先创建 draft Release，上传并校验 `env.json`，最后才公开并显式设为 latest。

## 安全边界

- 本工具处理的是公开上游资源，不绕过访问控制，也不提供上游私有凭据。
- `HAVEN_API_URL` 属于信任边界；只应指向你信任的 HTTPS 服务。远端版本、key/IV、压缩包和 JavaScript 均视为不可信输入并应经过校验。
- 解密后的文件及构建内容可能包含敏感端点或令牌。发布前只允许确定的环境对象进入 `env.json`，不要提交 `temp/`、`staging/`、`.env`、`.enc`、`.zip` 或其他中间产物。
- 工作流默认只读；只有发布 job 获得 `contents: write`，不得把 `GITHUB_TOKEN` 或其他 secret 传给上游程序。
- GitHub Actions 依赖固定到完整 commit SHA。升级 action 时应审核变更并更新 SHA。
- Release 是提取结果的便利镜像，不代表上游背书。使用者应自行确认用途符合适用法律、上游条款与组织政策。

## 故障排查

- **版本查询失败**：检查网络和 `HAVEN_API_URL`，并确认版本接口返回受支持的版本字符串。
- **Release 状态不一致**：检查 `upstream-v<version>` 的 tag、Release 类型及唯一的 `env.json` 资产；自动化会有意停止，避免覆盖或误判半成品。
- **解密或 ZIP 校验失败**：上游 key/IV 或包格式可能已变化；不要发布旧的本地中间文件。
- **提取候选冲突**：上游构建结构可能已改变；应更新并测试提取规则，而不是任意选择候选。
- **稳定 URL 未更新**：确认新 Release 已由 draft 发布、资产可下载且已设置为 latest。

## 许可证

本项目采用 [ISC License](LICENSE)。
