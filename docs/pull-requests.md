# Understand a pull request

Choose the lens beside a GitHub pull request link in chat or a task. The link itself opens GitHub. Or open **Pull requests** on the rail, paste a link and choose **Import**. Both layouts share the list, with the most recently opened change first.

Mu uses the GitHub CLI on the machine running the service. Install `gh` on the service PATH and run `gh auth status --hostname github.com` as the service user. Sign in with `gh auth login` if needed. Private repositories use that account's access. Only github.com links are supported.

## Read the diff

Filter the file list by path and select a file to jump to it. The left gutter shows old lines and the right gutter shows new lines. Select a file heading to collapse its changes. Large changes open with the files collapsed. Binary files show their status. The guide and the full diff highlight code by file name. Unsupported languages appear as plain text. Backgrounds and gutter signs identify added and removed lines. Invisible characters in code appear as bracketed Unicode numbers.

The page shows a saved revision. **Refresh** checks GitHub for updates. Use the revision selector to return to an older diff and its analyses. If GitHub refuses a large diff, the revision moves during import, or the change counts disagree, Mu reports the failure and retains the saved revision. Each GitHub response must fit in 8 MiB, and a diff can contain up to 3,000 files and 50,000 hunk lines.

## Follow the analysis

**Analyze** opens the worker settings. Choose an installed, signed-in harness. The model picker lists worker configuration and models Mu has seen for that harness. It also queries `codex debug models` or `pi --list-models` where applicable. The list does not verify account access. Codex and Claude Code offer **CLI default** first. On macOS, pi needs a `provider/model-id` and a configured local provider. Its lookup runs without extensions, so a custom provider may be absent. Choose **Enter model ID…** for an unlisted model. See [Harnesses](harnesses.md).

**Consider the source before starting.** The selected model receives PR content. Claude Code runs without a sandbox and should only handle trusted changes. Codex and pi can read local files outside protected paths. Codex has open network access. Pi restricts network access to configured loopback ports. A malicious change can try to instruct a model. See [Security](security.md#pull-request-analysis).

Choose **Start analysis**. The **Guide** shows when the diff is ready, how many distinct files the worker has requested and the latest new file it read. You can browse **Full diff** while you wait. The first explanation replaces this status. It shows what changes, highlights items **Worth checking**, and places the relevant lines below each explanation. Choose a topic’s step to scroll to it. An **Inference** goes beyond what the diff proves. A **Finding** is a specific problem the worker noticed.

Each topic of the guide has its own collapsed **Tests** and **Documentation**. They explain the test and documentation changes that belong to that part of the change, and show the excerpts. Choose **Show** to read them; **Hide** closes them. A topic that changes no tests or documentation has no such section. An older saved analysis shows the excerpts without an explanation. Test and documentation changes that fit no topic, and any hunk the worker did not cite, are folded the same way under **Also changed**, together with extra explanations and files outside the walkthrough. **Full file diff** takes you to the cited lines in context. **Full diff** shows every file. Choose **Guide** to return to your place. Choose **Show** on **Additional evidence** for further implementation ranges of a step.

While a run works, the button is disabled and shows a spinner, and the tab bar and the guide's waiting panel carry the same calm sweeping band as the note of a writing agent (a still tint with reduced motion). A reload while the run works shows the same state.

**Analyze again** starts a separate run with its own chat. Use the run selector to revisit one. If a worker ends early, the page keeps the partial guide. Resume a failed worker from its workspace card.

## Explore the change

The views beside **Guide** use the same saved revision. **Context** comes first and is where an analysis opens. It explains the change for someone who has never seen the project: the background, a short list of terms and, where it helps, a small diagram of the parts involved. It explains and does not judge; the other views assess the change. An analysis saved before this view existed opens on **Guide**. Follow a link under **In the guide** to see the code behind an explanation, or choose **Ask about this** to question the worker about that item.

- **Context** gives the background and terms you need before reading the guide. Choose **Play** on its diagram to see the situation before and after.
- **Architecture** shows where a responsibility or data flow changes. Choose **Play** to trace it, use the arrows to step through, or choose a numbered caption. If the worker finds no architectural change, it explains why.
- In **Scenarios**, compare the same situation before and after the change. For example, if you type a draft and reload the page, what text comes back?
- In **Checks**, see what to try, what to expect and why it matters. **Test in diff** opens the cited lines. The worker does not run tests. A check without a citation may still have a test elsewhere.

The worker can draw a Mermaid diagram in the text of any view: the context, a step of the guide, a scenario, a check, or the note of a topic's tests and documentation. It most often draws one in **Architecture**, such as the flow before and after the change, with a legend for the colors. A diagram appears among the sentences, in a frame of its own that is as tall as the picture. If Mermaid cannot read a diagram, the frame shows the reason and the diagram's source in its place, and the rest of the view is unaffected. Links, images, HTML and scripts do not work in a diagram: the worker's step is refused when it names them, and the frame removes any link or image that still reaches the picture. A picture taller than 1200 pixels scrolls inside its frame.

Each view fills in as the worker publishes it; the worker starts with **Context**. If a saved analysis lacks a view, ask the worker to add it or choose **Analyze again**.

## Ask a question

Use **Ask about PR** for the whole change or ask about a summary, topic or individual step. Select a line number in either view or a hunk heading in the full diff. Shift-click a second number on the same side of the same hunk to select a range. **Ask about selection** shows the excerpt. The message carries its address so that the worker can look it up in the same revision.

The reply appears in the drawer. **Open chat** shows the full conversation. The worker can extend the guide or correct an earlier explanation. Quiet analysis chats appear with archived work and remain available from the PR.

Mu stores imports, including private diffs, analysis steps and conversations in its local database until you remove that data. A worker starts in a fresh directory under the sibling of the Mu home with the suffix `-workspaces`. Keep it for follow-up turns.
