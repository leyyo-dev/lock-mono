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

# @leyyo/lock-mono

Locks of the Leyyo platform: a lease on a key with a fence token, renewed while long work runs, held in a store the application attaches

Workspaces (each versions on its own; all experimental, 0.x):

- `workspaces/base`: `@leyyo/lock`, the base package: `locks`, the store contract, the errors (`x-be-component`).
- `workspaces/testing`: `@leyyo/lock-testing`, the memory store, the fake clock and the shared store
  tests on Vitest, a dev dependency of tests only (`x-be-component`).
- `workspaces/sql`: `@leyyo/lock-sql`, the store on a SQL connection of `@leyyo/sql` (`x-be-component`).
- `workspaces/document`: `@leyyo/lock-document`, the store on a store of `@leyyo/document` (`x-be-component`).
- `workspaces/cache`: `@leyyo/lock-cache`, the store on a Redis connection of `@leyyo/cache` (`x-be-component`).

The design is in [docs/design.md](docs/design.md), the use cases in [docs/use-cases.md](docs/use-cases.md).

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
