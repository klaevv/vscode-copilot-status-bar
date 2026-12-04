# Quality priorities: modularity, maintainability, security, speed

When design choices conflict, the extension favours modularity, then maintainability, then security, then speed. This order applies only inside the invariants in [ARCHITECTURE.md](../../ARCHITECTURE.md#invariants), which no tradeoff overrides.

Security ranks third because what this extension must never do (send the token anywhere but GitHub, let conversation text out, persist anything) is written as invariants, not weighed against other qualities. What the ranking trades is hardening beyond the invariants. A small extension with clear module seams is the thing that keeps those invariants checkable: each one is enforced in a single module or test, so a well-separated design is what security rests on. Speed is last because the extension does little work: one request per refresh and a few file reads per poll. It counts as runtime cost (activation, polls, package size), not development speed.

Agreed with the maintainer on 2026-12-03.
