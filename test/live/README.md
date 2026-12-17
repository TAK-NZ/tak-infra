# Live scenario tests

Manual scenario tests against a deployed TAK Server. See [docs/LIVE_TESTS.md](../../docs/LIVE_TESTS.md) for what they do, how to run them and how to write a scenario.

```bash
npm ci
npm run test:unit
npm run live -- --target dev-akl
```
