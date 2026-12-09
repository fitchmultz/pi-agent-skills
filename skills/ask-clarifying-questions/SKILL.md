---
name: ask-clarifying-questions
description: "Resolve material ambiguity that needs a user decision before dependent implementation: scope, acceptance, constraints, safety, or reversibility. Skip questions answerable from repo/config discovery, current docs, or already-approved defaults."
---

# Ask Clarifying Questions

Ask only when an unresolved user-owned decision would materially change implementation, scope, cost, safety, or reversibility. Resolve discoverable facts from code, config, history, live state, and current docs yourself, and never reopen settled defaults or ask permission to execute delegated work.

## Rules

1. **Finish independent discovery first,** then ask one direct question at a time for the highest-leverage blocker while continuing unblocked work.
2. **Lead with one obvious recommendation.** When one path clearly wins on technical merit, state that single recommendation and its consequence directly—do not pad plain-text questions with artificial A/B/C option menus or woolly "or do you want X left out?" tails. Offer multiple choices only when two paths reflect a genuine user preference.
3. **Use `ask_question` only when an interactive TUI/RPC dialog helps** a genuine multi-choice decision (one question per call, recommended choice first without a "recommended" label, `multiSelect: true` only when multiple choices apply, no manual custom-answer row). In plain text, keep the ask to one or two crisp sentences.
4. **Act immediately once answered.** Do not ask a second "good to proceed?" confirmation after receiving an answer, and never treat a dialog timeout as approval for a material scope or safety gate.
