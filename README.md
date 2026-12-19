# Online Compiler — Remote Code Execution (RCE) Engine

Full-stack remote code execution engine with a React + Monaco Editor frontend, Express API server, Redis/BullMQ job queue, and isolated Docker worker sandboxing.

## Architecture

- **Frontend (`frontend/`)**: React + Vite + `@monaco-editor/react` IDE UI (`http://localhost:5173`)
- **API Server (`server/`)**: Node.js + Express + BullMQ (`http://localhost:5000`)
  - `GET /health` — health & Redis check
  - `GET /api/languages` — supported languages
  - `POST /api/execute` — enqueue `{ language, code, stdin }`
  - `GET /api/status/:jobId` — poll execution status & result
- **Workers (`workers/`)**: BullMQ worker executing code in ephemeral Docker containers (`--network none`, `--memory 128m`, `--cpus 0.5`, `--pids-limit 64`, timeout enforcement)
- **Redis (`redis`)**: Job queue and result store

## Running with Docker Compose

```bash
docker compose up --build
```

## Pre-pulling Sandbox Runtime Images (Optional)

```bash
docker pull python:3.11-alpine
docker pull node:20-alpine
docker pull gcc:13
docker pull eclipse-temurin:21-jdk-alpine
```
