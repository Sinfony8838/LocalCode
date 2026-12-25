# Changelog

This log tracks source changes. Dates use Asia/Shanghai (UTC+8). See the [release review](docs/RELEASE_REVIEW.md) for intermediate candidates and [GitHub Releases](https://github.com/Sinfony8838/LocalCode/releases) for separately published portable builds.

## 0.2.17 — 2026-12-25

- Fixed a bug that cancelled the main task when a read-only investigation hit its tool limit. The parent can continue within the remaining budget. In Auto and Ultra, missing external model usage data still stops further requests.
- Added [investigation summaries](docs/PRODUCT_CASE.zh-CN.md) with counts by initiator, checks with verified citations and reasons for returning work to the parent. Tool calls and model request attempts are shown separately.
- Added editable project examples that preserve existing drafts. Scheduling hints explain local serial execution and potential external model charges.
- Added [offline run diagnostics](docs/RUN_HEALTH.zh-CN.md) and [six controlled regression cases](evals/RELIABILITY.zh-CN.md) covering the sixth tool call, rejection of a seventh call and missing usage in Auto and Ultra. The 0.2.16 live trial remains separate. No paid rerun was performed for this fix.

## 0.2.16 — 2026-12-24

- Added Off, Auto (High) and Ultra to project chats. The parent can launch up to two read-only investigations after reading source, verify cited lines and retain a tool reserve. Existing chats without a saved choice open in Off.
- Shared request scheduling between the desktop and the evaluation driver. Recovery deducts child tool usage and restores the interrupted mode. Added a [scripted dispatch demo](evals/DISPATCH.zh-CN.md).
- Reused validated directory boundaries, checked file identity at open, charged binary reads to the scan limit and reported clipped source lines. Added error-specific guidance and repeated-failure detection across argument variations.
- [Retired 17 public exercises](evals/RETIREMENT.zh-CN.md) and their scorer. Added product regressions for multi-hunk failure, stale writes and undo conflicts. Preserved the original pilot and engineering matrix.

## 0.2.15 — 2026-12-23

- Added scoped search for files, directories and patterns, symbol outlines, argument diagnostics and recovery hints for repeated failures. Isolated evaluations use bounded, dependency-ranked project maps.
- Enforced investigation scope, separated rejected calls from budgeted calls and updated duplicate detection when observed source lines change. Native delegation remains the desktop default.
- Added an allowlisted event schema and [12 engineering tasks](evals/ENGINEERING.zh-CN.md) with control patches, paired analysis, separate validation and holdout families, and offline CI. Preserved the pilot tasks and recorded the live pilot's zero delegation requests.
- Fixed streaming receipt settlement and added explicit review for unstarted pilot slots after a transport interruption.

## 0.2.14 — 2026-12-22

- Updated the production dependency lock and overrides for cross-spawn, minimatch, semver and ws. Verified the production audit with the existing CI threshold.
- Resolved temporary directory aliases in the Windows evaluation tests while preserving workspace boundary checks.

## 0.2.13 — 2026-12-22

- Added opt-in delegation policies and parent/child telemetry. Native delegation stays the default. Gated exploration checks available tool calls, duplicate questions and source references.
- Added a user-triggered recovery flow for interrupted project edits. It verifies write receipts before continuing and pauses for conflicts, missing evidence and unconfirmed commands.
- Added a [standalone evaluation suite](evals/README.md) with two Commander.js tasks, isolated grading, artifact replay, a budgeted DeepSeek API runner and Python reports. CI uses scripted responses only. The [public benchmark adapter](evals/public/README.md) tracks external controls separately.

## 0.2.12 — 2026-11-23

### Fixed
- **Subagent, tool tracking, and i18n**: Wired `explore_codebase` inside `AgentEngine` to an isolated, read-only, in-memory `AgentSession` (`MAX_EXPLORE_STEPS = 6`); updated `WORK_TOOLS`, `TOOL_LABELS`, `ToolCard` argument summaries/icons, and `thinkingLevel`/`maxToolCalls` Zod schema & model-settings controls; localized dynamic `{limit}` tool-budget messages and remaining UI strings across all four locales with an automated renderer key check in `tests/localization.test.tsx`.
- **Auto session titles**: Restricted `generateSessionTitle` to the first completed cloud run of a session still carrying the default title (`新会话`), honored the user's selected locale (`zh-CN` / `en` / `ja` / `ko`), guarded against renaming active or manually renamed sessions, and isolated test fixtures (`provider-fixture.mjs`, `acceptance-artifacts.mjs`, `acceptance-pet-customization.mjs`).
- **Desktop acceptance & CI unblock**: Fixed clipboard IPC polling in `acceptance-artifacts.mjs`, aligned `acceptance-pet-customization.mjs` with the pet status-row toggle, fixed `acceptance-sessions.mjs` projectless task selection, allowed `.gitkeep`/`.js`/`.cjs` in `scripts/release_scan.py`, and synced `acceptance-home.mjs` / `acceptance-pet-customization.mjs` / `acceptance-model-setup.mjs` / `acceptance-checkpoint.mjs` across source and packaged checks in `.github/workflows/ci.yml`.

## 0.2.11 — 2026-11-21

### Added
- **Frontier workflow upgrades**: Added JS/TS post-write syntax checking (`src/core/syntax.ts`, borrowed from Cline), compact repository maps (`projectRepoMap`) in system prompts (borrowed from Aider), `@`-file autocomplete suggestions in the composer (`Composer.tsx`, borrowed from Continue), a finite `100`-tool-call runaway guard per turn for cloud models (`CLOUD_TOOL_CALLS`), and OpenCode-style automatic session title generation (`generateSessionTitle`).
- **L4 benchmark suite**: Added the `benchmarks/repo-eval/` L4 repository-evaluation bank (`R1-resilient-multihunk-edit`, `R2-cross-module-navigation`, `R3-windows-subproc-trap`) and headless runner (`benchmarks/localcode-runner.mjs`).

## 0.2.10 — 2026-11-03

### Fixed
- Bare-filename artifact links resolve through a bounded same-basename project search when the session change journals have no match, preferring directories the sessions wrote into — a task-seeded `SPEC.md` next to the files the agent changed now opens. Prose tokens that merely contain a dot (`localStorage.todos`, `.edit`) are no longer rendered as clickable file links.

## 0.2.9 — 2026-11-03

### Fixed
- Artifact links: a bare filename the agent mentions in a reply (for example `index.html` while the file was written inside a task subfolder) now resolves through the project's session change journals instead of failing with ENOENT at the project root. A unique same-name change opens directly; several candidates raise a localized message listing them.

## 0.2.8 — 2026-11-03

### Added
- Projects can be renamed from the sidebar; the store, IPC layer and UI track the new name.

## 0.2.7 — 2026-11-03

### Changed
- Frontier agent optimizations (Step 0-6) and sidebar and modal UI refinements.

## 0.2.6 — 2026-11-02

### Fixed
- Thinking-time labels are honest for sub-second durations and short reasoning is folded into tool cards.

## 0.2.5 — 2026-10-30

### Added
- The agent comparison benchmark is now a 14-task tiered question bank: the original five tasks (L1 smoke), a new interview-style bank (L2: complete todo/expense/markdown apps and rate-limiter/CSV libraries scored on weighted feature points with hidden edge cases) and a hard bank (L3: cross-file features in a synthetic task-queue repo, three masked root causes behind vague support tickets, a behaviour-preserving plugin refactor, and exact statistics over 150k events under a 15-second budget). A unified runner (`benchmarks/run.mjs`) adds tier/bank filters, per-tier subtotals and repeat-run medians; web-app tasks are probed by a dependency-free DOM runtime (`lib/dom-probe.mjs`); a gitignored `benchmarks/local-tasks/` bank holds private held-out tasks. The Windows CI harness check now covers every bank.

## 0.2.4 — 2026-10-29

### Changed
- Backend messages that reach the interface (skills, artifacts, commands, approval reasons, desktop pets, attachments and resources, workspace protection, runs/goals/plans, storage and session events) are now translated into English, Japanese and Korean. Approval reasons, goal reasons and notice banners are displayed through the translation layer; the folder-unavailable notice and file-picker titles follow the selected language. Model-facing prompts and tool text stay in Chinese by design. A coverage test fails when a new user-facing Chinese backend string lacks translations.

### Added
- `benchmarks/five-task/`: a repeatable five-task comparison benchmark (prepare / run / score / self-test) with automatic verifiers, a 0–5 manual rubric and Markdown/CSV scoresheets. T1 follows the previously documented task; T2–T5 are new.
- Command-executor regression tests on Windows for Node.js (UTF-8 output, exit codes, closed stdin), Python `stdin.read()`/`input()`, PowerShell `Read-Host` in non-interactive mode, Git (init/commit/log/status and failure exit codes), 20,000 interleaved stdout/stderr lines and the 8 MiB output limit.

### Fixed
- Sidebar: workspace rows inside a project group align flush with the "Recent" list instead of carrying double indentation.
- Settings: removed the redundant explainer paragraphs under the Language and Appearance section headings.
- Desktop pets: the "None" placeholder is no longer listed as a pet card; a status row above the pet grid shows the current companion ("None" when hidden) with a show/hide toggle.

## 0.2.3 — 2026-10-28

### Fixed
- Command executor: approved commands that run Python (and other runtimes that close inherited standard handles on exit) no longer hang until the 120-second command timeout after finishing their work. The parent-death watchdog now waits on the agent worker's process handle instead of blocking on a stdin pipe read, and the command's stdin is closed (`NUL`) so child processes never inherit a live pipe. Job-object cleanup and crash-time termination of command trees are unchanged. A Python regression test was added (skipped when Python is unavailable). See the [incident review](LocalCode/source/docs/incident-2026-10-28-python-command-deadlock.md).

### Documentation
- README (English and Simplified Chinese) updated for 0.2.2–0.2.3, approval modes and tool-call limits; this changelog added.

## 0.2.2 — 2026-10-28

### Added
- Archive and delete tasks from the sidebar menu. Archived tasks move to a collapsible **Archived** section and can be restored; archiving pauses an active goal. Deletion asks for confirmation and also removes the task's change snapshots, agent transcript and attachment records/blobs within the validated private-storage roots. Both actions are refused while a run is in progress. Strings are provided for all four interface languages.

### Changed
- `.gitignore` excludes the private desktop-pet atlas directory.

No GitHub Release was published for 0.2.2; its changes ship in 0.2.3.

## 0.2.1 — 2026-10-26

### Fixed / security
- Application-data isolation integrated into 0.2.0: file tools, discovery, snapshots, previews, change views, undo and checkpoints share the registered workspace capability; application data/cache/log directories are excluded by canonical path and link checks; registered roots are revalidated at the resource-tool boundary; stored external-edit identities are authenticated per session.
- Acceptance checker launches its child PowerShell with a process-scoped execution policy.

Released as the first GitHub Release (Windows x64 portable ZIP).

## 0.2.0 — 2026-10-26

### Added
- Three approval modes: Ask for approval, Approve with rules, Full access. Approvals can be once or for the conversation, bound to the exact command and working directory.
- Image, UTF-8 text and read-only folder attachments.
- Plan mode with question cards and plan cards; execution starts only after the user accepts the plan.
- Goal mode for external models (default two hours of active work, pause/resume/clear, adjustable budget). Not available for local Ollama.

### Changed
- External models no longer have the fixed 12-tool-call-per-turn limit; local Ollama keeps it.
- Neutral light/dark interface.

## 0.1.22 — 2026-10-26
- Desktop companion customization (preview and custom pet library) and the bundled `create-desktop-pet` project skill. No third-party character art is distributed.

## 0.1.21 — 2026-10-25
- Project logo and local user menu.

## 0.1.19 — 2026-10-25
- Tasks can start without a project folder and later move into a project while keeping their context.
- Pinned and collapsible project/task navigation with persisted sidebar preferences; inline file links; copy action only on a turn's final answer.

## 0.1.14 — 2026-10-25
- Simplified Windows onboarding and setup, improved first cloud API configuration and desktop usability.
- Consistent conversation typography, compact stop timing and expandable file-change cards.
- Interface in Simplified Chinese, English, Japanese and Korean, with a persisted reply-language setting.
- Progress updates written as natural sentences without boilerplate labels.

## 0.1.13 — 2026-10-25
- Whole-turn summaries (elapsed time and file changes) and embedded previews for generated HTML, image and text artifacts.

## 0.1.12 — 2026-10-25
- Initial public source release with private data excluded.
