# AGENTS.md

## Terminal UI previews

When a terminal recording would help review a CLI presentation change, follow
`skills/record-terminal.md` to generate one locally on demand. Recording is not
a required CI check or a requirement for every pull request.

## Repository purpose

This repository contains the `create-spatius-app` project generator. The first
template is intentionally opinionated: React, Cloudflare Workers, LiveKit
Agents, LiveKit Inference, and the Spatius avatar integration.

## README guidelines

Keep the root `README.md` minimal and written for humans landing on GitHub.
It is part of user onboarding: prioritize quick-start commands, essential
prerequisites, and brief instructions for using the starter CLI.

Do not add maintainer-only details, repository development instructions,
implementation internals, or long reference material. Put contributor guidance
in `CONTRIBUTING.md`, coding-agent workflows in `skills/`, and application
details in the generated project's documentation.

## Starter regression checks

- Exercise generated projects through the public CLI. For npm lock changes,
  verify npm 10 is rejected before project creation both through npx and direct
  CLI invocation; prefer the selected executable over inherited launcher metadata,
  and verify other package managers and templates remain usable. Run clean-install validation
  with supported npm versions, and inspect overridden dependency versions; an
  install that restores vulnerable versions is not a fix. When changing toolchain
  requirements, align every CI matrix and publishing job, including older Node
  versions whose bundled npm may fall outside the supported range.
- Model AvatarView readiness as an asynchronous event in tests. Verify attach
  ordering, cancellation before and during readiness, timeout cleanup, and late
  callbacks after disposal.
- Verify development options through `npm run dev -- ...`, including values with
  spaces. Assert the frontend receives them literally and the agent does not.
