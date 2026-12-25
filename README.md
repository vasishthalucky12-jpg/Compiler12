# Online Compiler — Remote Code Execution (RCE) Engine

Full-stack remote code execution engine with a React + Monaco Editor + CodeSense frontend, Express API server, Redis/BullMQ job queue, and isolated Docker executor sandboxing.

## Project Structure

- **`frontend/`**: React + Vite + `@monaco-editor/react` + CodeSense UI (`http://localhost:5173`)
- **`backend/`**:
  - **`backend/api/`**: Node.js + Express + BullMQ + CodeSense API server (`http://localhost:5000`)
    - `GET /health` — health & Redis check
    - `GET /api/languages` — supported languages
    - `POST /api/execute` — enqueue `{ language, code, stdin }`
    - `GET /api/status/:jobId` — poll execution status & result
    - `POST /api/explain` — CodeSense error explanation
    - `WS /ws/terminal` — interactive terminal execution
  - **`backend/worker/`**: BullMQ worker dispatching batch jobs to `executor-service`
  - **`backend/executor/`**: Docker sandbox authority executing user code in ephemeral containers (`--network none`, memory/CPU/PID limits, timeout enforcement)
- **`docker-compose.yml`**: Full stack orchestration (`redis`, `executor-service`, `server`, `workers`, `frontend`)

## Running with Docker Compose

```bash
cp .env.example .env
# Fill in strong random 32+ byte values in .env
docker compose up -d --build
```
