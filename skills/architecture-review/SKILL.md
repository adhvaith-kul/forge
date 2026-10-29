---
name: architecture-review
description: Review a proposed design or specification for feasibility, hidden complexity, data model soundness, security, performance, scalability and operability. Use when asked to review, critique or stress-test a technical proposal or spec.
metadata:
  author: founders-office
  version: "1.0"
---
# Architecture review

Goal: find what will hurt during implementation or operation, while it is still cheap to change.

## Before reviewing
- Read the current document (read_document) and the approved decisions/constraints (list_knowledge status=approved).
- If a repository is connected, check the relevant code before claiming compatibility or incompatibility, and cite paths with the commit SHA.

## Review checklist (skip what doesn't apply; don't pad)
1. **Requirements fit:** does the design satisfy the stated requirements and success criteria? Anything missing or gold-plated?
2. **Data model:** entities, ownership, identity, lifecycle, versioning/history, migrations, consistency boundaries, deletion and retention.
3. **Interfaces:** API shapes, contracts between components, error handling, idempotency, backwards compatibility.
4. **Hidden complexity:** concurrency, ordering, partial failure, retries, caching/invalidation, time zones, i18n, offline.
5. **Security & privacy:** authn/z, tenant isolation, secrets, PII, injection surfaces, audit.
6. **Performance & scale:** hot paths, N+1s, data growth, worst-case inputs; give rough numbers where possible.
7. **Operability:** observability, deploy/rollback, migrations, cost.
8. **Build plan risk:** what to prototype first to retire the biggest unknown.

## Output format
- Start with a 2–3 line verdict.
- Then findings ordered by severity: **Blocker / Major / Minor**, each with *why it matters*, *evidence*, and *a concrete fix or alternative*.
- Put questions to other participants as direct @mentions, one clear question each.
- Propose precise section edits with propose_document_edit for agreed fixes; don't rewrite whole documents.
