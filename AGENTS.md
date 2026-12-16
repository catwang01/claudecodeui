# Agent instructions

- Read [docs/agent-testing.md](docs/agent-testing.md) before testing or starting a preview.
- Check `git worktree list` and `git status --short` first. Use an approved non-main
  worktree; preserve unrelated changes and existing services.
- Use the Node.js major version in `.nvmrc`. Do not rebuild native dependencies
  merely because the shell selected a different Node version.
- Set an isolated `DATABASE_PATH` and create the empty file before importing server
  modules in tests. Otherwise legacy database migration can copy existing data.
- For agent-launched previews, remove an unintended inherited `COPILOT_CLI_PATH`
  so the SDK uses its compatible bundled runtime. Keep deliberate custom-runtime
  settings only after checking protocol compatibility.
- Use unused ports, disable the preview scheduler with `SCHEDULED_TASKS_ENABLED=0`,
  and do not start a second PII proxy on an occupied port.
- A reachable page does not prove Copilot works: verify SDK startup, authentication
  and empty-session creation separately from an authorized real model request.
- Report testing, commits, local merges, remote pushes and running-service updates
  as separate outcomes.
