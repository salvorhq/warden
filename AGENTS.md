# Warden UI design principles

The approved [Warden UI Design Principles](https://review.withmarkup.com/d/qJL7HWcuGqDFtG9cv4fIi) are the standing design spec for all Warden web and iOS UI work.
Every coding agent, including Claude Code and Codex, must read and follow them before they propose or ship UI changes.
If a screen breaks a rule, fix the layout. Do not ship a workaround.

- Use one gold primary button per view. Keep secondary actions quiet.
- Put explanations in a popover behind an `[i]` info icon. Do not leave helper paragraphs in view.
- Keep table rows the same height. Align columns across all states. Never stack controls or put warnings in rows.
- Put secondary and destructive row actions in a `...` menu. Show warnings in the confirmation modal.
- Use a quiet **Connect** button. Omit the **Not connected** badge next to it.
- Show the account details on line 2 under the name.
- On Rules and Integrations, show connected items first, then unconnected items. Put items unavailable on this platform last, without actions.
- Use one canonical screen per area. Match its title to the sidebar label. Put **Sign out** in Settings only.
- Align each page title and the Warden logo in the sidebar on the same horizontal baseline.
- At desktop width, keep all filter controls, including **More filters**, on one horizontal row.
- Put segmented toggles in the header row. On Activity, this includes **Grouped** / **Every entry**.
- Skip intermediate pages. Start OAuth directly or show a compact modal that matches **+ Add agent**. For direct OAuth, explain the read-only scope in an `[i]` popover on the row.
- Confirm destructive actions in a modal. Never use browser `alert()` or `confirm()`.
- Give empty states the same visual weight across views. Match the Dashboard empty state to the Approvals empty state. Omit filler footers under empty queues.
- Use plain words and AM/PM times. Never use em dashes or en dashes.

For every Warden design task, Claude Code and Codex must each create an independent design in a separate worktree.
The owner can then compare the designs side by side.

Attach screenshots of the live UI with populated rows to every UI PR.
Show both connected and unconnected rows.
Attach these screenshots before you ask the owner to approve a UI change or a deployment.
Check each screenshot against the principles.
Check that every table screenshot shows at least one row of each type.

- A connected account with several services, such as Gmail
- A single connected account, such as Granola
- An unconnected item
- An item unavailable on this platform
