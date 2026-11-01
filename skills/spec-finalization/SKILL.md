---
name: spec-finalization
description: Consolidate a discussion into an implementation-ready specification. Use when the owner asks to finalize, clean up, or produce the deliverable from approved decisions: PRD, feature spec, system design, data model, API design, implementation plan, acceptance criteria or decision records.
metadata:
  author: assembly-line
  version: "1.0"
---
# Specification finalization

Goal: a consistent document an engineer could implement from, grounded in approved decisions.

## Steps
1. Gather inputs: approved knowledge (list_knowledge status=approved), the current document (read_document), and the latest wrap-up synthesis if any (search_history).
2. Identify gaps and contradictions between them. List them before writing; anything unresolved goes to **Open questions**, not into the spec as if decided.
3. Structure the document with stable headings (keep existing headings so section edits stay targeted):
   - Overview & goals · Non-goals
   - Users & key journeys
   - Requirements (functional, numbered) · Non-functional requirements
   - Design (architecture, data model, interfaces)
   - Decisions (each linking its knowledge item id) · Rejected alternatives
   - Acceptance criteria (testable, Given/When/Then where useful)
   - Implementation plan (milestones, risks, what to prototype first)
   - Open questions
4. Apply changes section by section. If you are the document's writer (the room's lead), use edit_document (create_document only when the room has no document yet); otherwise use propose_edit and let the writer decide.
5. Mark clearly which content is based on approved decisions and which is a draft proposal awaiting the owner.

## Rules
- Never present an unapproved proposal as a decision.
- Prefer precise, testable language over adjectives ("p95 < 300 ms" not "fast").
- Keep it as short as it can be while still being implementable.
