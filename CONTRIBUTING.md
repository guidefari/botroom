# Contributing to Botroom

## Local development

You need Git and Node.js 24 or newer with npm.

```sh
git clone https://github.com/bhekanik/botroom.git
cd botroom
node scripts/setup.ts
npm start
```

In a second terminal, run the Vite dev server for hot reload on `http://localhost:5310`:

```sh
npm --prefix web run dev
```

To add a room to Home, follow [the room guide](docs/rooms.md).

## Checks before opening a PR

Run the repository checks and tests from the root:

```sh
npm run check
npm test
```

Root `typecheck`, `lint`, `lint:typed`, and `lint-staged` run `tsrs` (`7.1.0`) and `oxlint` (`1.98.0`) through `@effect/tsgo` (`0.81.1`) without patching `node_modules`. Type-aware `lint:typed` enforces the Effect `4.2.3` `effecttsgo/*` rules from `.oxlintrc.json` while `tsconfig.json` keeps `@effect/language-service` diagnostics off to avoid duplicate reporting. Verify the Effect and cycle-lint tooling fixtures with:

```sh
node --test test/scripts/effect-checks.test.ts test/scripts/no-cycle-lint.test.ts
```

## Guidelines

- Keep TypeScript code comment-free (`npm run check:comments`, D-864); record architectural decisions in `docs/blueprint/31-decision-log.md`.
- Never commit `.env`, `install.env`, `install-summary.txt`, SQLite databases, keys, or personal data.
- Keep pull requests focused and include the verification commands you ran.
