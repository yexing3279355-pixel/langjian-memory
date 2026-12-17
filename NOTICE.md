# 开源致谢与移植说明 (NOTICE)

**Langjian Memory（琅笺拾忆）** 是面向 Codex 的社区移植项目。它沿用 Phant0Meow 的 dsh-meow-memory 及 Hakimi 等贡献者的 agy-meow-memory 中的相关实现。版权及 MIT 许可见 [LICENSE](LICENSE)。

本版本面向 Codex 提供项目配置生成器、MCP 服务、SessionStart 和 UserPromptSubmit 钩子，并支持显式共享已有记忆库、中文问句召回、来源标注和版本回滚。

## 以下为上游 Antigravity 移植说明

这段记录保留上游的设计背景。当前 Codex 版本的用法和功能范围见 [README](README.md)。

本插件 **`agy-meow-memory`** 基于开源 MIT 项目 **[Phant0Meow/dsh-meow-memory](https://github.com/Phant0Meow/dsh-meow-memory)**（v0.35.0）移植与适配至 **Google Antigravity**。

- 原项目核心架构（Copyright (c) 2026 Phant0Meow）：
  - 七层 `node:sqlite` 记忆存储（`soul` / `user` / `project` / `fact` / `lesson` / `topic` / `rules`）
  - Unicode 类别路由切词（CJK bigram + Porter 英语词干 + `#122/#126` 命中过滤）与 BM25 × 艾宾浩斯衰退检索
  - `updated_at` 与 `last_verified_at` 语义分离、`refuted_by` 反向指针、`editHistory` 审计与工作区信任门
- Antigravity 移植层改造：
  - 将 DSH Cordis 宿主插件层重构为标准 **Antigravity MCP Stdio Server**（双帧解析 + `roots/list` 自动识别工作区）
  - 将回合注入改写为 **`SessionStart`（开场静态快照）+ `PreInvocation`（首轮外精准关键词命中，零重复、保护 Prompt Cache）** 生命周期钩子
  - 增加 **`memory_stats`** 体检与备份工具及 `MEMORY.md` / `fish-memory` 迁移脚本
