# flomo-mcp

供个人使用的本地 stdio MCP 服务。提供 10 个工具，支持中文检索、批量阅读、双向引用、创建与编辑笔记、统计、回顾和 AI 洞察。需要 Node.js 22.23.4 及以上，使用 Node 内置的 SQLite。

这是非官方客户端，依赖 flomo 网页接口。接口行为、访问权限可能变化。凭据应使用网页访问凭据，不能假定[官方 MCP](https://help.flomoapp.com/advance/mcp/) 的个人令牌可以通用。

## 接入

在 MCP 客户端的用户级配置中加入以下内容。主动生成洞察需要 2.1.0 及以上版本。若客户端固定使用 2.0.0，请升级后重启。也可以按下文从源码构建。

```json
{
  "mcpServers": {
    "flomo": {
      "command": "npx",
      "args": ["-y", "@dulk-dev/flomo-mcp@2"],
      "env": {
        "FLOMO_ACCESS_TOKEN": "替换为 flomo 网页的 access_token"
      }
    }
  }
}
```

保存后重启客户端。通常只需填写这一项。也可删掉 `FLOMO_ACCESS_TOKEN`，改用 `FLOMO_ACCOUNT`（邮箱）和 `FLOMO_PASSWORD`。如果网页登录接口拒绝账密登录，请改用网页访问凭据。两种凭据同时存在时，只使用显式 Token，失效后需要更新并重启。

不要把凭据提交到仓库。正式入口只使用进程环境变量，不主动读取工作目录的 `.env`。客户端需要能从自己的 PATH 找到 Node 和 npx。Windows 客户端若无法直接启动 npx，可将命令改为 `cmd`，参数改为 `["/c", "npx", "-y", "@dulk-dev/flomo-mcp@2"]`。

## 怎么用

可以直接对 Agent 说“找出去年 #读书 下同时带图片和语音的笔记”，或者“读一下第 2 条和它的反向引用，然后引用这条笔记写下我的想法”。

| 工具 | 用途 |
| --- | --- |
| `flomo_status` | 当前账号 ID、本地正常与回收站数量、同步状态 |
| `flomo_search` | 搜索片段，留空列最近的笔记。`trash: true` 只查回收站 |
| `flomo_get` | `ids` 传 1 至 10 个 ID。默认读全文、附件信息和编辑版本。`view` 可取 `links`、`related`、`history` |
| `flomo_tags` | 按标签路径列出使用量，可用 `keyword` 过滤。父级标签按笔记去重计数 |
| `flomo_stats` | 统计笔记数、去掉空白的纯文本字符数、记录天数。`group` 可取 `day`、`month`、`year` |
| `flomo_create` | `content` 接受纯文本和 #标签，`quote` 指定要引用的笔记 ID，`created_at` 可回填时间 |
| `flomo_update` | 传 `id`、`version`、`action`、`value`。每次追加、替换全文或修改创建时间中的一项 |
| `flomo_review` | `daily` 为官方每日回顾，`on_this_day` 看往年同日，`random` 从本地随机抽取至多 3 条 |
| `flomo_insights` | 只读。默认列历史，`view` 可选 `quota` 或 `templates`，单传 `task_id` 查生成进度和结果，单传 `chat_id` 读原文 |
| `flomo_generate_insight` | 按模板生成新的 flomo AI 洞察，会消耗账号额度 |

### 生成 AI 洞察

1. 用 `flomo_insights({"view":"quota"})` 查今日剩余次数 `insight_remaining`。为零或无法确认时停止。
2. 用 `flomo_insights({"view":"templates"})` 选模板。历史目录包含上游提供的模板 ID、模板名和时间，定时任务可用这些字段避开近期选过的模板。
3. 调用一次 `flomo_generate_insight`，传入模板的数字 `template_id`。不传筛选条件时沿用模板范围。也可以用 `from`、`to` 指定起止日期（同时传入，格式为 `YYYY-MM-DD`），用 `tag`、`keyword` 指定标签或关键词。提交前会再次核对账号和额度。
4. 保存回执中的 `task_id`，用 `flomo_insights({"task_id":"返回的任务 ID"})` 查询。若状态为 `running`，稍后用同一 ID 再查。仅在 `completed` 后使用 `chat_id` 去重和归档，`content` 保留原文的空格与换行。

请求超时或结果为 `unknown` 时不要重复生成。有任务 ID 就查进度，否则先核对历史。仅在明确返回 `insufficient_memos` 时才考虑扩大范围，重新提交前先核对额度。服务不会自动重试生成、写入笔记或向外部应用归档。

### 查找和阅读

- `keyword` 用空白分词，每个词都要在正文或标签中出现，支持单个汉字。`tag` 按完整层级匹配并包含子标签。`has` 取交集，支持 `image`、`audio`、`url`、`reference`、`untagged`。可用 `source` 和 `memo_from` 筛选渠道和记录方式。
- 搜索和统计的 `from`、`to` 是东八区创建日期，格式为 `YYYY-MM-DD`，包含首尾。搜索默认 10 条，最多 20 条。沿用原条件并将 `next_cursor` 传给 `cursor` 翻页。标签、分组统计、推荐、修订和洞察使用从 1 开始的 `page` 与返回的 `next_page`。
- 先看搜索片段，再按需获取全文。`links` 返回显式引用的 `outgoing` 和反向引用的 `incoming`。`related` 单独返回相似推荐。每日回顾中暂未同步的 ID 会列在 `missing`。
- 详情和引用优先在线读取，网络中断时可退回本地记录。回收站正文从本地读取。附件只保存元数据和地址，不自动下载文件。修订、推荐、官方回顾列表和洞察需要联网。

### 创建和编辑

引用会在新笔记首段加入原笔记的标准链接。编辑先用 `flomo_get` 取当前版本，服务端提交前会重新检查账号、笔记内容、时间、附件和置顶状态。`append` 追加纯文本，`replace` **覆盖原正文及其富文本格式**，`set_created_at` 修改创建时间。写入时间使用东八区 `YYYY-MM-DD HH:mm:ss`，只传日期时取当天中午。

| 写入结果 | 处理方式 |
| --- | --- |
| `status: "confirmed"`、`cache: "updated"` | 已回读并更新本地索引，返回笔记 ID 和新版本 |
| `status: "confirmed"`、`cache: "pending"` | 云端已确认，本地尚待同步。服务会尽量保存 ID 供后续回读，重启后也只补读。请勿重发 |
| `status: "unknown"` | 无可靠回执。编辑时会按原笔记 ID 补读，创建时可能没有可核对的 ID。请先到 flomo 核实，服务不会自动重发写入 |
| 版本冲突 | 再读全文，核对差异后决定是否修改 |

本地对同一笔记的编辑会互斥。网页接口未确认支持原子条件更新，其他客户端仍可能在版本核对与提交之间修改同一笔记。

## 本地数据与同步

```text
MCP 客户端
  └─ stdio 进程 → /user/me 校验身份
       ├─ 当前账号的 SQLite → 检索、标签、统计、本地回顾
       └─ flomo 网页接口 → 增量同步、详情、在线回顾、洞察、写入
```

首次启动需要联网验证身份。每个账号使用独立的 `accounts/<账号 ID>/flomo.db`，数据库**未加密**，包含笔记、回收站内容及附件地址。请保护本机用户目录。工具返回的内容会交给使用它的 MCP 客户端和模型。

| 系统 | 默认数据根目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\flomo-mcp` |
| macOS | `~/Library/Application Support/flomo-mcp` |
| Linux | `$XDG_DATA_HOME/flomo-mcp`，未设置时为 `~/.local/share/flomo-mcp` |

后台从最后的时间和 ID 继续拉取，每页与游标在同一事务中提交。短页会继续翻页，收到空页才表示本轮追平。正常情况下 15 分钟内复用已完成的数据，遇到临时故障会退避重试。首次同步较慢时查询最多等待约 8 秒，随后可返回部分结果。

如果增量返回的正文或删除状态与同一秒内已确认的写入冲突，服务会保留本地版本并按 ID 回读详情。详情仍是可疑版本或暂时找不到时，`cache.pending` 显示待核对的笔记数。其他笔记会继续同步，重启后仍会补读。

查询的 `cache.complete` 表示增量已追到空页且没有待核对的记录，`stale` 表示数据可能过期，`syncing` 表示正在同步，`synced_at` 是上次完成的 UTC 时间。做总量统计前应确认 `complete: true` 且 `stale: false`。增量流无法保证告知所有永久删除。网络故障时只允许已确认身份的会话继续读缓存。遇到认证失败或账号不符会停止访问。

## 从 v1 升级

v2 有破坏性变更，重启 MCP 客户端并更新已有的工具调用。旧的 `token.json` 和 `memos.json` 原样保留，v2 忽略这两个文件并从远端重建缓存。此前设置过的 `FLOMO_DATA_DIR` 仍可指定数据根目录。`FLOMO_SYNC_INTERVAL_MS` 已移除，无需设置工具组或同步参数。

| 原调用 | v2 调用 |
| --- | --- |
| `flomo_whoami` | `flomo_status`，只返回账号 ID 与本地状态 |
| `flomo_memos`、`flomo_search`、`flomo_trash` | `flomo_search`，查回收站传 `trash: true` |
| `flomo_get`、`flomo_related`、`flomo_revisions` | `flomo_get`，使用 `ids` 数组和 `view` |
| `flomo_new`、`flomo_edit` | `flomo_create`、`flomo_update`。编辑需要版本号 |
| `flomo_tags`、`flomo_stats` | 工具名保留，参数及结果以新定义为准 |
| `flomo_daily`、`flomo_random` | `flomo_review` 的 `daily` 或 `random` |
| `flomo_insight` | 查询用 `flomo_insights`，按模板生成用 `flomo_generate_insight` |

暂不提供删除、恢复、置顶或取消置顶、标签管理写入、附件上传和 AI 搜索。需要这些功能时请用 flomo 网页端。

## 从源码运行

```bash
npm ci
npm run typecheck
npm test
npm run build
```

将 MCP 配置里的 `command` 换成 `node`、`args` 换成包含本仓库 `dist/index.js` 绝对路径的单元素数组，`env` 保持不变。开发时可复制 `.env.example` 为 `.env`，填写凭据后用 `npm run dev` 启动源码，或在构建后用 `npm start`。终端等待 stdio 输入属于正常现象。

自动测试使用模拟的 flomo 响应和临时数据库。`npm run test:smoke` 仅在提供 `FLOMO_ACCESS_TOKEN` 时联网核验一次身份，不写笔记。Node 22 可能在 stderr 显示 SQLite 实验性警告。

MIT
