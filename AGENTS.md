# AGENTS.md — Repository engineering instructions

## Project and source of truth

This is a take-home Reliable Webhook Processor assessment. Correctness, concurrency, duplicate protection, retries, recovery and understandable engineering trade-offs matter more than feature count.

Before implementing a phase, read the assessment PDF, `design.md`, `README.md`, and the relevant code, tests, and package scripts. The assessment defines submission requirements. The design records the approved approach, and this file records engineering conventions. Report conflicts and resolve material design questions before implementing the affected behavior. Keep the README aligned with the current implementation.

## Workflow

- Inspect the working tree (`git status` and relevant diffs) before edits. Preserve existing user changes and working Phase 1 infrastructure.
- Implement only the requested phase. For a nontrivial task, identify the requirements, touched components, failure cases and verification plan before editing.
- Keep the project runnable with small, coherent changes. Extend the current modules when they support the requested behavior. Discuss material changes to the stack, public contract, schema strategy, or concurrency mechanism.
- Add meaningful tests for new behavior and regressions. Run focused tests and the relevant broader checks.
- Update `design.md` when an approved design changes. Update `README.md` as capabilities are implemented and verified.
- Commit, push, publish, or delete data only when the user explicitly requests it.

## Code conventions

- Use strict TypeScript for application code, tests, and any executable project scripts. Use `unknown` and narrow external values. Avoid `any`, unsafe casts, or error-suppression directives that bypass type safety. The current configuration uses `skipLibCheck` for dependency declarations.
- Use existing NestJS dependency injection, feature modules, and configuration and database lifecycles. Keep worker orchestration and domain processing in their respective modules or services.
- Prefer focused functions and straightforward names. Avoid generic repository frameworks, abstract factories, speculative interfaces, unnecessary dependencies and premature optimization.
- Use camelCase TypeScript names, snake_case SQL, and the existing file naming, formatting, and lint conventions. Use comments to explain concurrency and failure handling where the reason would otherwise be unclear.
- Preserve original accepted payload fields. Validate boundary inputs and environment settings; do not trust external JSON or SQL identifiers.
- Use parameterized queries and explicit transaction boundaries. Use Drizzle for typed schema and normal queries and a checked-out `pg` client for session ownership.
- No Redis/BullMQ, authentication, cloud setup, CI/CD, notifications or unrelated features. Keep Next.js UI simple and operational.

## Reliability rules for webhook features

- For valid payloads, acknowledge after atomic insert-or-ignore commits. For invalid remaining fields with a valid exact event ID, acknowledge only if the database read finds a committed event. Duplicate delivery leaves all fields unchanged. Preserve the complete accepted JSON with endpoint-specific validation and keep the global Nest validation behavior for unrelated endpoints.
- Follow the session advisory lock protocol in `design.md`. Alternate bounded due-work and recovery scans, advance past locked candidates, and wrap both cursors. Keep one checked-out owning connection, take the lock once, and recheck eligibility under row lock.
- Claim, counter increments, and running attempt creation commit together. Keep slow processing outside SQL transactions while retaining ownership. On session loss or an uncertain lock, SQL outcome, or unlock, cancel stale work and destroy the client. Finalize only on the original owning session. Stop claims and await client cleanup before closing the pool at shutdown.
- Commit the business row, successful attempt, and completed event together. Require one affected row for expected transitions. Surface a business-row conflict on an unfinished event as an invariant violation. Keep the unique event and attempt keys and the mandatory partial unique index for running attempts.
- Success and ordinary failure keep the reserved cycle slot charged. Recover abandonment by marking the expected running attempt abandoned and refunding exactly one slot in the same transaction. Preserve the lifetime count and compute recovery backoff from the pre-refund count. `fail_then_succeed:N` uses the lifetime attempt number.
- Manual retry requires `expectedAttemptCount`. Reset the cycle only when the persisted event is failed and the lifetime count matches. Preserve the original payload, maximum budget, lifetime count, and history.
- Recover uncertain transaction outcomes from committed state. Document the limits of recovery for hung sessions and execution overlap during partitions.

## Database and configuration

- When domain migrations are introduced, version the SQL with Drizzle Kit and run it through the planned one-shot migration service before the API and workers start.
- Keep config validated, defaults documented, and `.env.example` synchronized. Never commit real `.env` files, credentials, tokens or customer data.
- Use UTC-aware database timestamps and database time for scheduling. Preserve persisted retry budgets. Log worker, event, and attempt identifiers with useful error reasons. Keep full payloads and secrets out of logs.
- Never drop, truncate or reset development databases or Docker volumes without explicit permission. Tests must use isolated DB configuration and guard destructive actions.

## Testing and verification

- Mocking alone cannot prove concurrency or transaction correctness. Use a real PostgreSQL instance and independent connections/worker processes for integration tests.
- Test the scenarios in the `design.md` acceptance matrix as the relevant features are implemented. The final submission needs at least two meaningful tests, including one for concurrency, duplicate processing, retries, or crash recovery.
- Use deterministic fixtures, unique IDs, bounded waits, cleanup and explicit assertions on persisted rows and history. Verify no extra attempts after terminal state. Do not use arbitrary sleeps as the only synchronization mechanism.
- Use the actual existing npm scripts. On Windows PowerShell prefer `npm.cmd` if execution policy requires it. Run compilation/type checking, lint, formatting, tests, Compose config and live verification as relevant. If a command cannot run, report why and what remains unverified.
- Preserve the current Compose startup path. Before submission, verify that plain `docker compose up` from a clean clone starts PostgreSQL, the API, the Next.js frontend, and at least two distinct workers with migrations applied before dependent services. Provide sample commands, seed data, or scripts for the assessment scenarios.
- Follow the submission checklist in `design.md`, including the GitHub repository link and README coverage. Claim the stretch burst only after actually submitting 500 events concurrently.
- Do not add production fault-injection routes merely for tests. Use controlled test-only synchronization or real container/session termination.

## Definition of done and handoff

A phase is complete only when its acceptance criteria are satisfied and verification is reported accurately. Report:

1. What changed and why, including relevant design decisions.
2. Files/modules modified and contracts introduced.
3. Tests and commands actually executed, with results.
4. Known limitations, blockers, and unverified behavior, with observations identified separately from assumptions.
5. Exact reproduction commands where they apply.

Do not claim tests passed without running them. Do not update documentation to say a future feature works. Do not conceal failing tests, use fake success data, or fabricate performance measurements. Prioritize a solution the developer can explain in an interview.

## Design Document Governance

design.md is the approved system design and implementation
specification.

- Do not modify design.md during routine implementation.
- Do not use design.md to track implementation progress.
- If implementation reveals a design flaw, report the issue,
  explain its impact, and propose a solution.
- Architectural changes require explicit approval before
  modifying the design or implementing the change.
- Update README.md when implemented functionality, setup
  instructions, API contracts or known limitations change.
- Use TASKS.md to identify completed and remaining work.
- Mark tasks as complete only after implementation and
  relevant verification.
- Record actual verification results in TASKS.md.
- Never mark unimplemented or unverified functionality
  as complete.