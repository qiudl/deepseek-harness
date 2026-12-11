---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-10-workbench-imported-history

[English](2026-12-10-workbench-imported-history.md) | 中文

## 概述

在会话开始首个回合之前记录导入的 Account Workbench 历史，保留原来的角色、正文和顺序。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-10-workbench-imported-history
baseline: false
changes:
  - root: "event:request/imported-history"
    previous: null
    after: "5b324386270b5b9c20dc8da1f862c6291a3126f871d8470920997387ec883e28"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

当前读取器继续接收此前有效的会话日志。该事件为必需事件，省略会改变下一次模型请求。使用旧事件词表的读取器拒绝含此事件的日志。V4 信封及既有事件结构保持原样。

<a id="verification"></a>
## 验证

199 项定向测试覆盖模型循环、会话 surface、DeepSeek 和 pi-ai 适配器、V4 往返以及旧事件词表读取器的拒绝行为。

<a id="dev-note"></a>
## 开发备注

无。
