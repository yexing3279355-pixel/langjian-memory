# Langjian Memory · 琅笺拾忆

Local SQLite memory for Codex, with Chinese retrieval, source notes and revision history. Community project · v0.3.1 · [MIT](LICENSE)

[中文使用指南](#中文使用指南) · [Project history and credits](NOTICE.md)

## What it does

Keep track of project decisions across Codex sessions. For example, save the reason a release was delayed, ask about it in a new session, then inspect the source or restore an earlier revision. Tool descriptions and recall messages are currently in Chinese.

- Seven MCP tools support writing, search, similarity checks, reading, updates, project summaries and backups.
- Optional hooks supply a startup summary and up to two matching records per prompt. Retrieval uses local text matching, including Chinese character pairs and short question patterns.
- Each workspace has its own store by default. You can explicitly connect trusted projects to the same store.

## Try it with sample data

Use Node.js 24 or newer with built-in SQLite. Development and tests use Windows and Node.js 26. No npm install is required. From the repository root, run:

```powershell
node --test tests/memory.test.mjs
# Optional registration check with Codex CLI on PATH
node tests/codex-smoke.mjs
```

The tests leave synthetic fixtures in the system temporary directory. The registration check uses a temporary Codex home and does not start a model conversation.

1. Choose an **existing, empty, trusted** workspace. Replace the example path below with its absolute path.
2. Run `node src/config.mjs "C:\demo\lighthouse"` from this repository. It prints TOML. Merge the MCP section into the workspace's `.codex/config.toml` without replacing other settings. Keep the generated paths local.
3. Open that workspace in Codex. Ask it to use `memory_remember` with the sample below. Then try `memory_search` with the query `蓝色帆船`.
4. For automatic recall, merge both hook sections, review their commands in Codex and start a fresh session. Ask `还记得模拟灯塔的蓝色帆船吗？`. The record should mention Monday. Hook execution requires `node` on PATH.

```json
{
  "content": "模拟灯塔在周一看到了蓝色帆船。",
  "project": "全局",
  "keywords": ["模拟灯塔", "蓝色帆船"],
  "source": "README demo, sample 1",
  "importance": 2
}
```

## Privacy and limits

The store, revision history and backups under `.langjian-memory/` are **unencrypted**. Retrieved text can be sent to the model as context. Keep secrets out of the store. Project labels filter results, but do not restrict access within a shared store. Treat retrieved text as untrusted historical information. Check your own workspace's ignore rules before committing files.

To disconnect, remove the generated server and hook entries and reopen the workspace. The database and backups remain on disk.

## 中文使用指南

琅笺拾忆让 Codex 在新会话中查回项目决定、查看依据，并在误改后恢复旧版本。记忆由工具写入。插件不会自动保存整段聊天。

### 从模拟项目开始

1. 准备 Node.js 24 或更高版本、支持 MCP 的 Codex 和一个已存在的空白试用目录。在源码根目录运行 `node --test tests/memory.test.mjs`，无需安装 npm 依赖。
2. 运行 `node src/config.mjs "C:\demo\lighthouse"`，把示例路径换成试用目录的绝对路径。命令只打印配置。先将 MCP 部分合并到试用目录的 `.codex/config.toml`，保留已有设置。
3. 在 Codex 打开试用目录，请它把上面的 JSON 作为参数调用 `memory_remember`，再用 `memory_search` 搜索「蓝色帆船」。
4. 想试自动召回时，再合并两个钩子配置，在 Codex 中核对命令并决定是否信任。新开会话问「还记得模拟灯塔的蓝色帆船吗？」。命中时应能找回「周一」。普通问句使用文字匹配，无法覆盖所有近义表达。

### 共享、恢复和停用

- 只有两个项目都可信时，才考虑共享。运行 `node src/config.mjs "C:\demo\second" "C:\demo\lighthouse"`，第一个参数是新项目，第二个是已有记忆库的工作目录。把输出合并到新项目配置。两个项目此后可读写同一库的全部记录。旧库不会自动合并。
- 误改后，用 `memory_read` 查看记录和历史版本。确认后，用 `memory_update` 传入记录的 `id` 和目标版本的 `rollback_rev_id`。用 `memory_stats` 传入 `backup: true` 可生成同盘快照。
- 数据库、历史和备份均未加密。被召回的文字可能随请求发送给模型。请勿存入凭据。试用项目也应忽略 `.langjian-memory/` 和本机配置。停用时移除对应服务和钩子配置，再重新打开项目，原数据保留。

本项目基于 Phant0Meow 的 dsh-meow-memory 和 Hakimi 等贡献者的 agy-meow-memory 移植。详见 [致谢与移植说明](NOTICE.md) 和 [MIT 许可证](LICENSE)。
