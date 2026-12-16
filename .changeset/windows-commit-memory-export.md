---
"openfilm": patch
---

On Windows, Studio now prepares master export source copies one at a time when either free RAM or the starting commit headroom is below 4 GiB. Low-memory errors identify when Windows is running out of commit space and suggest reducing render workers only for parallel renders.
