---
kind: guidance
id: source-rules
displayName: Source rules
load: scoped
emit: native
directory: src
scope:
  - src/**
---

Keep each module small and free of side effects at import time.

Export one public function per module.
