# 6. Deterministic reference agents first

**Status:** accepted, 2026-12-23

## Context

The lab needs agents that succeed and fail in known ways, on any machine and without a paid key. The specification forbids claiming support for agents that were not integrated and tested.

## Decision

Ship two deterministic agents. Reference Traveler reads the page before acting; version 0.9.0 has deliberate defects that 1.0.0 fixes. Form Filler submits forms and assumes success. Both act through the same recorded tools that a model-driven agent will use.

## Alternatives

Starting with a hosted model would show real behavior, but costs money, varies between runs, and could not tell a defect in the lab from a defect in the agent.

## Consequences

The demo is reproducible, and every kind of finding is exercised by a real browser session. The results say nothing about any commercial agent.

## Reconsider when

The first model-driven agent is integrated. The reference agents stay as a control.
