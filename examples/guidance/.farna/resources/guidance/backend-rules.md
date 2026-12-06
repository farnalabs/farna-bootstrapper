---
kind: guidance
id: backend-rules
displayName: Backend rules
load: scoped
scope:
  - src/**
  - "**/src/**"
---

Keep database access behind the repository layer.

Use the typed error for a refusal; never return a silent default.
