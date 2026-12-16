TypeScript, Node.js, TanStack Router/Query, React and Tailwind CSS conventions for the Moneko web app. Check current docs (Context7) when using a library API not already used in this codebase.

## Command Restrictions

- Never run `npm`, Docker, or Supabase commands in this workspace, including through `npx`, scripts, package runners, or deployment tools.

## Database migrations

- Create new migrations only in the actual `moneko-web/supabase/migrations/` checkout. Use a unique UTC `YYYYMMDDHHMMSS_description.sql` filename and add a forward migration for changes to already applied SQL.
- `moneko-web/supabase/migrations-archive/` preserves historical SQL as reference and test fixtures. Keep it outside the deployment chain. Keep temporary audit workspaces and Dev credentials outside migration discovery.
- For routine Dev migrations, tell the operator to run `supabase-dev db push` from outside this checkout. It verifies Dev `qbuynyxyemigtnvdujts`, runs the dry run, checks checksums and asks for `DEPLOY qbuynyxyemigtnvdujts`. Use a new version later than the latest applied on Dev. Forward migrations require no manual Dev manifest update. Production writes remain locked. [Dev migration workflow](docs/releases/2026-12-production-migration-readiness.md#routine-dev-migration-workflow)

⸻

Implementation
• Write concise, technical, and modular TypeScript code.
• Follow functional and declarative programming principles.
• Avoid classes and prefer pure functions and composition.
• Structure files in this order: 1. Exported component 2. Subcomponents 3. Helpers 4. Static content 5. Types

Example Structure:

src/
├─ app/
│ ├─ dashboard/
│ │ ├─ page.tsx
│ │ └─ \_components/
│ └─ settings/
├─ components/
│ ├─ ui/
│ └─ forms/

Naming:
• Components: new-component.tsx
• Folders: lowercase-with-dashes
• Use named exports only.

TypeScript Rules:
• Always use interfaces over types.
• Replace enums with objects or maps.
• Use descriptive state variables: isLoading, hasError, shouldDisplay.

Styling
• Use Tailwind CSS exclusively.
• Apply a mobile-first approach.
• Follow utility-first and responsive conventions.
• Use component composition over inline styles.

Performance
• Use React Server Components where possible.
• Minimize use client, useEffect, and setState.
• Wrap client-side components in Suspense with fallback.
• Dynamically import non-critical components.
• Optimize all images (prefer WebP, include dimensions, lazy-load).

Testing
• Generate test cases as needed.
• Apply behavioral testing principles (test output and behavior, not implementation).

For changes to financial writes, shared RPCs, access controls, or migrations,
trace client consumers and run the matching behavioral checks described in
[`supabase/tests/local/README.md`](supabase/tests/local/README.md) on an approved
local test host. Reuse its synthetic fixtures and register new live Edge
coverage in the inventory. Keep harness command restrictions in force.

⸻

Project Structure and Conventions
• /src/app — Page-level logic and routing.
• /src/components — Shared, reusable UI components.
• /src/components/\_components — Private components within a feature.
• Use “nuqs” for managing URL search parameters.
• Follow Tanstack Router for routing and Tanstack Query for data fetching.

Example Path Hierarchy:

src/
├─ app/
│ ├─ dashboard/
│ │ ├─ page.tsx
│ │ └─ \_components/
├─ components/
│ ├─ ui/
│ ├─ forms/
│ └─ charts/
