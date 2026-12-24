# Code patterns

Trace callers, realistic failures, and observable effects. Preserve intended capabilities and verified contracts, including error paths. A documented service quota justifies a limit. An arbitrary cap that cuts off supported results does not. Check public APIs and supported callers before removing unrequested flags, dead exports, or compatibility shims.

## TypeScript

- **Where did the type get lost?** If a typed value passes through `unknown` just to regain its type, use the original value. Fix the producer when it's in scope. In a diff-only pass, leave off-hunk code alone. If no equivalent local fix compiles, keep the assertion and report why. An assertion needs real evidence, not a boilerplate comment.
- **What proves the type?** `as unknown as T`, `as any`, and a postfix `!` can hide missing evidence. For a literal you control, try `const options = { mode: 'fast' } satisfies Options`. This checks compatibility without casting the expression to `Options`. For external data, follow the existing parser or narrow at runtime. `satisfies` cannot validate JSON. Adding a new rejection path changes behavior.
- **Can the compiler narrow it?** In TypeScript 5.5+, `values.filter(x => x !== undefined)` can [infer a type predicate](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-5.html#inferred-type-predicates). Drop an equivalent manual predicate or result cast if the project type-checks. Don't substitute `filter(Boolean)` when `0`, `false`, or `''` are valid.
- **Can it actually be absent?** `user?.name ?? ''` can become `user.name` if the producer guarantees both the object and its string field. Check optional fields, indexed reads, lookups, and unvalidated payloads before touching a fallback. An array type alone doesn't prove an index exists.
- **Who handles failure?** Remove `catch (error) { throw error; }` when that's all it does. An `async` wrapper turns a synchronous throw into a rejection and returns a distinct promise. In `try { return await load(); }`, [dropping `await`](https://typescript-eslint.io/rules/return-await/) can bypass `catch` on rejection, run `finally` too early, or lose a useful stack frame.
- **What does the extra layer buy?** Inline a one-use factory or wrapper that only forwards arguments. Keep it if it controls lifetime, binds a receiver, or supplies real defaults. Before replacing a loop, check early exit, evaluation order, and whether work runs in series or concurrently.
- **Can the failure happen?** A mock returning `'false'` from a boolean helper doesn't prove the helper can emit a string. Trace the input: raw JSON can contain either. Test what the code does, such as the request it sends or how it maps a failure, rather than echoing a stub's response. Keep a forwarding check if forwarding is the contract.

## Rust

- Before `.clone()`, try borrowing for inspection, ending a borrow sooner, or moving at last use. Keep clones for independent ownership. `Arc::clone` shares ownership; check what must cross threads and what needs shared mutation before simplifying `Arc<Mutex<T>>`.
- Use `?` for equivalent error propagation, `let ... else` for early exits, `if let` for one interesting pattern, or a combinator for a simple transformation. Keep a `match` that explains distinct outcomes. Don't turn a recoverable error into a panic. Where a panic is justified, prefer `.expect("header should be present after validation")` to a bare `.unwrap()` if that invariant holds.
- Ask what a single-implementation trait abstracts and whether callers need typed recovery hidden by `Box<dyn Error>`. Preserve public interfaces and real substitution points. Flag changes that would force callers to migrate.
- Drop an intermediate `.collect::<Vec<_>>()` only if streaming preserves order, reuse, borrow lifetimes, and timing of effects or errors.
- Fix lint causes first. Where supported, prefer a [narrow expectation](https://doc.rust-lang.org/reference/attributes/diagnostics.html#the-expect-attribute) like `#[expect(lint, reason = "...")]` to a broad `#[allow(...)]` so stale exceptions surface.

## C

- With `<stdlib.h>`, allocate one object as `T *p = malloc(sizeof *p);` without a cast. Keep size overflow and allocation failure checks. A plain [`free(p)` accepts null](https://man7.org/linux/man-pages/man3/free.3p.html), so simplify `if (p != NULL) free(p);` to `free(p);`.
- Merge repeated exit cleanup into one release path when clearer. Release only acquired resources, once, in the required order. Preserve return values, partial I/O handling, and cleanup on failure. Prove a branch unreachable before deleting it.
- Prefer ordinary or `static inline` functions to gratuitous function-like macros. Check argument evaluation and constant-expression uses first. Remove alias typedefs and pass-through getters only when they protect no opaque interface, ABI, or invariant.
- Remove a preemptive `memset` only if every observable byte is overwritten before any read, including padding and sentinels. Assigning every named field alone doesn't prove that. Keep deliberate data clearing.
