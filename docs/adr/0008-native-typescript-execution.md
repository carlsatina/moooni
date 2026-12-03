# 0008 — Run backend TypeScript natively on Node (type stripping)
Status: Accepted (2026-12-03)

**Context.** Node 24+/26 (active LTS) strips TypeScript types natively. A bundling/compile step for the backend adds config and breaks easily with Prisma's generated client.
**Decision.** Backend apps and packages run as `.ts` directly (`node src/main.ts`). Constraints enforced by `tsconfig.base.json`: `erasableSyntaxOnly` (no enums/namespaces/parameter properties), `verbatimModuleSyntax`, explicit `.ts` import extensions. Workspace packages export `./src/index.ts`. Prisma generates an ESM client with `.ts` imports. `tsc --noEmit` does type checking.
**Consequences.** No build artifacts for the backend; Docker images copy sources. The web app and SDKs still build with Vite/tsup because they ship to browsers / npm.
