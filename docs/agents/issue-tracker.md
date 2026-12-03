# 任务跟踪：GitHub

任务与规格存放在 `64922/6657-repeat` 的 GitHub Issues，使用 gh CLI 操作。

## 操作约定

- 创建：gh issue create --title "标题" --body-file <正文文件>
- 查看：gh issue view <编号> --json number,title,body,labels,comments
- 列表：gh issue list --state open，可按标签筛选。
- 评论：gh issue comment <编号> --body-file <正文文件>
- 标签：gh issue edit <编号> --add-label "标签" 或 --remove-label "标签"
- 关闭：先发表评论说明原因，再执行 gh issue close <编号>。
- 多行正文通过 UTF-8 文件和 --body-file 传入。

首次创建任务前，用 gh repo view --json nameWithOwner 核对目标仓库。
只向本仓库创建任务。

优先使用 GitHub 原生子任务和依赖关系；不可用时，在子任务正文中
使用 Part of #<父任务编号> 和 Blocked by: #<阻塞任务编号>。
所有阻塞任务关闭后，任务才可开始。

技能要求“发布到任务跟踪系统”时，创建 GitHub Issue；
要求“获取相关任务”时，读取对应 Issue。

## 网络

联网操作遵循系统代理；当前为 http://127.0.0.1:7890。
非交互 shell 显式设置 HTTP_PROXY 与 HTTPS_PROXY；
本地及内网地址通过 NO_PROXY 绕过代理。
代理失败时报告原因，不静默改用直连。

## PR 分诊

PRs as a request surface: no.
