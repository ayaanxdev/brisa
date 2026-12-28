# Contributing to Brisa

Thank you for contributing to **Brisa**. Keep pull requests focused, minimal, and faithful to the engineering baseline in [`GEMINI.md`](GEMINI.md).

## Engineering Baseline

- **Standard-library SQLite only:** Backend persistence uses Python's `sqlite3` in WAL mode ([`backend/app/db.py`](backend/app/db.py)). Do not add SQLAlchemy, SQLModel queries, or external cache servers.
- **No synthetic live data:** Never return fabricated readings on live API endpoints. Keep the `> 6h` station freshness filter and spike rejection rules intact.
- **Minimal, surgical changes:** Solve the exact task without speculative abstractions or unused wrappers. Clean up unused imports and dead code.
- **Dark-mode spatial UI:** Preserve Brisa's floating translucent dark glass UI with `lucide-react` icons only (no boxed card grids, no emoji faces/icons).
- **Honest exposure labels:** Always label the `300 µg` reference as a **Modeled 24h Reference (WHO 15 µg/m³ × assumed 20 m³/day)**, never as a medical or WHO safety threshold.

## Local Development Workflow

### 1. Fork & Clone

```bash
git clone https://github.com/<your-username>/brisa.git
cd brisa
```

### 2. Backend Checks (`backend/`)

Requires Python `3.14+` and [`uv`](https://docs.astral.sh/uv/):

```bash
cd backend
uv sync
uv run python -m ruff check .
uv run python -m pytest -v
uv run python -m app.evals.claimguard_eval
```

All tests must run offline without live API keys. Mock `httpx.AsyncClient` and set empty API keys in unit tests when covering network paths.

### 3. Frontend Checks (`frontend/`)

Requires Node.js `20+` and `npm`:

```bash
cd frontend
npm install
npm run build
```

## Pull Request Checklist

- [ ] `uv run python -m ruff check .` passes with zero warnings or errors.
- [ ] `uv run python -m pytest -v` passes with all tests green.
- [ ] `npm run build` (`tsc -b && vite build`) passes in `frontend/`.
- [ ] No API keys, tokens, or `.env` secrets are committed (verified by [`.github/workflows/secret-scan.yml`](.github/workflows/secret-scan.yml)).
- [ ] New API fields or environment variables are documented in [`README.md`](README.md).
