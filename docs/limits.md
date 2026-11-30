# Known limits

- Module servers are QuickJS VMs in the main process, not separate worker isolates. They have no outbound network and no timers or alarms.
- Airlocks run in-process and use shared service-account keys (a token in `outpost.config.json`, or a connection's key) rather than per-user OAuth sign-in.
- Realtime collaboration is method calls plus broadcasts, not CRDT/OT text editing.
- Single process: storage has one owner, so there's no horizontal scaling.
- Live previews are agent-written code. As an iframe on a published port, or on `<slug>.<preview.baseDomain>`, they are checked against workspace membership — but the dev server itself has whatever the container has, and a framework's own dev-only endpoints are reachable to whoever passes that check.
- Missions are their own repository and preview: what a team builds is not packaged as a module, and a mission's `docs/` live in git rather than in the Files store, so they can't be embedded in a chat or exported with Transfer.
- The assistant can answer a team's questions and message it, but never approve a document gate — that stays a human decision on the mission page.
- A document review settles its items one by one, but the decision is still one gate on one file: git has no half-approval, so approving the requirements approves `docs/requirements.md` as it stands on `main`.
- A mission's goal is fixed once the team is briefed on it: rename the mission freely, but a different goal is a different mission (archive the old one, start a new one).
