---
name: environment-bootstrap
description: Enclavis environment repair and proof workflow for local and Docker-backed development. Use before product debugging when dependencies, test binaries, database services, migrations, backend servers, frontend servers, or browser runtimes are missing or untrusted.
---

# Environment Bootstrap

Use this before product repair when the environment cannot execute meaningful tests.
The goal is to prove the runtime, not to change product behavior.

When launching an autonomous-loop IntegrationBundle, emit the process-scoped `runtime_binding`
defined in `../autonomous-loop/references/delivery-contracts.md`. Ordinary environment repair may
return its existing environment proof without inventing an integration identity.

## Boundaries

Allowed:

- inspect dependency manifests, lockfiles, setup scripts, Docker files, and test config
- install dependencies in the active environment
- start local services required for tests
- apply local migrations to disposable development databases
- repair durable dependency or setup files only when a manifest/config defect is proven

Forbidden:

- backend/frontend implementation edits
- test expectation changes
- `.phase` changes
- production databases or paid external services
- broad cleanup, cache deletion outside the assigned environment, or unrelated lockfile churn
- calling a product failure fixed when only the environment was repaired

## Repo Signals

Use current repo files, not memory:

- Python dependencies: `requirements.txt` when present.
- Frontend package root: `frontend/web/package.json`.
- Frontend scripts:
  - `npm run dev` starts Next.js on port `3010`.
  - `npm test -- --run` runs Vitest.
  - `npm run test:e2e` runs Playwright.
- Compose files: `docker-compose.yml`, `docker-compose.v2.yml`.
- Default local DB URL: `postgresql+asyncpg://enclavis:dev_only_not_for_prod@127.0.0.1:5432/enclavis`.
- Alembic config: `backend/alembic.ini`.
- Migration command: `alembic -c backend/alembic.ini upgrade heads`.
- Backend app: `backend.api.main:app`.
- Backend dev command:
  `V2_AUTO_MIGRATE=true V2_CORS_ORIGINS=http://127.0.0.1:3010,http://localhost:3010 python -m uvicorn backend.api.main:app --host 127.0.0.1 --port 8000`.

## Procedure

1. **Capture State**
   - Record `pwd`, branch, dirty state, Python version, Node version, Docker availability, and active virtualenv/container facts.
   - Append trace `context`.
2. **Dependency Proof**
   - Python: install from `requirements.txt` if packages are missing and the file exists.
   - Prove imports for `fastapi`, `starlette`, `sqlalchemy`, `httpx`, `asyncpg`, `alembic`, and `psycopg2`.
   - Frontend: run `npm ci` from `frontend/web` when `node_modules` or lockfile state is invalid.
   - Prove `frontend/web/node_modules/.bin/vitest` and `.bin/playwright` exist.
3. **Browser Runtime**
   - Install Playwright browsers only when missing.
   - Record whether host OS dependencies were installed or already present.
4. **Database**
   - Prefer Docker compose when Docker CLI and daemon are available.
   - If Docker is unavailable inside the active container but PostgreSQL can be started locally, record that as an environment fallback.
   - Confirm port `5432` and database connectivity before migrations.
5. **Migrations**
   - Run `alembic -c backend/alembic.ini upgrade heads` only against the local development database.
   - Record the migration result.
6. **Service Health**
   - Backend: start the real app on `127.0.0.1:8000`.
   - Frontend: start the real app on `127.0.0.1:3010`.
   - Prove both ports are listening.
   - Hit health/bootstrap/auth endpoints that exist in the repo; record exact endpoints used.
7. **Baseline Commands**
   - Rerun the commands that originally failed.
   - Classify remaining failures as product failures, test failures, service blockers, or environment blockers.

## Durable Vs Ephemeral

Classify every action:

- **Durable repo fix**: manifest, lockfile, setup script, documented command, or config needed for repeatable setup.
- **Ephemeral environment action**: installing packages into current venv, starting services, installing browsers, applying local migrations, clearing disposable caches.

Durable fixes need acceptance review. Ephemeral actions need trace evidence.

## Required Artifacts

Store or summarize:

- Python import proof
- `pip` or package install result
- `npm ci` result
- Vitest/Playwright binary proof
- Playwright browser install result
- DB health/migration result
- backend start log and health probe
- frontend start log and health probe
- rerun baseline command results

## Stop Conditions

Stop and record `blocked` when:

- credentials or network access are required
- Docker is required but unavailable and no local fallback exists
- package installation fails with an exact package/source error
- migrations would target a non-development database
- server startup requires product code changes
- the next action would edit implementation code

## Output

Return an environment proof with durable changes, ephemeral actions, commands run, remaining
product failures, and the exact next repair slice. When an IntegrationBundle was supplied, also
return and validate one RuntimeBinding tying the exact repository path, Git commit, launch
configuration and entrypoint digest to a live PID or deployment identity. Bind the launch/process
challenge as immutable `runtime_binding` evidence and repeat the bundle's structured expected
identity exactly. The declared public origin must answer the runtime-identity probe with that exact
candidate/PID or deployment envelope; a reachable port or copied string is not identity proof.
