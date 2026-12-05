# Easynews Music for Ether

Ether source plugin that answers the Ether Music plugin's searches from Easynews and streams the audio files directly.

- **Plugin ID:** `community.easynews-music`
- **Manifest version:** `0.1.0` (local test builds are `0.1.0-local.<n>`, see [CHANGELOG.md](CHANGELOG.md))
- **Kind:** hosted TypeScript `stream_source`, search category 3000 (audio), direct streams
- **Network access:** `members.easynews.com` and `*.easynews.com`. **Secret:** `password`.

## Why a separate plugin

The video plugin in the repository root (`community.easynews`) is marked `stremio: true`, and Ether refuses music search for such plugins. This plugin is a second package built from the same code base, with its own ID, so Ether will ask it for music. The video plugin is not changed by it.

## Requirements

- An Easynews account (username and password).
- An Ether server that runs hosted plugins with `stream_source`, protocol 1. It has been run only on Ether 0.3.29 (a patched build); other versions are untested.
- The Ether Music plugin (`ether.music`). It sends the album and track searches this plugin answers. Without it, nothing asks this plugin for music.

## Build and install

The plugin is not published and is not part of the video plugin's release. Build the package from the `music/` folder.

Stage a copy without `tests/`, then check and pack it with the Ether CLI (`ether plugin pack` has no ignore list):

```sh
stage=$(mktemp -d)
tar -C music --exclude=.git --exclude=node_modules --exclude=tests -cf - . | tar -xf - -C "$stage"
ether plugin check "$stage"
ether plugin pack -o community.easynews-music-0.1.0.etherpkg "$stage"
```

Local test builds set the version in the staged copy only (for example `0.1.0-local.12`) so `manifest.json` keeps `0.1.0`. Install the `.etherpkg` through Ether's Plugins page or its plugin install API, then enter the Easynews username and password in the plugin's settings.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `username` | empty | Easynews username. Required. |
| `password` | empty | Easynews password. Required. Secret, stored encrypted by Ether. |
| `maxReleases` | `25` | Most releases returned for one search. Clamped to 1 to 100. |
| `allowPassworded` | `false` | Keep audio files that Easynews flags as passworded. They are often playable, sometimes not. |
| `vetOpenLinks` | `true` | Before answering an open, fetch the first 1 KB of the file. A dead link is answered 410 "gone" so Ether tries another copy. |

Without a username and password, search answers HTTP 401 with code `auth` (an empty query or a non-music category still gets an empty 200), open answers 401 `auth` for a release it still has stored and 410 `no_record` for one it has forgotten, and the health route reports "attention". Only the link probe reports `no_login`.

### `vetOpenLinks` and its known risk

The vet is on by default. A vet that times out or fails at the network level is treated as a dead link. If a second vet after one refresh also fails, open answers 410 "gone" even though the link may be healthy but slow. In one live test of 20 vetted opens, one healthy link was refused this way. Switch the setting off if you see healthy releases refused. With it off, open answers at once from the stored link and does not touch the network (unless the link is stale, see below).

Ether's settings update replaces every non-secret setting, so send the whole map, not only the changed key.

## How it behaves

### Search

- One search is a page 1 request to Easynews 3.0 search, file type AUDIO, 100 rows per page, plus pages 2 to 4 when the time budget allows. Only audio files of at least 40,000 bytes are kept (`.flac .alac .wav .aiff .aif .wv .ape .mp3 .m4a .aac .opus .ogg .oga .wma`).
- Rows are grouped into releases (Easynews sets). The release ID is `em` plus a hash of the set ID, so the same set always gets the same ID.
- Results for the same query are cached for 5 minutes (up to 100 entries).

### Stored releases

- Each release found is stored in the plugin's KV store with its files and the download targets (sid and sig) from the search answer. At most **5,000** releases are kept; the least recently used are dropped. Ether keeps at most 2,000 files of one release.
- The `files` and `open` routes count as use: a release that is opened or listed is moved to the newest end, so albums in play are not evicted.

### Open

Open has Ether's 3 s call deadline. The plugin gives itself the smaller of 5 s and the call deadline minus 700 ms.

