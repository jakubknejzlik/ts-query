# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a TypeScript SQL query builder library that provides a fluent API for building SQL queries in a type-safe manner. It supports multiple SQL flavors (MySQL, MariaDB, PostgreSQL, SQLite, DuckDB, AWS Timestream) and includes features like serialization, compression, and metadata extraction.

## Common Development Commands

### Building
```bash
npm run build       # Compile TypeScript to dist/
npm run prepublishOnly  # Same as build, runs before publishing
```

### Testing
```bash
npm test           # Run all tests once
npm run test:watch # Run tests in watch mode
jest src/Query.test.ts  # Run a specific test file
```

### Linting
```bash
npm run lint       # Biome, for the whole repository including packages/
```
CI runs the same check. `npm install` in the root also sets up a pre-commit hook (Lefthook) that lints only the staged files. Biome does not format code here. The rules switched off in `biome.json` had findings when the linter was added; to enable one, fix its findings in the same pull request.

### Documentation/Storybook
```bash
npm run storybook  # Start Storybook dev server on port 6006
npm run build-storybook  # Build static Storybook site
```
The Storybook includes ts-query Studio, so install its dependencies first: `npm ci --prefix packages/studio`.

User documentation lives in `src/stories/*.stories.mdx` and is published to GitHub Pages from `main`. The README is a short introduction that links to it and must stay short. When you add or change a feature, document it in the matching story, not in the README. Mark features that are not on npm yet with "since version X" and add behavior changes to the upgrade notes in `src/stories/9_Database-support.stories.mdx`.

### ts-query Studio (`packages/studio`)
A separate React package with its own lockfile. It is not an npm workspace, so the root install stays small.
```bash
npm run build                # In the root first: Studio's type check reads dist/
cd packages/studio && npm ci
npm run typecheck && npm test
npm run test:databases       # Against MySQL, MariaDB and PostgreSQL in Docker
npm run test:browser         # Clicks through the built Storybook (npm run build-storybook in the root)
```

## Architecture Overview

### Core Classes and Concepts

1. **Query (Q)** - The main query builder class located in `src/Query.ts`. Provides the fluent API for building SELECT queries with methods like `select()`, `from()`, `where()`, `join()`, etc.

2. **Condition (Cond)** - Located in `src/Condition.ts`. Handles WHERE clause conditions with static factory methods like `Cond.equal()`, `Cond.and()`, `Cond.or()`, etc.

3. **Function (Fn)** - Located in `src/Function.ts`. Provides SQL function helpers like `Fn.sum()`, `Fn.max()`, `Fn.count()`, etc.

4. **Mutations** - Located in `src/Mutation.ts`. Includes `InsertMutation`, `UpdateMutation`, and `DeleteMutation` classes for DML operations.

5. **SQL Flavors** - Located in `src/flavors/`. Each flavor (MySQL, MariaDB, PostgreSQL, SQLite, DuckDB, AWS Timestream) extends the base flavor and customizes SQL generation, escaping rules, and type conversions.

### Key Interfaces

- **ISequelizable** - Objects that can be converted to SQL strings via `toSQL(flavor)`
- **ISerializable** - Objects that can be serialized/deserialized to/from JSON
- **IMetadata** - Objects that can provide metadata like table names and operation types

### Serialization System

The library supports serializing queries to JSON and compressing them using pako. Each major class implements:
- `toJSON()` - Convert to plain object
- `fromJSON()` - Reconstruct from plain object  
- `serialize()` - Convert to JSON string (optionally compressed)
- `deserialize()` - Reconstruct from JSON string

### Type System

The library uses TypeScript's type system extensively with:
- Union types for flexible value inputs (e.g., `ExpressionValue`)
- Generic constraints for type-safe operations
- Discriminated unions for different condition/expression types

## Key Development Patterns

1. All SQL-generating classes implement `ISequelizable` with a `toSQL(flavor)` method
2. Test files follow the pattern `[ClassName].test.ts` and use Jest
3. Each SQL flavor handles its own escaping and formatting rules
4. The library uses method chaining for fluent API (most methods return `this`)
5. Static factory methods are preferred for creating conditions and functions
6. `Fn.*` functions are one interface across databases: each has one documented meaning and should return the same result on every supported flavor. If a flavor cannot do that, throw a clear error instead of returning a different result. Database-specific behavior belongs in `Q.raw()`. Some functions do not meet this yet; they are listed under "Known differences" in `src/stories/3_Function.stories.mdx`. Update that list when you fix one or find another
