# 采用进程内实现：Node 直连 B 站、ctx.llm 判读、原生 Config 落配置

自动跟楼插件（`dsh-6657-repeat`）选择进程内实现，而不是照搬参考项目 `dsh-bili-scroll` 的「Python MCP + headless DSH 会话」路线：

1. **B 站访问用 Node 24 内置 `fetch`**：登录检查、搜索、标签核对、热评与楼中楼分页、发回复都由 `lib/net.mjs` 直接请求公开接口，Cookie 存 DSH 凭据服务。参考项目的 `bilibili-api-python` 只作为协议来源（端点、参数、WBI 签名、风控码），不作为运行时依赖。唯一新增依赖是 `qrcode`，用于把登录 URL 在 Host 端生成 SVG 二维码。
2. **模型判读用 `ctx.llm.stream()`**：复用用户在 DSH 里已登录的官方 DeepSeek（`deepseek-account` 路由），不另配凭证、不 spawn 子进程、不建专用 profile。判读结果只影响「跟/跳过」，发送文本始终取自评论快照。
3. **用户可见参数用插件 `Config`（volatile 字段）**：设置页通过 `ctx.settings.update(entryId, patch)` 写入当前 profile 的 patch，重启后由 Config 回读；运行记录（最近结果、额度、待确认）写 `$DSH_HOME/6657-repeat/state.json`。不再维护第二份 `config.json`。
4. **环境区只显示本插件真正需要的东西**：自动检测的 DSH 数据目录（可手填覆盖，覆盖值决定 state 与凭证文件位置）和 Node 版本；本插件不需要 Python，因此不显示 Python 状态行。若将来引入需要解释器的传输层，再按「需要时显示」补回。
5. **设置页保持单文件 `client.js`，行数上限放宽到 600**：DSH 以经典脚本 `<script src>` 加载它，通过 `window.__ModuleLoader__.load` 注册，React 从宿主模块表 `require`；没有打包器、ESM 或 JSX。拆成多个文件需要 client chunk 机制（多脚本加载顺序、模块表 id 与卸载回收），当前宿主版本未验证，贸然拆分可能让设置页静默不注册。因此只有 `client.js` 放宽到 600 行，新增展示优先复用已有的渲染函数；其余 `lib/*` 仍遵守 500 行上限。
6. **B 站凭证优先 `ctx.credentials`，不可用时回退明文 `credential.json`**：凭证服务可用时只写记录 `dsh-6657-repeat/bilibili`，不落文件；服务缺失（headless/SDK 或宿主裁剪）时写到 `$DSH_HOME/6657-repeat/credential.json`，可读范围取决于数据目录权限。风险边界：明文文件包含 SESSDATA / bili_jct，任何能读该目录的本机进程都能冒用账号，安全性不等价于凭证服务；因此插件不把凭证写入 state、日志或 HTTP 响应，`dshHome` 覆盖必须是可信的绝对路径。凭证服务恢复后不会自动迁移或删除旧文件，卸载或换号时应手动删除该文件。这条回退只为让没有凭证服务的 profile 仍能登录，不是推荐路径。
   已被 ADR 0005 取代。

影响：插件在 headless/SDK 等没有 web 服务的 profile 里仍可加载，但设置页与 HTTP 路由只在该 profile 有 `connection`/`webServer` 时出现；没有 `ctx.settings`/`configEditor` 时设置页只读（`settingsWritable:false`）。参考项目的 Python venv、headless 会话、每日值班与升级检查均不引入。

验证边界：公开读取接口已按活体请求核对；线上「发回复」端点与参数按 `bilibili-api-python` 源码与公开协议文档实现，但尚未用真实账号发送，结果记为待验；本机缺少父规格提到的七栋已标注正例快照，模型验收使用合成案例并在记录中标注缺口。