1. Unknown release ID (evicted or forgotten): if Ether sent the file path, the plugin rebuilds the release from the first path segment (the release name) with a search over pages 1 to 4. If that finds no matching file it retries once with the release query plus the track title. If both fail, it answers **410 gone**.
2. Stale link: a stored link older than 6 hours, or one without sid and sig, gets one refresh by search (stored query, else the cleaned release name, pages 1 to 4). A refresh is skipped when under 800 ms of budget is left. If the refresh does not give a usable link, open answers 410 gone. The 6 hours is a guess, not a measured Easynews limit.
3. Vet (when `vetOpenLinks` is on): a Range GET of bytes 0-1023, timeout 2.5 s or the time left. Good means 200 or 206 with at least one byte (or no byte evidence either way, logged as "unknown") and not an HTML page. A passed vet is remembered for 60 s (up to 40 links, KV key `vt:ok`). A failed vet triggers one refresh and a second vet. When less than 600 ms of budget is left, the first vet is skipped and the link is answered unvetted; after a failed vet the second is refused instead.
4. Otherwise it answers the download URL and an `Authorization` header.

A 410 with code `gone` tells Ether this release can no longer be served, so it moves to another source.

### Log line per open

Each open writes one info line:

```
open <id> file="<file name>" vet=<...> refreshed=<yes|no> rebuilt=<no|release|release+track> outcome=<...> total=<n>ms
```

- `vet`: `none`, or the steps joined with `>`: `cached`, `skipped_budget`, `<status>/<bytes>B/<ms>ms`, `<status>/unknown/<ms>ms`, `err/0B/<ms>ms`, or `oversize/...`.
- `outcome`: `ok`, `gone:<reason>` or `status<code>`. Reasons: `no_record`, `rebuild_<outcome>`, `refresh_no_file`, `stale_target`, `link_dead`.

Refreshes and rebuilds also log `refresh <outcome>` or `rebuild <outcome>` with the query. Outcomes: `ok`, `no_group`, `no_file`, `http_<status>`, `error`, `skipped_budget`.

### Link-lifetime probe

The manifest schedules `/ether/linkprobe` every 15 minutes. It measures how long a stored download link keeps working, and it does not change playback.

- In the first 2 hours after its first run it adopts up to 4 links that are at most 20 minutes old, and range-GETs each one on every run (timeout 8 s).
- A link is finished after 2 failed runs in a row, or at 30 hours.
- State is in the KV key `lp:state`. Log lines: `linkprobe <id> age=<m>m status=<s> ok|fail` and `linkprobe done <id> lastOk=<m>m ...`.
- Without a login it answers `no_login` and does nothing.

## Known issues

- **Some opens fail in Ether's own duration check.** Ether verifies the source's duration after open, with a 10 s limit, and some Easynews files (large hi-res FLAC and some MP3s) exceed it, which shows as `open kind source: context deadline exceeded`. The plugin's open takes milliseconds in those cases and the link is alive. This is an open issue on the Ether side. The cause is not yet proven; the likely one is many slow 32 KB range requests, which has not been confirmed.
- **A vet timeout can give a false "gone"** (see `vetOpenLinks` above).
- **`sortOrder` and `advancedSearch` have no settings fields.** `buildSearchUrl` reads `settings.sortOrder` and `settings.advancedSearch`, but the settings type and `settings.schema.json` have none, and the callers pass an object without them. So search is always basic and ordered by relevance. They cannot be set.
- Albums are often partial (some tracks missing from the Easynews set).
- Easynews's real link lifetime is not known; the probe is there to measure it.
- The manifest description says "stream the tracks", while the i18n summary reads "Search Easynews for music albums and tracks."

## Tests

From the repository root:

```sh
node music/tests/run.mjs
```

Needs Node 22.18 or newer, or an older Node 22 (the runner adds `--experimental-strip-types`). The tests are offline: Ether's host calls (`ether.http`, `ether.kv`, settings, secrets) are replaced by an in-memory fake. They run in Node, not in QuickJS. The runner fails when no test runs.

## Roll back

Use Ether's plugin rollback route (`POST /ether/api/plugins/community.easynews-music/rollback`, no body). It goes back one step, to the previous version shown in the plugin list. Installing an older package directly is refused on Ether 0.3.29, so call the route once per step. Keep the previous `.etherpkg` files.

## License

MIT. See [../LICENSE](../LICENSE).
