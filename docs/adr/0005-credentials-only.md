# 凭据只走 DSH 凭据服务，删除明文文件回退

工单 #12 要求：宿主缺少凭据服务时暂停绑定与发送，停止使用明文回退。本决策取代 [ADR 0003](0003-in-process-architecture.md) 第 6 条里「服务不可用时回退明文 `credential.json`」的部分。

## 背景

ADR 0003 决定 B 站凭证优先写 `ctx.credentials`，服务缺失时退到 `$DSH_HOME/6657-repeat/credential.json`。这条回退让没有凭据服务的 profile 也能登录，但把 SESSDATA / bili_jct 以明文落盘：任何能读该目录的本机进程都能冒用账号，安全性不等价于凭据服务。公开版不再接受这种降级。

## 决策

1. **凭证只写 DSH 凭据服务。** 记录键 `dsh-6657-repeat/bilibili`、`kind: 'grant'`，读走 `ctx.credentials.readRecord`，写走 `modifyRecord`，删除走 `deleteRecord`。插件不再创建、读取、写入或删除 `credential.json`；`lib/login.mjs` 里没有任何明文凭证的读写代码。
2. **凭据服务缺失时暂停，而不是降级。** 「缺失」指 `ctx.get('credentials')` 不可用，或缺少 `readRecord` / `modifyRecord` 中任意一个：
   - `POST /api/6657-repeat/login/start` 直接返回 `{ok:false, error:'DSH 缺少凭据服务，无法保存登录凭证；请在带凭据服务的桌面 profile 中使用'}`，不请求 B 站二维码接口；
   - 账号核验返回 `{ok:false, error:{kind:'auth', code:'CREDENTIALS_UNAVAILABLE', message:'DSH 缺少凭据服务，已暂停绑定与发送', at}}`；
   - `lib/scheduler.mjs` 把该错误码映射成 `auto.paused = {kind:'credentials', …}`；只读试跑与自动轮都要先核验账号，因此同样不会读评论、不会发送；
   - 设置页「账号与诊断」页显示缺失原因与恢复入口：换到带凭据服务的桌面 profile，或安装/启用凭据服务后重启 DSH。
3. **旧版明文文件不读取、不自动删除。** 启动时只检查文件是否存在：存在则上报 `status.credentials.legacyFilePresent = true` 与诊断文案「检测到旧版明文凭据文件，已停用，请删除后重新扫码」，并记一条日志。插件不会替用户删文件。
4. **错号仍然拒绝保存。** 扫码 UID 与已绑定 UID 不一致时不写新凭证、不改绑定、保持暂停，页面给出「用已绑定账号重新扫码」的下一步，而不是只提示「不一致」。

## 旧版回退用户如何升级

1. 删除插件数据目录下的 `6657-repeat/credential.json`（设置页「账号与诊断 → 运行环境」能看到当前数据目录）。不删也不会再被读取，但文件里仍有明文 SESSDATA，应尽快删除。
2. 在带凭据服务的桌面 profile 里重新扫码一次；绑定 UID 与昵称保留在 `state.json` 中，用于错号校验。
3. 如果之前在无凭据服务的 profile 里使用，升级后会看到「缺少凭据服务」暂停提示；这是预期行为，换 profile 或安装凭据服务后恢复。

## 影响与边界

- 无凭据服务的 profile（headless/SDK/宿主裁剪）不再能登录或发送，只读试跑也会因账号核验失败而暂停；这是安全边界，不是回归。
- 诊断与状态只展示 `service` / `recordPresent` / `legacyFilePresent` 与脱敏 UID，绝不返回 cookie、SESSDATA、bili_jct、csrf、二维码 key 或任何 token。
- 触发重新评估的条件：DSH 为无凭据服务的 profile 提供等价安全级别的凭证存储，或宿主凭据服务变更记录 API。
