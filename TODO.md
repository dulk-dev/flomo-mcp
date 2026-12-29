# 待办

## flomo MAX

以下能力暂不随 2.1.0 发布。后续接入前，用具备相应权益的账号核对接口、权限和用量。

### [AI 记忆档案](https://help.flomoapp.com/ai/memory.html)

原型工具 `flomo_memory` 已移除。此前仅实测了非 MAX 账号的权限提示，档案内容读取只做过模拟测试。

- [ ] 查询生成状态（`status`），区分尚未生成、处理中、已完成和失败。
- [ ] 按需读取用户画像（`profile`）、记忆文档（`context`）和分页记忆碎片（`fragments`），验证账号隔离和空档案返回。
- [ ] 验证首次生成、重新生成、编辑与保存。读取时不自动触发生成或覆盖已有内容。

### [flomo Agent](https://help.flomoapp.com/ai/agent.html)

- [ ] 核对 Agent 点数余额与消耗，验证会话历史、续聊及 Agent 自身记忆与档案的边界。
- [ ] 验证[用 Agent 找笔记](https://help.flomoapp.com/ai/aifind.html)和[从洞察报告继续追问](https://help.flomoapp.com/ai/insight.html)，核对回答引用的笔记。
- [ ] 评估 Agent 写回笔记、提醒和定时任务，验证写入确认、重复提交和任务停用行为。
