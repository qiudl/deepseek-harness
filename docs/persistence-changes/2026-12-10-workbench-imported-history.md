---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-10-workbench-imported-history

English | [中文](2026-12-10-workbench-imported-history.zh.md)

## Summary

Records the ordered roles and text of imported Account Workbench history before a Session starts its first turn.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Current readers still accept previously valid Session logs. The event is required because omitting it changes the next model request. Older readers with the previous vocabulary refuse logs containing this event. The V4 envelope and prior event schemas are unchanged.

<a id="verification"></a>
## Verification

199 focused tests cover the model loop, Session surface, DeepSeek and pi-ai adapters, V4 round-trip, and refusal by a reader using the previous vocabulary.

<a id="dev-note"></a>
## Dev Note

None.
