# pi-happy

Rules that are easy to break and that no single test guards. What the
extension does, its modules and design: README.md.

- Nothing Happy-related may block or crash pi: every event handler goes through
  `registerSafeHandler` (try/catch, failure counter), and network work in
  handlers is time-bounded (`session-shutdown.ts`).
- Dormant until enabled (`--happy`, `PI_HAPPY=1`, `/happy-connect`): it is
  installed globally and loads in every pi session, so nothing may touch the
  network, the footer or notifications before `runtime.enabled`.
- Never capture `pi` or `ctx` in a closure that outlives an event: pi re-runs the
  factory on `/new`, `/resume`, `/fork` and reload and invalidates the old ones.
  State lives on the process-wide runtime
  (`globalThis[Symbol.for('pi-happy.process-runtime')]`); resolve `pi`/`ctx`
  through `PiHappyLiveRefs` at call time.
- Log only through `vendor/logger.ts` (a file, only with `PI_HAPPY_DEBUG`): never
  the console, which pi's TUI owns, and never an error object, which can carry
  the bearer token.
- Terminal prompts go out as a session envelope with role `user`, never the
  legacy `{role:'user'}` body: the server echoes our own posts, and that body
  would come back into pi as a phone message.
- The native Android app parses session metadata and usage strictly: one
  malformed or `null` optional field drops all of the metadata (or the
  envelope). Omit fields instead of nulling them; send integers where integers
  are expected.
- Tests: `pnpm --filter pi-happy run test`. `tests/setup.ts` opts every test in
  with `PI_HAPPY=1`.
