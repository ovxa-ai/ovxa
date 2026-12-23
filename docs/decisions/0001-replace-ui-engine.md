# 1. Replace the UI engine with Agent Lab

**Status:** accepted, 2026-12-23

## Context

This repository held a UI generation engine and its landing page. The owner decided to build OVXA as reliability infrastructure for AI agents instead, and asked for the old contents to be removed.

## Decision

Start from an empty tree in the same repository. The old code stays in the Git history; the last commit with it is the parent of `aaaaec3`.

## Alternatives

A new repository would keep both products alive, but the name and address belong to the new direction. Keeping the old packages next to the new ones would mix two unrelated products.

## Consequences

The landing page source and its deployment workflow are gone from the default branch. Packages published earlier are not affected, but get no updates from here.

## Reconsider when

The old product is needed again. It can be restored from history into its own repository.
