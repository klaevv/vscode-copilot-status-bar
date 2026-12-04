# Copilot Status Bar glossary

The words this repository uses for what the extension shows and how it is built. Docs, comments, and user-facing text use the canonical term; code identifiers follow when their file is next edited.

## Quota

**Premium request**:
The unit GitHub counts Copilot chat and agent use in, against a monthly allowance.
_Avoid_: credit, call

**Quota**:
The premium-request allowance for the current period, as GitHub reports it.
_Avoid_: usage (for the whole), entitlement, limit

**Used / remaining**:
The two sides of the quota, as percentages; display mode picks which one the status bar shows.
_Avoid_: consumed, left

**Plan**:
The Copilot subscription the quota belongs to, such as Pro or Business.
_Avoid_: tier, SKU

**Reset**:
The moment the quota period ends and used returns to zero.
_Avoid_: renewal, rollover

**Overage**:
Premium requests billed beyond the quota, when the plan allows them.
_Avoid_: excess, extra usage

**Snapshot**:
The quota as one refresh read it, with the time it was read. Everything shown about the quota comes from the last snapshot.
_Avoid_: quota data, response, cache

**Refresh**:
Fetching a new snapshot from GitHub.
_Avoid_: fetch, poll, sync

**Countdown tick**:
Re-rendering the time until reset from the snapshot and the clock, without a refresh.
_Avoid_: refresh (for the countdown)

**Stale**:
Showing the last snapshot after a later refresh failed.
_Avoid_: cached, outdated

**Unavailable**:
No refresh has succeeded since the extension started, and the user is signed in.
_Avoid_: error state, offline

**Signed out**:
No GitHub session is available to refresh with.
_Avoid_: unauthenticated, logged out

## Context usage

**Context usage**:
How many tokens the latest reply had in context, shown beside the quota. Experimental and opt-in.
_Avoid_: context tokens, context window, token usage

**Reply**:
One model response; its context size is the figure context usage shows.
_Avoid_: turn, message, call

**Session log**:
A file in which an AI tool records one chat session, named by its source: a VS Code chat session log, a Codex session log.
_Avoid_: chat log, session file, transcript

**Source**:
One tool's session logs: where they are kept, how they are matched to a window, and how they are parsed.
_Avoid_: provider, tool (for the location)

**Session root**:
The directory under which one source keeps its session logs; nothing outside it is read.
_Avoid_: session directory, log folder

**Poll**:
One cycle of checking session logs for a newer reply.
_Avoid_: refresh, scan

## Architecture

**Pure core**:
Modules that compute from data handed in and do no I/O: no editor, disk, or network, and the current time only as a default a caller can override.
_Avoid_: domain layer, utils

**Shell**:
Modules that wire the pure core to VS Code, the disk, the network, and timers.
_Avoid_: adapter, glue

**Egress**:
A path by which data leaves the extension's process. There is one: the refresh.
_Avoid_: outbound call

**Invariant**:
A rule that no tradeoff overrides; changing one is a boundary change.
_Avoid_: guideline, best practice

**Boundary change**:
A change that widens what the extension reaches, stores, or runs, or who can change how it is built and released. It needs the maintainer's agreement first.
_Avoid_: breaking change, risky change

**Untrusted**:
Input not yet validated by the code that owns it: GitHub responses, settings, workspace content, and session logs.
_Avoid_: external, user input

**Tripwire**:
A check that catches a regression, not a target to aim for, such as a size ceiling or a coverage floor.
_Avoid_: budget, goal
