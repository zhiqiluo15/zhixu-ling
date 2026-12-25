---
title: "Windows路径分隔"
type: "pitfall"
verified: "2026-12-25"
tags:
  - "坑与教训"
  - "路径"
---

# Windows 路径分隔坑

- 拼接路径用 `path.join` 或 `path.resolve`，不要用字符串加法。
- JSON 或正则里的反斜杠必须双写转义，否则路径会被吞掉。
- 对外展示与比较 vault 相对路径时统一转成正斜杠。
- 判断越界前先 `resolve` 再用 `relative` 检查是否以 `..` 开头。
