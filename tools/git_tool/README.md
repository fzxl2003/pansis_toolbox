# Git 工作台

通过平台已授权的 SSH 服务器管理服务器上的 Git 仓库。所有 Git 操作都在所选 SSH 服务器上执行，平台只保存用户自己的仓库注册信息和操作记录。

## 功能

- 仓库注册、克隆、设置与移除（一个 SSH 服务器可挂多个仓库）
- 工作区状态、diff、暂存/取消暂存、丢弃改动、文件树浏览与最简网页编辑
- 提交、amend、历史与提交详情、revert、reset、stash
- 分支、标签、合并
- fetch / pull / push、远端管理，远程仓库认证使用平台 GitHub Deploy Key
- 交互式 rebase（pick/reword/edit/squash/fixup/drop）
- cherry-pick 与交互式冲突解决（ours/theirs/both/manual）
- 操作审计记录

## 数据位置

- 用户数据库：`storage/user_data/<user_id>/tools/git_tool/data.db`
- 服务器上的仓库目录：由用户在 SSH 服务器上指定，不在平台本地复制

## 依赖

- 服务器上需要安装 `git`
- 远程仓库通过 SSH 访问时，使用平台 `github_key_service` 中的 Deploy Key（后端临时写入远端 `0600` 文件，操作结束立即删除）
