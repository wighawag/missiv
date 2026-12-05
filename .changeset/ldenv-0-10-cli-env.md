---
'missiv': minor
'@missiv/bun': minor
---

The `missiv` and `missiv-bun` CLIs load their `.env` files with ldenv 0.10 (was 0.3), so a `.env` can name more files in `LDENV_EXTRA_FILES` (a dev stack's ports file, say) and a `${PORT_X}` reference from one of them expands to its value instead of an empty string. Breaking for an env file written for ldenv 0.3: `ENV_EXTRA_FILES` is refused (renamed `LDENV_EXTRA_FILES`), so is `ENV_ROOT_FOLDER` (replaced by `LDENV_OVERRIDE_FOLDER` or `LDENV_BASE_FOLDER`), `MODE_ENV` and `.root.env` are no longer read, and a reference cycle between variables is an error. An env file ldenv refuses stops the CLI with `missiv: <file>: <reason>` (or `missiv-bun: ...`), exit 1. `missiv-bun` now runs Bun with `--no-env-file`: Bun's own `.env` loading ran before ldenv and expanded `${VAR}` without the extra files (and read `.env.<NODE_ENV>`), so ldenv is now its one loader, as for `missiv`. The process env still wins over every file, and `.env.default` still sits below `.env`. `createNodeServer` and `createBunServer` load no env file, as before.
