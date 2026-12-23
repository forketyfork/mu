# Development

Mu is plain JavaScript on Node.js, type-checked through JSDoc, with no build step. The rules for changing Mu, for people and agents alike, are in [AGENTS.md](../AGENTS.md); the design is in [Architecture](architecture.md).

## Checks and tests

```bash
npm run check              # type check, lint and format check
npm run format             # format JavaScript, CSS, HTML, JSON and YAML
npm test                   # unit, HTTP and integration tests
npm run test:unit          # only the unit and HTTP tests; already part of npm test
npm run test:integration   # only the integration tests; already part of npm test
```

`npm run check` runs `tsc` over the JSDoc types, ESLint, stylelint and a Prettier check. When it reports formatting, run `npm run format`. Prettier does not format Markdown.

Each test file must end on its own once its tests are done. The test scripts load `tests/exit-guard.mjs` into every file's process: a file that a server, a child process, a socket or a timer keeps running for ten seconds after its last test fails, with what holds it open, instead of hanging the run. Close what a test opens in `t.after`. Do not add `--test-force-exit`: it can end a file's process before the runner has its results, and the runner then counts the tests it received as passed and silently drops the rest (see [Development workflow](architecture.md#development-workflow)).

Tests that start a throwaway Mu app should pass `port: 0` and use the URL returned by `app.start()`. `freePort()` closes its probe listener before returning, so it cannot reserve a port for the app to bind later.

The page tests (`tests/ui-*.test.mjs`) run `public/app.js` in JSDOM, which has no module loader. The fixture (`tests/ui-fixture.mjs`) reads the import statements of `app.js` and supplies the same names from the same modules, so a new module needs no change there, and a name that a module does not export fails every page test with the module and the name. `app.js` must import named exports only. The fixture replaces only what JSDOM cannot run: `createMotion`, `createPullsView` and `markdownElement`.

A process that a test stops with SIGSTOP, such as the stand-in CLI of a paused turn, loads `tests/stand-in-guard.mjs` (`node --import` with its URL, or an import at the top of its script). A stand-in runs in a session of its own, as Mu's turns do, so nothing continues it when the test run dies, and it would stay stopped for good; the guard starts a watcher outside its process group that kills the group once the test process is gone.

A test must not depend on how fast a machine is. A deadline that a test sets must not race the start of a fake CLI, a Node process that takes seconds to start on a loaded machine: fire the deadline by hand with `t.mock.timers` once the test has seen what it needs to see (see the deadline test in `tests/usage.test.mjs`). A test that compares two costs measures CPU time, not wall-clock time, and judges the cheapest of a few samples, because a pause the code did not cause (garbage collection, a descheduled CI vCPU) only adds to a sample (see `cheapestCpuMillis` in `tests/transcripts.test.mjs`). A wait for a child process, a turn or a file has no deadline either: use `until` from `tests/wait.mjs`, and ESLint refuses a new `Date.now() +` deadline in a unit test file. What a test waits for takes as long as the machine needs, so any limit is a guess that fails the test for nothing; a wait that never ends is stopped by the per-test timeout (`--test-timeout` in the test scripts of `package.json`, which a loaded machine does not reach). A test that waits on a condition fails by hanging when something else went wrong, so wait for the outcome that the failure would also produce where one exists. A temporary directory from `shortTempDir`, or one registered with `removeAtExit` (both in `tests/isolation.mjs`), is removed when the file's process exits, because the runner runs the hooks of a test in the order they were registered, and a directory removed in the test's own `t.after` goes while a server or process that the test started later still writes into it (`ENOTEMPTY`); ESLint refuses a `t.after` hook that removes a directory. A test of the speed of a parser measures CPU time and judges the cheapest of a few samples (`tests/cpu.mjs`). A check that a loaded machine could fail is a flake: reproduce it under load before fixing it. Start a few dozen background processes (`node -e 'for(;;);'`) and run several copies of the suite at once, because some failures need the process to be descheduled for seconds.

A test reads a file that a stand-in CLI or another process appends to with `readLines` or `readJsonLines` from `tests/lines.mjs`. A reader can see part of one append, because Linux publishes a long write page by page, so these helpers leave out a last line that has no newline yet; a complete line that is corrupt still fails the test. ESLint refuses `readFile` followed by a split into lines in a unit test file.

`npm test` runs `npm ci` first when the installed packages are not the ones of `package-lock.json`, so it works in a fresh clone or Git worktree, and after a merge that changed the dependencies. The service does not install anything: it refuses to start, and to restart, until you run `npm ci` (see [Installed packages](architecture.md#running-under-launchd)).

The integration tests (`tests/*.integration.mjs`) run against a real Ergo chat server. Each test starts its own temporary container from the image in `compose.yaml`, on a port that Docker picks, and removes it afterwards. The suite therefore needs a running Docker daemon, but not `npm run chat:up`, and it never touches the chat server of a running Mu. Without a Docker daemon the suite fails and says why.

One test starts a probe script with `python3`, so the tests need it on `PATH`.

The tests can run inside a Codex agent's sandbox. There, the tests that start a Seatbelt sandbox and those that need Docker are skipped with the reason, because macOS cannot start a sandbox inside another and the sandbox cannot reach Docker.

The unit and HTTP tests also run on a system other than macOS, such as Linux. There, tests of what only macOS has are skipped with the reason (`macOSOnly` in `tests/isolation.mjs`): launchd, the Seatbelt sandbox that the pi adapter needs, the signal that macOS refuses to the group of an exited, unreaped process, and a custom adapter's prompt of 128 KiB or more, which Linux refuses as an environment variable. Checks of macOS firmlinks and case-only path aliases also skip on Linux. Pull request CI runs the unit suite on Ubuntu with Node 26. A separate workflow runs the full unit suite on macOS with Node 26 after a push to `main`; failures in macOS-only tests therefore appear after the merge and do not block the pull request. The tests that need an installed Codex still skip because GitHub's runners do not have Codex.

The browser check cannot run inside a Codex sandbox: Chrome aborts at launch, because Codex allows a fixed set of system services and Chrome needs others, such as LaunchServices and the window server, and asking Codex to run the command outside the sandbox does not help ([why](harnesses.md#escalation-outside-the-sandbox)). The check fails and says so instead of being skipped, because a skip would read as a pass. Run `npm run test:browser` from a Claude agent or your own shell. Continuous integration runs it on every pull request in Google Chrome on Ubuntu; the workflow sets `CHROME` to the runner's installed browser. The screenshots are diagnostic artifacts uploaded on failure, not pixel baselines. The browser check still asserts the rendered layout and behavior on Ubuntu.

The `demo` adapter exercises routing and process handling without a model; see [The demo adapter](harnesses.md#the-demo-adapter). Runs with real models also depend on each CLI's account, configuration, permissions and version.

### The visual frame in a real browser

JSDOM cannot show what protects the dashboard from a [visual](visuals.md): the frame's sandbox, the content security policies and module loading from an opaque origin. Nor can it select rendered text or paint a highlight, which comments depend on. The browser check does. It starts a throwaway Mu app with a fake chat and a second server that stands for another host, drives headless Google Chrome, and asserts that the frame draws diagrams and code, has no credential, storage or network, runs no handler from hostile content, sends no request to the other server, and cannot navigate away. A second test comments on selected text, on a diagram and on code, sends the comments, and lets the author answer them. A third answers the questions of a form whose labels are hostile, checks that the dashboard drops what no control can answer, and sends the answers from the dashboard's list. A fourth starts a turn of the author on sent comments and checks the light on the text, the block, the section and the whole visual, that it follows the layout and goes out with the turn or with the new version, the still tint under reduced motion, and the version buttons by keyboard. A fifth plays an animated explainer whose labels and captions are hostile: the message that travels, Play and Pause, a step back, a jump to a step, the dimmed parts of a focus, and the result of a step at once under reduced motion. A sixth leaves the visuals alone and types into the message box: the mention list that `@` opens, the keys that move, pick and close it, Enter that still sends when no list is open, and the mouse that picks without taking the focus from the text:

```bash
npm run test:browser
```

A second check, `tests/browser/lead-shortcut.browser.mjs`, presses the shortcut to the lead's chat from the workspace, a text field, another chat, the visual's frame and a dialog with a form, and types a message; it cannot tell whether a browser gives the page the key before its address bar, because headless Chrome has none and a key sent over the protocol skips the browser's own shortcuts. The helpers that these checks use are in `tests/browser/support.mjs`. It starts the browser with `--force-prefers-no-reduced-motion`, so a system set to reduce motion does not change what the checks see; a check of the reduced motion emulates it. It waits for the browser's DevTools port with no limit of its own, since a cold start on a loaded runner takes as long as it takes; a browser that exits fails the check at once with its exit status. A call that the browser leaves unanswered for a minute fails with the name of the call instead of running into the time limit of the test. `npm run test:browser` runs the files one at a time (`--test-concurrency=1`), because the checks depend on which window has the keyboard and browsers that run side by side compete for it. `CHROME` names another browser binary. With `SHOTS` set to a directory, the check saves screenshots of each step there. It is not part of `npm test`, which must not need a browser. The pre-commit hook does not run it; [pull request CI](#continuous-integration) runs it on every pull request, so a commit needs no Google Chrome.

A third check, `tests/browser/focus-drag.browser.mjs`, drags cards of the focus list with the browser's own drag (Chrome hands it over through the protocol, and the test replays it as drag events at chosen points) and drops them under a short lane's cards, on its bottom edge and on the other lane's header, over a column that is not the first. JSDOM has no layout, so only a real browser shows which part of a lane box receives a drop. It runs with the others.

A check of the file chips, `tests/browser/local-files.browser.mjs`, shows a path in a message in a real browser and clicks its name and its lens, to see that the requests that Chrome sends (its `Origin` and fetch metadata) are the ones the service requires; a stub stands in for `open`. It runs with the others.

A check of the pages, `tests/browser/pages-layout.browser.mjs`, opens the overview, the Brag doc, Model evals and Visuals in a wide and a narrow window and measures what JSDOM cannot: each page fills the content area, no element inside it scrolls by itself (the window's scrollbar belongs at the window's edge), the header fits the window from 1500 down to 360 px with its controls in view, the work samples are framed with the panels' border, and the visual cards flow in the columns of the task cards, with the task link inside the card. It runs with the others.

A fourth check, `tests/browser/unread-persist.browser.mjs`, covers the unread markers with what JSDOM only fakes: a real reload, the `storage` event between two tabs of one browser, and storage that is kept apart for two Mu instances on different ports. It runs with the others. A fifth, `tests/browser/mention-badges.browser.mjs`, covers the mention badges: where the two badges sit on the chat icon, the popover list that the mention badge opens, opening a mention from it, and the counts across a reload.

A fifth check, `tests/browser/visual-author-wake.browser.mjs`, retires the worker that wrote a visual, then comments on it: the note that the author is stopped before anything is typed, the author that the send wakes, the section that its answer changes and flashes, and the note about a failed author, whose comment goes to the lead. It runs with the others.

Write each assertion of a browser check after the condition it depends on, not after a different event that usually comes with it (use `until` from `tests/browser/support.mjs`). The dashboard learns of one change from two channels: a message reaches the chat on the event stream, while the composer empties when the reply to the send arrives, and under load either may come first. The check of the shortcut holds the reply back to make that order certain. These checks also run beside other test runs, so a fixed sleep is a guess about the machine; use one only to show that something did not happen. The same holds for the time a stand-in agent takes and for CSS transitions: a stand-in CLI that must still be working when the check looks waits for a file the check creates, instead of for a delay, and a check that reads a color mid-fade finishes the animations first (`messageTint` does), because a transition advances with the frames the browser draws, and a runner that draws none for a while leaves the start color in place however long the check waits. `startBrowser` stops Chrome's whole process group and waits for it before it deletes the profile, since Chrome's helpers keep writing to it.

## Changes that reach across Mu

A change that adds something to a structure that many parts of Mu read is done only when every reader handles it. The reviews of message explanations found bugs of each kind below; each now has a guard, and the list says where a new change must look.

- **A new kind of entry in a shared map.** Code that reads a map takes every entry for what the map held when that code was written. A process of a new kind gets a map of its own, as the explanations have (`runner.explaining` beside the chat turns in `runner.active`), and the code that means any process uses a function for it (`runner.running`). Where a new kind must share a map, read every reader (`rg 'runner\.active'`) and decide for each. Splitting a map moves the question to its readers: the guard before an acknowledgement kept reading the chat turns after the split, so an explanation could acknowledge the messages of the agent's next turn. The event-loop check reads chat turns because only they have a room, messages and final reply to report. `tests/runner-maps.test.mjs` therefore lists every read of `runner.active` in `src/` with the reason it means a chat turn, and fails on a new one.
- **A second path that writes a record.** What one entry point adds to a record is lost when the record arrives by another. A message of the user or an agent goes to the chat only through `sendAs` in `src/server.mjs`, which records the turn it was written in, and ESLint refuses `chat.send` with any sender but `'system'` (`no-restricted-syntax` in `eslint.config.mjs`).
- **A new field on a shared record.** A reader that picks fields by hand drops a new one. `tests/message-fields.test.mjs` learns every option of `Store.addMessage` and every field of a stored message, and fails until a new one is shown in a turn's prompt or left out with its reason. The other readers of messages to check are the API (history pages, one message, the inbox), the explanation's excerpt, the lead's carried direct messages, `mu chat`, the IRC line, and what measures a message as a reader shows it, such as the batch budget of a turn, which counts each message with its full context.
- **A new kind of dashboard record, or a record that leaves a list.** `tests/dashboard-stream.test.mjs` folds the stream into a dashboard's state step by step and compares it with a fresh snapshot for every kind in `CHANGE_KINDS`, and it fails when its steps leave a kind empty: give a new kind its steps there. A source's `get` may read a record that its `list` leaves out only when dashboards keep that record (see `Source` in `src/dashboard.mjs`), and a page that keeps records across snapshots says which ones a snapshot replaces (`contextsAfterSnapshot` in `public/model.js`). A record that never changes again is `final`, so that the stream keeps no copy of it for as long as the service runs.
- **Bookkeeping, then judgment.** Record what a run did, its usage, its session and a compaction, before judging its result, so that a failed run still counts. That includes a run whose process fails: the error of `Runner.execute` carries what the run reported (`turn`), and each kind of run records it before it reports the failure. A deadline fails a run where every other failure does (`timeoutMs` of `Runner.execute`), so that no way out of the process skips it, and a compaction is noticed where usage is recorded, not in each kind of run.
- **Times from two clocks.** The page and the service run on different computers, whose clocks can be minutes or years apart. A page compares only times that the service wrote; to tell its own request from an older one, it keeps the service's time of the record it saw when it asked (`after` in `public/message-context.js`).
- **A redraw that replaces controls.** Content that is drawn only when it changed still runs what depends on anything else, such as the position of its anchor, and a redraw that removes the focused control moves the focus to one that stays.

## Git hooks

`npm ci` (or `npm install`) sets `core.hooksPath` to the tracked `.githooks` directory. The `pre-commit` hook runs `npm run check` and then `npm run test:unit`, which need nothing but Node.js and `python3`. The `pre-push` hook refuses a push that would update `main` on any remote: a change reaches `main` only [through a pull request](#merging-into-main). The integration tests, which need Docker, and [the browser check](#the-visual-frame-in-a-real-browser), which needs Google Chrome, run in pull request CI; run them yourself with `npm run test:integration` and `npm run test:browser` when a change touches what they cover. The full macOS unit suite runs after a push to `main`, not in the pull request gate, so macOS-only failures appear after the merge. The setting is in the repository's shared configuration, so it applies to every worktree. `npm ci` writes it only when it is not already `.githooks`, so it also works where Git configuration is read-only, as in a Codex agent's turn.

## Continuous integration

Pull requests into `main`, pushes to `main`, the merge queue and manual starts run `.github/workflows/ci.yml`. Only pushes to `main` run `.github/workflows/ci-macos.yml` with the full macOS unit suite. The pull request gate uses Ubuntu jobs only:

| Job | Runner | Runs |
| --- | --- | --- |
| Type check, lint and format | Ubuntu | `npm run check` |
| Lint workflows | Ubuntu | [actionlint](https://github.com/rhysd/actionlint), with ShellCheck on the `run` scripts |
| Unit and HTTP tests | Ubuntu, Node 26 | `npm run test:unit`; macOS-only tests skip with a reason |
| Integration tests | Ubuntu | `npm run test:integration`, against a throwaway Ergo container |
| Browser check | Ubuntu | `npm run test:browser` in the runner's Google Chrome; screenshots are uploaded when it fails |
| Merge gate | Ubuntu | passes when every other job passed |

The macOS workflow runs `npm run test:unit` with Node 26 after a push to `main`. It covers launchd, Seatbelt and the macOS-specific process and filesystem behavior that Linux skips. This check is not in the pull request gate; a failure appears after merge and does not block the pull request. Branch protection requires only the Ubuntu **Merge gate** check. GitHub's macOS runners have no Docker, so the integration tests run on Linux. The browser check uses Chrome's DevTools protocol and also runs on Ubuntu. The runners have no Codex, so the tests that need an installed Codex skip there.

The actions are pinned to commits, and Dependabot (`.github/dependabot.yml`) proposes new pins every week.

### Merging into main

Every change, an agent's included, reaches `main` through a pull request whose **Merge gate** check passed; the steps are in "Branches and merging" of `AGENTS.md`. The gate covers the Ubuntu unit, integration and browser checks. The full macOS unit suite runs only after a push to `main`, so a failure in a macOS-only test appears after the merge and does not block the pull request. Report such a failure to the lead.

Branch protection on `main` enforces the gate on GitHub: a push of `main`, an administrator's included, is refused unless the Merge gate passed on its commit. It was set by an administrator of the repository with this command, which also restores it:

```sh
gh api -X PUT repos/forketyfork/mu/branches/main/protection --input - <<'EOF'
{
  "required_status_checks": { "strict": true, "contexts": ["Merge gate"] },
  "enforce_admins": true,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

- **Only the Merge gate** is required; no macOS job is required. Jobs in the pull request workflow can be added or renamed without changing protection, and each required job must be in the gate's `needs` list. The macOS workflow runs after merge and is not part of the gate.
- **`strict`** refuses to merge a pull request whose branch is behind `main`, so what merges is what CI tested; `gh pr update-branch` brings the branch up to date and starts the checks again. A merge queue would do this by itself, but GitHub offers it only to repositories of organizations.
- **`enforce_admins`** applies the rules to administrators. Agents act with the owner's credentials, which are an administrator's, so without it the rules would not hold for them.
- **No required review**: Mu's review happens in its chat, and GitHub does not let the author of a pull request approve it.

A job that no runner picked up (its annotation says it was not acquired; GitHub's macOS runners are sometimes short) fails the gate without a test result: rerun the failed jobs. A failed test that the change did not cause is a flake to fix, not to rerun until it passes.

## Add a dashboard theme

Themes live in the `themes` registry in `public/themes.js`. Each theme has a stable `id`, a display `name`, and a complete `tokens` object: the colors, type, radii, shadows, spacing and motion that the dashboard's CSS uses.

1. Copy the `original` theme and change the tokens that express your design. Keep all color values in this file: the component CSS reads only tokens, SVG icons take the text color, and animations read the same motion tokens as the CSS.
2. The reading-settings panel lists every registry entry in a native radio group. It builds each swatch and accessible name from the theme, so adding one needs no HTML, server setting or build step.
3. Run `npm run check` and `npm test`. The theme tests check that the token set is complete, that references resolve, that the settings persist and work with the keyboard, and that text, controls, status badges and transcript output have enough contrast.
4. Look at the workspace, the chat, the dialogs and reading settings in a narrow and a wide window. Tests cannot judge the design. Keep labels and icons next to status colors, so that status does not depend on color alone.

**Mu original** keeps the original appearance, including message numbers at a contrast of 3.75:1. That is a known exception: the other themes meet WCAG AA.

### How the added themes were designed

Tidal Ledger, Citron Observatory and Ember Terminal were each derived from a ten-digit number, a *seed*. Each digit, counted from the left, sets one design parameter; the layout and icon shapes are the same in all themes.

| Digit | Sets |
| --- | --- |
| 1 | The base: `2` is light paper at hue 42°, `3` a dark blue at 222°, `7` a dark warm surface at 22°. Even digits give light surfaces. |
| 2 | The accent hue: digit × 36°. It also gives the first word of the name: `5` Tidal, `2` Citron, `0` Ember. |
| 3 | The color intensity (chroma): 0.35 + digit × 0.03. It also gives the second word: `3` Ledger, `0` Observatory, `2` Terminal. It tunes the status colors too: blue for idle, green for working, amber for blocked, violet for done, grey for stopped, rose for error. |
| 4 | The typeface: digit modulo 3, where 0 is sans-serif, 1 monospace and 2 serif. The type size scales by 1 + (digit − 5) × 0.005. |
| 5 | Corner rounding: 0–3 give 0.2 times the base radii, 4–6 give 1.25 times, 7–9 give 2.5 times. The favicon's radius is digit × 2. |
| 6 | Font weight: increased by digit × 5, at most 800. |
| 7 | A second hue: the accent + 90° + digit × 9°. |
| 8 | Spacing: a grid of 24 + digit × 2 px; spacing accents scale by 0.9 + digit × 0.02. |
| 9 | Animation speed: durations scale by 0.5 + digit × 0.1. |
| 10 | Shadow depth: an offset of digit px with three times that blur; the glow of a working agent uses the same depth. |

The seeds:

- `2533678612` is **Tidal Ledger**: pale paper, cyan ink, sans-serif type, soft corners, a 36 px grid, quick motion and shallow shadows.
- `3205321552` is **Citron Observatory**: midnight blue with citron and teal accents, serif type, square corners and measured motion.
- `7024703569` is **Ember Terminal**: dark warm surfaces with ember and green accents, monospace type, round corners and deep shadows.

Each theme has separate color roles for text, inverse text, surfaces, fills, edges and translucent accents, and the luminance of each role is constrained so that the generated colors stay legible.
