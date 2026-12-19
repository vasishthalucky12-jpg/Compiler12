# Phase 5.2.1 — Frontend Entrypoint Consolidation Report

**Project:** Online Compiler & RCE Engine (`C:\Users\lakshman\Desktop\compiler`)  
**Date:** 2026-12-18

---

## 1. Existing Frontend Comparison

| Feature | Legacy React/Vite (`frontend/index.html` + `src/App.jsx`) | Canonical IDE (`frontend/public/index.html` + `serve.js`) |
| :--- | :--- | :--- |
| **Monaco Editor** | `@monaco-editor/react` (`vs-dark`) | Monaco Editor CDN `0.52.0` (`vs-dark`) |
| **Interactive WebSocket (`/ws/terminal`)** | **No** (REST polling only) | **Yes** |
| **Batch REST (`/api/execute` + `/api/status`)** | Yes (**broken** on Phase 3.1 IDOR check — lacked `credentials: 'include'` / `x-rce-session`) | **Yes** (added in Phase 5.2.1 with `credentials: 'include'` + `x-rce-session`) |
| **Live `stdin` / `stdout` / `stderr` Streaming** | No (static `stdin` textarea only) | **Yes** (inline terminal prompt) |
| **EOF & Stop Controls** | No | **Yes** (`Ctrl+D` / EOF button, Stop button) |
| **Languages** | Python, C, Java, C++, JS | Python, C, Java, C++, JS |
| **API / WS URL Config** | Hardcoded `http://localhost:5000` fallback | Dynamic `resolveApiUrl()` & `resolveWsUrl()` (HTTP/WS dev, HTTPS/WSS same-origin behind proxy) |
| **Windows Host Compatibility** | **Blocked** (`@rollup/rollup-win32-x64-msvc` blocked by Application Control) | **Works** (zero native binaries) |
| **Docker Build Context** | `~125 MB` (copies `node_modules`) | **`15.62 KB`** (`serve.js`, `public/`, `src/App.css` only) |

---

## 2. Selected Canonical Architecture

Consolidated on **`frontend/serve.js` + `frontend/public/index.html` + `frontend/src/App.css`** for both local host development and Docker Compose deployment:
- Zero new frontend frameworks added.
- Supports both **Interactive (WS)** and **Batch (Queue)** modes via `#mode-select`.
- Works behind a separate Nginx reverse-proxy container using Docker service DNS (`http://server:5000`, never `127.0.0.1` across containers).
- Legacy `frontend/src/App.jsx` and `frontend/index.html` remain in place unused (documented as deprecated; safe to remove in a future cleanup PR).

---

## 3. Files Changed

- [frontend/public/index.html](file:///c:/Users/lakshman/Desktop/compiler/frontend/public/index.html):
  - Added `#mode-select` (`Interactive (WS)` / `Batch (Queue)`).
  - Added `resolveApiUrl()` alongside `resolveWsUrl()` (no hardcoded `ws://localhost:5000/ws/terminal` or production localhost URLs).
  - Added `handleBatchRun()` using `credentials: 'include'` and `x-rce-session` header so Phase 3.1 batch IDOR ownership protection works end-to-end.
- [frontend/Dockerfile](file:///c:/Users/lakshman/Desktop/compiler/frontend/Dockerfile):
  - Replaced `npm install` + `CMD ["npm", "run", "dev"]` with minimal static copy of `serve.js`, `public/`, and `src/App.css`, running `CMD ["node", "serve.js"]`.

---

## 4. Actual Docker Compose Test Results

Rebuilt and started `rce-frontend` (`docker compose -f docker-compose.yml up -d --build --force-recreate frontend`), then executed `phase5_2_1_suite.mjs`:

| # | Test | Status | Actual Result |
| :--- | :--- | :---: | :--- |
| 1 | Canonical frontend HTML & CSS served (`5173`) | **PASS** | `html=200, css=200, bytes=15447` (`resolveWsUrl()`, `resolveApiUrl()`, `mode-select` present; no hardcoded WS URL) |
| 2 | WebSocket `Origin` enforcement | **PASS** | `allowed=101`, `evil=403` |
| 3 | All 5 languages (interactive) | **PASS** | `py=212ms, c=244ms, cpp=661ms, java=2870ms, js=205ms` |
| 4 | `stdin`, `EOF`, `Stop`, compiler error (`gcc`) | **PASS** | `io=0, eof=0, stop=130, ce=1` |
| 5 | Batch execution (with session token) | **PASS** | `stdout=BATCH_OK` |
| 6 | Managed container cleanup | **PASS** | `Orphans: 0` |

---

## 5. Remaining Limitations

1. **HTTPS/WSS Live Testing:** Live TLS (`https://` / `wss://`) and mixed-content behavior could **not** be tested in this local HTTP environment; only `resolveWsUrl()`/`resolveApiUrl()` scheme-derivation logic was verified.
2. **External CDN Dependency:** Monaco Editor is loaded from `https://cdn.jsdelivr.net/npm/monaco-editor@0.52.0/min/vs`. For air-gapped institutional labs, vendor Monaco assets locally under `frontend/public/monaco/`.
3. **Batch `stdin` Input Field:** The Batch mode toggle currently submits `stdin: ''`; adding an optional collapsible batch `stdin` box is a small UX enhancement if needed.
4. **Deprecated Legacy Files:** `frontend/index.html`, `frontend/src/App.jsx`, `frontend/src/main.jsx`, `frontend/src/templates.js`, and `frontend/vite.config.js` are no longer executed by Docker Compose.
