# Eval results

Appended by `npm run eval`. Newest last.

## 2026-09-29T23:59Z — dry (deterministic only)

crash frame 100% · prefetch top-1 50% · prefetch top-3 50%

| case | crash | prefetch@1 | prefetch@3 | suspect | root cause | tools | cost | s | note |
|---|---|---|---|---|---|---|---|---|---|
| cache-miss-null | ✓ | ✓ | ✓ | – | – | – | – | 0 |  |
| renamed-response-field | ✓ | ✗ | ✗ | – | – | – | – | 0 |  |
| off-by-one | ✓ | ✓ | ✓ | – | – | – | – | 0 |  |
| missing-await | ✓ | ✓ | ✓ | – | – | – | – | 0 |  |
| env-var-renamed | ✓ | ✗ | ✗ | – | – | – | – | 0 |  |
| old-bug-no-recent-culprit | ✓ | ✗ | ✗ | – | – | – | – | 0 |  |

## 2026-09-30T00:41Z — dry (deterministic only)

crash frame 100% · prefetch top-1 50% · prefetch top-3 50%

| case | crash | prefetch@1 | prefetch@3 | suspect | root cause | tools | cost | s | note |
|---|---|---|---|---|---|---|---|---|---|
| cache-miss-null | ✓ | ✓ | ✓ | – | – | – | – | 0 |  |
| renamed-response-field | ✓ | ✗ | ✗ | – | – | – | – | 0 |  |
| off-by-one | ✓ | ✓ | ✓ | – | – | – | – | 0 |  |
| missing-await | ✓ | ✓ | ✓ | – | – | – | – | 0 |  |
| env-var-renamed | ✓ | ✗ | ✗ | – | – | – | – | 0 |  |
| old-bug-no-recent-culprit | ✓ | ✗ | ✗ | – | – | – | – | 0 |  |

## 2026-12-08T03:34Z — real, incl. unreviewed candidates — dry (deterministic only)

crash frame 100% (6/6) · prefetch top-1 100% (1/1) · prefetch top-3 100% (1/1)

| case | crash | prefetch@1 | prefetch@3 | suspect | fix file | root cause | tools | cost | s | note |
|---|---|---|---|---|---|---|---|---|---|---|
| Automattic-mongoose-15556 | ✓ | – | – | – | – | – | – | – | 3 |  |
| Automattic-mongoose-15565 | ✓ | – | – | – | – | – | – | – | 1 |  |
| Automattic-mongoose-15642 | ✓ | – | – | – | – | – | – | – | 1 |  |
| Automattic-mongoose-15653 | ✓ | – | – | – | – | – | – | – | 1 |  |
| eslint-eslint-11471 | ✓ | ✓ | ✓ | – | – | – | – | – | 2 |  |
| eslint-eslint-7305 | ✓ | – | – | – | – | – | – | – | 1 |  |
