# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/). Releases are cut by [release-please](https://github.com/googleapis/release-please) from [Conventional Commits](https://www.conventionalcommits.org/).

## [0.5.3](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.5.2...v0.5.3) (2026-12-24)


### Bug Fixes

* **permission:** accept Vibe's one-time grant outside the workspace ([1644428](https://github.com/philipp-leibner/opencode-vibe-acp/commit/164442832e4dd593d1c6ed52d800b7ce4bb40efa))
* **permission:** accept Vibe's one-time grant outside the workspace ([6c6d724](https://github.com/philipp-leibner/opencode-vibe-acp/commit/6c6d72456a7d7634faee790576881ee1b3cbb3cd))

## [0.5.2](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.5.1...v0.5.2) (2026-12-22)


### Bug Fixes

* **provider:** return compaction summaries OpenCode accepts ([2344eff](https://github.com/philipp-leibner/opencode-vibe-acp/commit/2344eff615500ba38a2aefe45819137a7d50a7c9))

## [0.5.1](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.5.0...v0.5.1) (2026-12-18)


### Bug Fixes

* **provider:** recover compaction without a mapping ([1df938a](https://github.com/philipp-leibner/opencode-vibe-acp/commit/1df938ad16a5a02ba9210095f9f5a2a8c37cc9ea))

## [0.5.0](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.4.4...v0.5.0) (2026-12-17)


### Features

* **provider:** serve native Vibe compaction ([4361021](https://github.com/philipp-leibner/opencode-vibe-acp/commit/43610213e3a7f68db67523fdc04dbe3b744b2cab))

## [0.4.4](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.4.3...v0.4.4) (2026-12-10)


### Bug Fixes

* **sessions:** cancel a turn a previous child left running when a session is reopened ([ad0a529](https://github.com/philipp-leibner/opencode-vibe-acp/commit/ad0a529ffe6f3a831a07b73fdb6eaf835794e204))

## [0.4.3](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.4.2...v0.4.3) (2026-12-10)


### Bug Fixes

* **sessions:** retry a prompt Vibe 3.2.2 refuses because one is still running ([5f7f521](https://github.com/philipp-leibner/opencode-vibe-acp/commit/5f7f521f1997e330488a5fbf0acfb06f084ba6f2))

## [0.4.2](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.4.1...v0.4.2) (2026-12-10)


### Bug Fixes

* **bridge:** decode only a schema this build made ([21f85aa](https://github.com/philipp-leibner/opencode-vibe-acp/commit/21f85aa65de70301a5912ecae29e246e7cee4161))
* **bridge:** keep arguments a host schema cannot decode here ([93252b4](https://github.com/philipp-leibner/opencode-vibe-acp/commit/93252b434f3ec4df373466ec4111feefe94732d9))
* **bridge:** keep one call table across a reload ([337bb9f](https://github.com/philipp-leibner/opencode-vibe-acp/commit/337bb9f5761a7e205ff3fcf2bade523c3d7c4e8f))
* **provider:** close the review's gaps in the reload work ([00518ff](https://github.com/philipp-leibner/opencode-vibe-acp/commit/00518ff7d2f6981eb8971a071fda234bd6957111))
* **provider:** publish no borrowed thinking for a model whose snapshot is unverified ([079ca36](https://github.com/philipp-leibner/opencode-vibe-acp/commit/079ca366aea7f9c562761554b542b0f0a7ecf262))
* **sessions:** a prompt the host cancels with a reload is not a rejection ([f3a8c87](https://github.com/philipp-leibner/opencode-vibe-acp/commit/f3a8c8786c51db0659dd3e4d960dcb0e3c1b7bbb))
* **sessions:** let a plugin reload leave a running turn alone ([d83e5f6](https://github.com/philipp-leibner/opencode-vibe-acp/commit/d83e5f6e24d6d86eb8eb765032a7533313033d5b))

## [0.4.1](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.4.0...v0.4.1) (2026-12-06)


### Bug Fixes

* **provider:** render the restart notices as plain Markdown ([a42afcd](https://github.com/philipp-leibner/opencode-vibe-acp/commit/a42afcd205d31098edc72b497af48ff82780bc06))

## [0.4.0](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.3.1...v0.4.0) (2026-12-05)


### Features

* **provider:** accept any runtime from 3.2.0, and answer when it is missing ([70f4dea](https://github.com/philipp-leibner/opencode-vibe-acp/commit/70f4dead7bde6c5fff0b275572181c6b05a221f0))

## [0.3.1](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.3.0...v0.3.1) (2026-12-05)


### Bug Fixes

* **provider:** end a running Vibe turn when the user steers ([#1](https://github.com/philipp-leibner/opencode-vibe-acp/issues/1)) ([6c7fb99](https://github.com/philipp-leibner/opencode-vibe-acp/commit/6c7fb99fc10dafcaa19a12d1728550ba1e9047e1))

## [0.3.0](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.2.0...v0.3.0) (2026-12-05)


### Features

* **provider:** title Vibe sessions with Vibe's own title, no second model needed ([820a7d6](https://github.com/philipp-leibner/opencode-vibe-acp/commit/820a7d686a68c4eebe1aaac792b2cd8041d5d23a))

## [0.2.0](https://github.com/philipp-leibner/opencode-vibe-acp/compare/v0.1.0...v0.2.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* The plugin now requires `vibe-acp` 3.2.x and refuses 3.1.x at startup. Upgrade Vibe with `uv tool upgrade mistral-vibe`.

### Features

* support vibe-acp 3.2.x, verified against 3.2.1 ([95c6b0f](https://github.com/philipp-leibner/opencode-vibe-acp/commit/95c6b0f))

### Bug Fixes

* **budget:** resolve the credential with Vibe 3.2's `default_platform_credentials`. `vibe_budget` failed with a `TypeError` on 3.2 ([83e90bb](https://github.com/philipp-leibner/opencode-vibe-acp/commit/83e90bb))

### Documentation

* Vibe 3.2 installs on Python 3.12 or newer, so the `--python 3.12` pin is gone ([95c6b0f](https://github.com/philipp-leibner/opencode-vibe-acp/commit/95c6b0f))
* client-side tool delegation is still inert in vibe-acp 3.2.1 ([fac4c83](https://github.com/philipp-leibner/opencode-vibe-acp/commit/fac4c83))

## [0.1.0](https://github.com/philipp-leibner/opencode-vibe-acp/commits/v0.1.0) (2026-12-03)

First release, for `vibe-acp` 3.1.x.

### Features

* `vibe` tool: runs one self-contained task through Vibe's agent over ACP, on a warm process pool with refcounting, LRU and orphan reaping
* `vibe_budget` tool: reads the monthly Vibe allowance through Vibe's own credential stack
* `vibe` provider: Vibe's agent as an OpenCode model, with one persistent `vibe-acp` session per OpenCode session, model discovery, and permission relay to OpenCode
* fail-closed allowance gate before the first prompt
* `vibe` integration that uses Vibe's own login, connected once
* OpenCode's own tools offered to Vibe over a loopback MCP server
* Vibe's subagents mirrored as OpenCode child sessions
* process-tree containment on macOS, Linux and Windows (Job Objects); CI on all three

### Bug Fixes

* **budget:** load `$VIBE_HOME/.env` before resolving the credential
* Mistral API errors shortened to one readable line (HTML pages, unreadable error objects)
* **provider:** keep the generation table on `globalThis`, so a reload cannot strand a cached model
* **provider:** never cut a Vibe turn off client-side, and wait out a stale turn
* **provider:** put the user's Vibe model and thinking level back after discovery
* five rounds of review fixes to the ACP client, pool, permissions and teardown
