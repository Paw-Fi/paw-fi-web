TypeScript, Node.js, TanStack Router/Query, React and Tailwind CSS conventions for the Moneko web app. Check current docs (Context7) when using a library API not already used in this codebase.

## Command Restrictions

- Never run `npm`, Docker, or Supabase commands in this workspace, including through `npx`, scripts, package runners, or deployment tools.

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
