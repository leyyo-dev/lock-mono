<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                    ░██
░██                    ░██
░██ ░███████  ░███████ ░██    ░██
░██░██    ░██░██    ░██░██   ░██
░██░██    ░██░██       ░███████
░██░██    ░██░██    ░██░██   ░██
░██ ░███████  ░███████ ░██    ░██

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

_Infrastructure for leasing and renewing distributed locks._

# @leyyo/lock-mono

Locks of the Leyyo platform: a lease on a key with a fence token, renewed while long work runs, held in a store the application attaches

Workspaces (each versions on its own; base and testing stable, the stores experimental drivers):

| Workspace                                                                      | Package                                                                    | What it is                                                                                                 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [base](https://github.com/leyyo-dev/lock-mono/tree/main/workspaces/base)       | [`@leyyo/lock`](https://www.npmjs.com/package/@leyyo/lock)                 | the base package: `locks`, the store contract, the memory store, the errors (`x-be-component`).            |
| [testing](https://github.com/leyyo-dev/lock-mono/tree/main/workspaces/testing) | [`@leyyo/lock-testing`](https://www.npmjs.com/package/@leyyo/lock-testing) | the fake clock and the shared store tests on Vitest, a dev dependency of tests only (`x-be-component`).    |
| [records](https://github.com/leyyo-dev/lock-mono/tree/main/workspaces/records) | [`@leyyo/lock-records`](https://www.npmjs.com/package/@leyyo/lock-records) | `LockRecords`: the store on the system records of `@leyyo/record`, on any record store (`x-be-component`). |
| [cache](https://github.com/leyyo-dev/lock-mono/tree/main/workspaces/cache)     | [`@leyyo/lock-cache`](https://www.npmjs.com/package/@leyyo/lock-cache)     | `LockCache`: the store on a Redis connection of `@leyyo/cache` (`x-be-component`).                         |

The design is in [docs/design.md](docs/design.md), the use cases in [docs/use-cases.md](docs/use-cases.md).

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
