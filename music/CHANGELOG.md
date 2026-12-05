# Changelog

Local test builds of `community.easynews-music`. The manifest version stays `0.1.0`; the build number is added only when packing. Commit dates are from git (UTC+11). There has been no public release.

Builds 0.1.0-local.7 and 0.1.0-local.8 are not recorded one by one: their commits sit between local.6 and local.9 (see the note under local.9).

## 0.1.0-local.11 (2026-12-05, 9891d0b)
- Open vets the link with a 1 KB Range GET (setting `vetOpenLinks`, default on). A dead link is refused with 410 gone after one refresh. Byte evidence is checked, and the open runs inside a time budget under the call deadline.
- A failed rebuild of a forgotten release is retried once with the release query plus the track title.
- One `open ...` log line per open.

## 0.1.0-local.10 (2026-12-05, ad1e106)
- Link-lifetime probe: route `/ether/linkprobe`, scheduled every 15 minutes, state in KV key `lp:state`.

## 0.1.0-local.9 (2026-12-05, 9e0f935)
- A known release that lacks the asked file gets one refresh, else 410 gone.
- Local.7 to local.9 together (commits 7cf36f3, fbbdcd0, 9146ee3, 6c0aaf0, 9e0f935): open rebuilds a forgotten release from its file path; a rebuilt release keeps the name Ether holds; refresh and rebuild queries split scene names and drop the group tag; refresh also searches the release query plus the track title. Which of these shipped in local.7 or local.8 is not recorded.

## 0.1.0-local.6 (2026-12-05, 19afbb1)
- Stale targets are refreshed by the stored query over pages 1 to 4, with logged outcomes. Open answers 410 gone instead of 502 when it cannot serve.

## 0.1.0-local.5 (2026-12-05, 76cc539)
- Release cap raised from 300 to 5,000. `files` and `open` count as use. Open refreshes a stale target once.

## 0.1.0-local.4 (2026-12-04, df2dc45)
- A common word, year or number in a compilation name is not taken as the artist. First build installed for the live test.

## 0.1.0-local.3 (2026-12-04, bb1c9d1)
- The index is written before the records and reconciled. Song hits on artist albums keep the whole set.

## 0.1.0-local.2 (2026-12-04, 1465402)
- Review fixes: deterministic eviction with an order index, target age, compilation song hits, open rules, names.

## 0.1.0-local.1 (2026-12-04, 390986c)
- Audio search, grouping of rows into releases, search cache. Built on the scaffold in 7d7c032.
