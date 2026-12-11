# Relay

Build a dependency-free incident report CLI from [REQUIREMENTS.md](REQUIREMENTS.md).
The starter code contains stubs, so `node verify.mjs` fails at first.

After running Piñata's setup script, open this directory in Pi. Select a model
and ask the coordinator to submit `fleet.json` through `pinata_run`. Submitting
the command spends tokens. Workers use the selected model unless a definition
or configuration overrides it. To try different models per agent, fill in the
provider and model IDs in `multi-model.example.json` and use its contents as
`command.config` in `fleet.json`.

Press `Shift+Down` to open Fleet. Follow the dependency links, inspect results
and ask for corrections as needed. Run `node --test` and `node verify.mjs`,
then review `git diff`. Keep `verify.mjs` and `expected-report.md` unchanged.
