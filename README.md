# flomo-mcp

供个人使用的本地 stdio MCP 服务。提供 12 个工具，支持中文检索、语义搜索、批量阅读、双向引用、创建与编辑、统计、回顾、AI 洞察和录音处理。需要 Node.js 22.23.4 及以上，使用 Node 内置的 SQLite。

这是非官方客户端，依赖 flomo 网页接口。接口行为、访问权限可能变化。凭据应使用网页访问凭据，不能假定[官方 MCP](https://help.flomoapp.com/advance/mcp/) 的个人令牌可以通用。

## 接入

在 MCP 客户端的用户级配置中加入以下内容。语义搜索、主动生成洞察、模板保存与录音处理需要 2.1.0 及以上版本。若客户端固定使用 2.0.0，请升级后重启。也可以按下文从源码构建。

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

`FLOMO_ACCESS_TOKEN` 可填写纯 Token，也可粘贴网页请求头中的 `Bearer <token>`（不含字段名 `Authorization:`）。保存后重启客户端。MCP 启动时优先使用该凭据，失效后需要更新并重启。仅配置账号和密码时，服务只能在 flomo 无需额外验证的情况下自动登录。遇到验证码时，请先在终端完成以下操作。

不要把凭据提交到仓库。正式入口只使用进程环境变量，不主动读取工作目录的 `.env`。客户端需要能从自己的 PATH 找到 Node 和 npx。Windows 客户端若无法直接启动 npx，可将命令改为 `cmd`，参数改为 `["/c", "npx", "-y", "@dulk-dev/flomo-mcp@2"]`。

### 用手机号或邮箱登录

1. 在私人终端中设置环境变量 `FLOMO_ACCOUNT`（手机号或邮箱）和 `FLOMO_PASSWORD`。登录命令忽略已有 Token。
2. 在本仓库安装依赖后运行 `npm run dev -- login`，该命令也会读取本地 `.env`。安装了支持此命令的版本后可直接运行 `flomo-mcp login`。
3. 打开终端显示的临时图片链接，输入图形验证码。若需要安全验证，输入 `y` 确认发送，再填写收到的验证码。留空可取消。
4. 身份核验成功后，终端会显示新的 `FLOMO_ACCESS_TOKEN`。将等号后的值复制到上面的 MCP 配置，移除账号和密码并重启客户端。命令不会自动写入配置。请勿分享终端输出。

仅在终端单独运行 `login`。不要把它加入 MCP 启动参数。

### 自定义数据目录（可选）

默认情况下，flomo-mcp 使用[各系统的默认数据目录](#本地数据与同步)。如需更改，在上面的 `env` 中添加 `FLOMO_DATA_DIR`，保留原有登录凭据。建议使用绝对路径，例如在 macOS 上：

```json
{
  "FLOMO_ACCESS_TOKEN": "替换为 flomo 网页的 access_token",
  "FLOMO_DATA_DIR": "/Users/alice/Data/flomo-mcp"
}
```

Windows 可填写 `D:/Data/flomo-mcp`。重启 MCP 客户端后，服务会在指定目录下按账号创建 `accounts/<账号 ID>/flomo.db`。切换到空目录会重新同步笔记，旧数据库不会自动迁移。

## 怎么用

可以直接对 Agent 说“找出去年 #读书 下同时带图片和语音的笔记”，或者“读一下第 2 条和它的反向引用，然后引用这条笔记写下我的想法”。

| 工具 | 用途 |
| --- | --- |
| `flomo_status` | 当前账号 ID、本地正常与回收站数量、同步状态 |
| `flomo_search` | 默认在本地查找，留空列最近笔记，`trash: true` 只查回收站。单传 `question` 用在线语义搜索 |
| `flomo_get` | `ids` 传 1 至 10 个 ID。默认读全文、附件信息和编辑版本。`view` 可取 `links`、`related`、`history`、`transcript` |
| `flomo_tags` | 按标签路径列出使用量，可用 `keyword` 过滤。父级标签按笔记去重计数 |
| `flomo_stats` | 统计笔记数、去掉空白的纯文本字符数、记录天数。`group` 可取 `day`、`month`、`year` |
| `flomo_create` | `content` 接受纯文本和 #标签，`quote` 指定要引用的笔记 ID，`created_at` 可回填时间 |
| `flomo_update` | 传 `id`、`version`、`action`、`value`。每次追加、替换全文或修改创建时间中的一项 |
| `flomo_review` | `daily` 官方每日回顾，`on_this_day` 往年同日，`random` 随机抽取至多 3 条，`walk` 随机漫步，`map` 认知地图 |
| `flomo_insights` | 只读。查历史、任务、原文与引用、可用视角、模板和额度 |
| `flomo_generate_insight` | 生成新洞察或切换视角，会消耗账号额度 |
| `flomo_save_insight_template` | 新建或修改自定义模板，修改官方模板的默认范围。只保存设置 |
| `flomo_voice` | 对已有录音提交转写、查询进度，或整理已保存的转写原文。可能消耗额度，不写回笔记 |

### 查找和阅读

- `keyword` 用空白分词，每个词都要在正文或标签中出现，支持单个汉字。`tag` 按完整层级匹配并包含子标签。`has` 取交集，支持 `image`、`audio`、`url`、`reference`、`untagged`。可用 `source` 和 `memo_from` 筛选渠道和记录方式。
- 搜索和统计的 `from`、`to` 是东八区创建日期，格式为 `YYYY-MM-DD`，包含首尾。搜索默认 10 条，最多 20 条。本地搜索沿用原条件并将 `next_cursor` 传给 `cursor` 翻页。其他分页工具用从 1 开始的 `page` 和返回的 `next_page`。
- [语义搜索](https://help.flomoapp.com/ai/aifind.html)用 `flomo_search({"question":"我有哪些关于学习方法的笔记？"})`。只有问题会发给 flomo，不能混用本地筛选。翻页只传 `cursor`，两种请求都可以带 `limit`。结果按相关度返回，本地暂缺的笔记标为 `missing`，可以按 ID 在线读取。
- [相关笔记](https://help.flomoapp.com/ai/xgbj.html)用 `flomo_get` 的 `related` 视图，可传 `exclude_same_tag: true` 隐藏同标签推荐。显式引用看 `links` 中的 `outgoing` 和 `incoming`。每日回顾暂未同步的 ID 会列在 `missing`。
- `flomo_review` 的 `walk` 从给定 `id` 或随机笔记出发，沿推荐最多走 3 步，不重复访问。`map` 读取[认知地图](https://help.flomoapp.com/advance/cognitive-map.html)快照和近期月份分布。每个主题按坐标估算至多 3 条邻近样例，标为 `nearest_peak_estimate`。地图不重新计算，精确统计请用 `flomo_stats`。
- 详情和引用优先在线读取，网络中断时可退回本地记录。回收站正文从本地读取。附件只保存元数据和地址，不自动下载文件。修订、推荐、官方回顾列表和 AI 功能需要联网。

语义搜索、相关笔记、漫步、认知地图和[洞察](https://help.flomoapp.com/ai/insight.html)通常需要 PRO 或更高会员。服务按账号返回的权益和设置检查，无需配置工具组。明确需要 PRO 时返回 `pro_required`，AI 开关关闭时返回 `ai_disabled`，其他功能限制会附简短提示。剩余次数以 flomo 实时结果为准。

### 生成 AI 洞察

1. 用 `flomo_insights({"view":"tasks"})` 查看运行中、未读和最近任务。再用 `{"view":"quota"}` 查询 `insight_remaining`。若 flomo 提供单条试用，`single_memo_trial` 单列。相应额度为零或无法确认时停止。
2. 按下表选一种输入，**仅调用一次** `flomo_generate_insight`。提交前会再次核对账号和额度。
3. 保存回执中的 `task_id`，用 `flomo_insights({"task_id":"返回的任务 ID"})` 查询。若状态为 `running`，稍后用同一 ID 再查。完成后按 `chat_id` 去重，`content` 保留原文的空格与换行，`references` 给出 flomo 返回的引用序号与笔记 ID。

| 输入 | 生成范围 |
| --- | --- |
| `template_id` | 默认用模板设置。可成对传 `from`、`to`，也可传单个标签或标签数组 `tag`、关键词 `keyword` |
| `memo_id` | 一条已同步的笔记 |
| `related_to` | 原笔记和至多 19 条相关推荐，可传 `exclude_same_tag: true` |
| `search_ref` | 上一次语义搜索的原问题和**所有命中**，包括后续页，可指定 `template_id`。至少命中两条才返回此字段 |
| `origin_insight_id` 和 `template_id` | 对单条笔记洞察切换视角。先用 `flomo_insights` 传 `view: "perspectives"` 和 `insight_id` 查可选模板 |

语义搜索不会自动生成洞察。问题和命中 ID 仅保留在当前账号、当前进程的内存里，最近 10 组结果可在 10 分钟内翻页或用于生成，重启后失效。

请求超时或结果为 `unknown` 时不要重复生成。有任务 ID 就查进度，否则先核对历史。仅在明确返回 `insufficient_memos` 时才考虑扩大范围，重新提交前先核对额度。服务不会自动重试生成、写入笔记或向外部应用归档。

### 查历史和管理模板

- `flomo_insights` 默认列出 10 条预览，用 `from`、`to` 按生成日筛选，可单独指定起止日。也可按 `template_id`、`template_name`、`source`（`query`、`memo`、`recommended`、`search`）过滤。`full: true` 每页最多 3 条全文。单传 `chat_id` 精确回查一条。日期、模板和 ID 查询最多扫描 15 页，`truncated: true` 表示结果可能不完整。
- 用 `flomo_insights({"view":"templates"})` 查模板目录、默认范围、是否自定义及是否联网。`is_web_search: null` 表示未知。加数字 `template_id` 可读详情，包括服务端提供的提示词、主题和点赞数。
- `flomo_save_insight_template` 会改变账号设置。`action: "create"` 要求 `title`、`desc`、`prompt`，默认范围为全部笔记。`action: "update"` 要求 `template_id` 和要修改的字段，官方模板只能改 `scope`。例如 `{"date_range":"recent_7_days","tag_range":"include","tags":["读书"]}`。`custom` 日期范围需要 `start_date` 和 `end_date`。保存后会回读，结果为 `unknown` 时请先核对模板。

### 录音

用 `flomo_get` 的 `transcript` 视图查看[录音](https://help.flomoapp.com/ai/aivoice.html)的 `file_id` 和已保存的转写原文。需要重新识别时，调用 `flomo_voice`，传 `action: "transcribe"` 和 `memo_id`，有多条录音时指定 `file_id`。再用 `action: "status"` 和返回的 `task_id` 查结果。`action: "polish"` 只整理附件中已有的原文。两种操作都只返回结果，不上传文件、不覆盖笔记或附件。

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
| `flomo_insight` | 查询用 `flomo_insights`，生成用 `flomo_generate_insight`，用 `template_id`、`memo_id` 或 `related_to` 选择原有三种来源 |

暂不提供删除、恢复、置顶或取消置顶、标签管理写入和附件上传。需要这些功能时请用 flomo 网页端。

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
