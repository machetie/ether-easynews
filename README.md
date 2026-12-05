# Easynews for Ether

Ether source plugin that searches Easynews and returns direct video streams for movies and TV episodes.

- **Plugin ID:** `community.easynews`
- **Current version:** `1.0.10`
- **Ether:** hosted plugin using Easynews 3.0 search

## Install

Install through Ether's Plugins → Marketplace when this plugin is listed in the Ether community catalogue. Configure your Easynews username and password in Ether; credentials are stored by Ether and are not part of this repository.

## Development

This plugin runs in Ether's hosted QuickJS runtime. It has no Node.js dependencies. Validate and package it with the Ether SDK/CLI. `ether plugin pack` has no ignore list (it only skips `.git` and `node_modules`), so pack a staged copy without `tests/`, as the release workflow does:

```sh
stage=$(mktemp -d)
tar --exclude=.git --exclude=.github --exclude=node_modules --exclude=dist --exclude=tests -cf - . | tar -xf - -C "$stage"
ether plugin check "$stage"
ether plugin pack -o community.easynews-1.0.10.etherpkg "$stage"
```

### Tests

```sh
node tests/run.mjs
```

This needs Node 22.18 or newer, or an older Node 22 with `--experimental-strip-types` (the runner adds the flag by itself). The tests are offline: they replace Ether's host calls (`ether.http`, `ether.kv`, settings and secrets) with an in-memory fake and never contact Easynews. They run in Node, not in QuickJS, so they check the plugin's logic and not the host runtime. The runner fails when no test runs, which a plain `node --test` does not. CI runs the tests on every pull request and push, and a release is only published when they pass.

## Releases

GitHub Actions runs the tests, then checks and packs the plugin, on every pull request and every push to `main`. To release, bump `version` in `manifest.json` (and the version above) and merge that to `main`. The workflow then tags `v<version>` and publishes a GitHub release with `community.easynews-<version>.etherpkg` attached and notes generated from the merged pull requests. Pushes to `main` that keep an already released version publish nothing.

See the [Ether plugin author guide](https://github.com/braedonsaunders/ether/blob/main/sdk/AGENTS.md) and [community catalogue submission instructions](https://github.com/braedonsaunders/ether-plugins#submit-a-plugin).

## Easynews Music

The `music/` folder holds a second plugin, `community.easynews-music`, that answers the Ether Music plugin's searches from Easynews. It is built and installed separately and is not part of this plugin's release. See [music/README.md](music/README.md) and [music/CHANGELOG.md](music/CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
