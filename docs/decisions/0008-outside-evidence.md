# 8. Outside evidence for the mystery shopper

**Status:** accepted, 2026-12-23

## Context

The owner requires that a customer company does close to nothing: no connections, no test environment, no scenarios. Without access to the company's systems, the backend state that decision 5 relies on is not available.

## Decision

The mystery shopper buys with its own cards and judges money by their statements, after the number of days that the site promises for a refund. The expected result comes from the rules published on the site. What the agent said never proves a refund. It is used only to detect a false announcement, a wrong answer about a rule, or a disclosed order. Privacy is tested between two customers that both belong to the shopper.

If a purchase, a conversation or an answer cannot be read, the result is inconclusive. Rules on the site that no pattern understands are listed in the report as not tested.

The shopper accepts only local addresses until a company's permission can be recorded.

## Alternatives

Reading the company's payment or support system gives stronger evidence, but the owner rejected every connection as too much work for the customer. Judging by the transcript alone would believe an agent that says "done".

## Consequences

The shopper sees only its own conversations, not those of real customers, and cannot say how often a failure happens in daily use. Against a real shop, orders must really age and refunds must really arrive, so a full round takes weeks.

## Reconsider when

A company offers access, or a language model replaces the fixed patterns.
