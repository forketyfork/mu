# Understand a pull request

Choose the lens beside a GitHub pull request link in chat or a task. The link itself opens GitHub. Or open **Pull requests** on the rail, paste a link and choose **Import**. Both layouts share the list, with the most recently opened change first.

Mu uses the GitHub CLI on the machine running the service. Install `gh` on the service PATH and run `gh auth status --hostname github.com` as the service user. Sign in with `gh auth login` if needed. Private repositories use that account's access. Only github.com links are supported.

## Read the diff

Filter the file list by path and select a file to jump to it. The left gutter shows old lines and the right gutter shows new lines. Select a file heading to collapse its changes. Large changes open with the files collapsed. Binary files show their status. Invisible characters in code appear as bracketed Unicode numbers.

The page shows a saved revision. **Refresh** checks GitHub for updates. Use the revision selector to return to an older diff and its analyses. If GitHub refuses a large diff, the revision moves during import, or the change counts disagree, Mu reports the failure and retains the saved revision. Each GitHub response must fit in 8 MiB, and a diff can contain up to 3,000 files and 50,000 hunk lines.

## Follow the analysis

**Analyze** opens the worker settings. Choose an installed, signed-in sandboxed CLI and a model. Codex can use its configured model. On macOS, pi needs an explicit model and network access through a configured local provider. See [Harnesses](harnesses.md).

**Consider the source before starting.** The selected model receives PR content. Both workers can read local files outside protected paths. Codex has open network access. Pi restricts network access to configured loopback ports. A malicious change can try to instruct a model. See [Security](security.md#pull-request-analysis).

Choose **Start analysis**. Watch files light up as the worker requests them. The **Story** shows the effect of the change, the before and after, and routes through the code. Choose a route and select a verb to see the claim and its evidence. Numbers in the gutter link the route to the code. A risk label describes what deserves care. **Findings** are specific problems the worker noticed. The worker sees only the saved diff. Files read and hunks cited measure activity, not correctness.

Drag the timeline to revisit a step. **Live** catches up. Reduced motion shows changes immediately. Switch to **Files** at any point. **Analyze again** starts a separate run with its own chat. Use the run selector to revisit one. If a worker ends early, the page keeps the partial story. Resume a failed worker from its workspace card.

## Ask a question

Use **Ask** for the whole change or the question action on any claim, finding, route or overview. In the diff, select a hunk heading or a line number. Shift-click a second number on the same side of the same hunk to select a range. **Ask about selection** shows the excerpt. The message carries its address so that the worker can look it up in the same revision.

The reply appears in the drawer. **Open chat** shows the full conversation. The worker can extend the story or correct an earlier claim. The timeline keeps the original. Quiet analysis chats appear with archived work and remain available from the PR.

Mu stores imports, including private diffs, analysis steps and conversations in its local database until you remove that data. A worker starts in a fresh directory under the sibling of the Mu home with the suffix `-workspaces`. Keep it for follow-up turns.
