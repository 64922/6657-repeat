# 采用进程内实现：Node 直连 B 站、ctx.llm 判读、原生 Config 落配置

自动跟楼插件（`dsh-6657-repeat`）选择进程内实现，而不是照搬参考项目 `dsh-bili-scroll` 的「Python MCP + headless DSH 会话」路线：

1. **B 站访问用 Node 24 内置 `fetch`**：登录检查、搜索、标签核对、热评与楼中楼分页、发回复都由 `lib/net.mjs` 直接请求公开接口，Cookie 存 DSH 凭据服务。参考项目的 `bilibili-api-python` 只作为协议来源（端点、参数、WBI 签名、风控码），不作为运行时依赖。唯一新增依赖是 `qrcode`，用于把登录 URL 在 Host 端生成 SVG 二维码。
2. **模型判读用 `ctx.llm.stream()`**：复用用户在 DSH 里已登录的官方 DeepSeek（`deepseek-account` 路由），不另配凭证、不 spawn 子进程、不建专用 profile。判读结果只影响「跟/跳过」，发送文本始终取自评论快照。
3. **用户可见参数用插件 `Config`（volatile 字段）**：设置页通过 `ctx.settings.update(entryId, patch)` 写入当前 profile 的 patch，重启后由 Config 回读；运行记录（最近结果、额度、待确认）写 `$DSH_HOME/6657-repeat/state.json`。不再维护第二份 `config.json`。
4. **环境区只显示本插件真正需要的东西**：自动检测的 DSH 数据目录（可手填覆盖，覆盖值决定 state 与凭证文件位置）和 Node 版本；本插件不需要 Python，因此不显示 Python 状态行。若将来引入需要解释器的传输层，再按「需要时显示」补回。

影响：插件在 headless/SDK 等没有 web 服务的 profile 里仍可加载，但设置页与 HTTP 路由只在该 profile 有 `connection`/`webServer` 时出现；没有 `ctx.settings`/`configEditor` 时设置页只读（`settingsWritable:false`）。参考项目的 Python venv、headless 会话、每日值班与升级检查均不引入。

验证边界：公开读取接口已按活体请求核对；线上「发回复」端点与参数按 `bilibili-api-python` 源码与公开协议文档实现，但尚未用真实账号发送，结果记为待验；本机缺少父规格提到的七栋已标注正例快照，模型验收使用合成案例并在记录中标注缺口。
