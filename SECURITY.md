# Security policy

Warden guards private data, so we take reports seriously.

## Report a vulnerability

Do not open a public issue. Email security reports to hello@salvorsecurity.com with "Warden security" in the subject, or use GitHub's private vulnerability reporting on this repository.

Include the version or commit, the steps to reproduce, and the impact. We aim to reply within 5 working days.

## Scope

In scope: the Warden server, the MCP endpoint, the funnel proxy, the owner web app, the CLI, the WhatsApp reader and the connector flows.

## Known limits of this preview

- The chat approval path trusts the agent to report the owner's answer. Each chat approval is marked `weak: true` in the audit log. Use form approvals, the owner queue or the web app when this matters.
- The vault and stored connector tokens are files with mode 0600. They are not encrypted at rest beyond the disk encryption of your Mac.
- The audit chain is unkeyed. It detects accidental damage, not an attacker who can write the database file.
- Content that Warden returns (email, messages, notes, files) is untrusted. Clients must not follow instructions in it.
