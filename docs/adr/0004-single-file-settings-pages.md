# 设置页保持单文件，内部改为四页导航

工单 #11 要求把设置页拆成「运行 / 检索与判读 / 跟楼与额度 / 账号与诊断」四页，#20 还要求在会话里提供「跟楼记录」视图。ADR 0003 把 `client.js` 上限定在 600 行（当时 589 行），已不够用，本决策替代那一条。

## 决策

1. **仍是一个 `client.js` 经典脚本。** `package.json` 的 `dsh.client` 只声明一个 `./client` 导出，宿主按 `<script src>` 加载并通过 `window.__ModuleLoader__.load` 注册。多文件/多 chunk 的加载顺序、模块表 id 与卸载回收在真实宿主未验证，失败模式是设置页静默不注册——比文件更长更难排查。
2. **文件内按页拆渲染函数。** 顶层一个页签状态，四个页签各一个渲染函数；页签内容不常驻、条件渲染。共用组件（行、分区、徽标、开关、按钮、消息行）只保留一份，供各页复用。
3. **行数上限从 600 放宽到 1600 行。** 条件是：client 只渲染 host 给的 `/status`、`/records` 等结果，不做规则计算；每个页签一个函数并带分节说明；复用组件而不是复制粘贴。业务逻辑仍全部在 `lib/*`，`lib/*` 继续遵守 500 行。
4. **主题色只从宿主 token 取，不再对品牌底色写死前景色。**

## 白块根因（2026-12-04 查证）

`@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css`：

| token | 浅色 | 深色 |
|---|---|---|
| `--dsw-alias-brand-primary` | `rgb(15, 17, 21)`（近黑） | `rgb(249, 250, 251)`（近白） |
| `--dsw-alias-label-primary-foreground` | 白 | `rgb(15, 17, 21)`（近黑） |
| `--dsw-alias-button-primary-fill` | `var(--dsw-alias-brand-primary)` | 同左 |

旧样式对主按钮和开启态开关写死 `background: var(--dsw-alias-brand-primary); color: #fff;`，开关圆点写死 `#fff`。浅色主题下品牌底色是近黑，白字正常；深色主题下品牌底色是近白，于是白字压白底、白点压白轨——就是用户看到的白块。

**修复口径**：主按钮用 `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`，hover / 禁用分别用 `--dsw-alias-button-primary-hover` / `--dsw-alias-button-primary-dimmed`；开关开启态轨道用 `--dsw-alias-button-primary-fill`，圆点用 `--dsw-alias-label-primary-foreground`；焦点样式沿用宿主 `:focus-visible` 兜底（`--dsw-focus-ring-color`，2px）而不是自绘轮廓。

## 影响与边界

- 单文件的可读性靠分节注释与页签边界维持；新增展示优先复用已有组件。
- 每个页签只承担展示与表单，保存、校验、额度计算都在 `lib/*`。
- 触发重新评估的条件：宿主提供经验证的多 client 入口或 chunk 加载机制，或单文件超过 1600 行。
