import React, { useState, useRef, useEffect, useCallback } from 'react';
import Editor from '@monaco-editor/react';
import axios from 'axios';
import { LANGUAGE_TEMPLATES } from './templates';
import CodeSensePanel from './components/CodeSensePanel';

function resolveApiUrl() {
  if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL;
  if (typeof window !== 'undefined' && window.location.port === '5173') {
    return `${window.location.protocol}//${window.location.hostname}:5000`;
  }
  return typeof window !== 'undefined' ? window.location.origin : 'http://localhost:5000';
}

function resolveWsUrl() {
  if (typeof window === 'undefined') return 'ws://localhost:5000/ws/terminal';
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (window.location.port === '5173') {
    return `${protocol}//${window.location.hostname}:5000/ws/terminal`;
  }
  return `${protocol}//${window.location.host}/ws/terminal`;
}

const API_URL = resolveApiUrl();
const WS_URL = resolveWsUrl();
const POLL_INTERVAL_MS = 350;
const MAX_POLL_ATTEMPTS = 80;

export default function App() {
  const [execMode, setExecMode] = useState('interactive');
  const [csMode, setCsMode] = useState('beginner');
  const [language, setLanguage] = useState('python');
  const [code, setCode] = useState(LANGUAGE_TEMPLATES.python.code);
  const [stdin, setStdin] = useState('');
  const [status, setStatus] = useState('idle');

  const [chunks, setChunks] = useState([]);
  const [meta, setMeta] = useState(null);
  const [terminalInput, setTerminalInput] = useState('');
  const [codeSenseData, setCodeSenseData] = useState(null);
  const [lastRunContext, setLastRunContext] = useState(null);

  const wsRef = useRef(null);
  const pollTimerRef = useRef(null);
  const batchSessionTokenRef = useRef(null);
  const outputBoxRef = useRef(null);
  const terminalInputRef = useRef(null);

  const isRunning = ['connecting', 'starting', 'running', 'submitting', 'queued', 'waiting', 'active'].includes(status);
  const currentTemplate = LANGUAGE_TEMPLATES[language];

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {}
      }
    };
  }, []);

  useEffect(() => {
    if (outputBoxRef.current) {
      outputBoxRef.current.scrollTop = outputBoxRef.current.scrollHeight;
    }
  }, [chunks, codeSenseData]);

  const requestCodeSense = useCallback(async (ctx, modeOverride) => {
    if (!ctx || (ctx.exitCode === 0 && !String(ctx.stderr || '').trim())) {
      setCodeSenseData(null);
      return;
    }
    setLastRunContext(ctx);
    try {
      const { data } = await axios.post(
        `${API_URL}/api/explain`,
        {
          language: ctx.language,
          code: ctx.code,
          stderr: ctx.stderr,
          stdout: ctx.stdout,
          exitCode: ctx.exitCode,
          mode: modeOverride || csMode,
        },
        { withCredentials: true }
      );
      setCodeSenseData(data);
    } catch {}
  }, [csMode]);

  useEffect(() => {
    if (lastRunContext) {
      requestCodeSense(lastRunContext, csMode);
    }
  }, [csMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleLanguageChange = (e) => {
    const nextLang = e.target.value;
    setLanguage(nextLang);
    setCode(LANGUAGE_TEMPLATES[nextLang].code);
    setChunks([]);
    setMeta(null);
    setCodeSenseData(null);
    setLastRunContext(null);
    setStatus('idle');
  };

  const handleReset = () => {
    setCode(LANGUAGE_TEMPLATES[language].code);
    setChunks([]);
    setMeta(null);
    setCodeSenseData(null);
    setLastRunContext(null);
    setStatus('idle');
  };

  const handleClear = () => {
    setChunks([]);
    setMeta(null);
    setCodeSenseData(null);
    setLastRunContext(null);
    setStatus('idle');
  };

  const handleBatchRun = useCallback(async () => {
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    setChunks([]);
    setMeta(null);
    setCodeSenseData(null);
    setLastRunContext(null);
    setStatus('starting');

    try {
      const headers = {};
      if (batchSessionTokenRef.current) headers['x-rce-session'] = batchSessionTokenRef.current;
      const { data } = await axios.post(
        `${API_URL}/api/execute`,
        { language, code, stdin },
        { headers, withCredentials: true }
      );
      if (data.sessionToken) batchSessionTokenRef.current = data.sessionToken;
      setStatus('queued');

      const poll = async (attempt = 0) => {
        if (attempt >= MAX_POLL_ATTEMPTS) {
          setChunks((p) => [...p, { type: 'stderr', text: 'Batch polling timed out.\n' }]);
          setStatus('error');
          return;
        }
        try {
          const stHeaders = {};
          if (batchSessionTokenRef.current) stHeaders['x-rce-session'] = batchSessionTokenRef.current;
          const { data: st } = await axios.get(`${API_URL}/api/status/${data.jobId}`, {
            headers: stHeaders,
            withCredentials: true,
          });
          if (st.status === 'completed') {
            const nextChunks = [];
            if (st.result?.stdout) nextChunks.push({ type: 'stdout', text: st.result.stdout });
            if (st.result?.stderr) nextChunks.push({ type: 'stderr', text: st.result.stderr });
            setChunks(nextChunks);
            setMeta({
              exitCode: st.result?.exitCode ?? 0,
              executionTimeMs: st.result?.executionTimeMs ?? 0,
            });
            setStatus('completed');
            requestCodeSense({
              language,
              code,
              stderr: st.result?.stderr || '',
              stdout: st.result?.stdout || '',
              exitCode: st.result?.exitCode ?? 0,
            });
            return;
          }
          if (st.status === 'failed') {
            setChunks((p) => [...p, { type: 'stderr', text: (st.error || 'Batch execution failed.') + '\n' }]);
            setStatus('error');
            return;
          }
          setStatus(st.status || 'queued');
          pollTimerRef.current = setTimeout(() => poll(attempt + 1), POLL_INTERVAL_MS);
        } catch (err) {
          setChunks((p) => [...p, { type: 'stderr', text: (err.response?.data?.error || err.message) + '\n' }]);
          setStatus('error');
        }
      };
      poll();
    } catch (err) {
      setChunks([{ type: 'stderr', text: (err.response?.data?.error || err.message) + '\n' }]);
      setStatus('error');
    }
  }, [language, code, stdin, requestCodeSense]);

  const handleRun = useCallback(() => {
    if (isRunning) return;
    if (execMode === 'batch') {
      handleBatchRun();
      return;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
    }

    setChunks([]);
    setMeta(null);
    setCodeSenseData(null);
    setLastRunContext(null);
    setStatus('connecting');

    let stdoutBuf = '';
    let stderrBuf = '';
    const submittedCode = code;
    const submittedLang = language;

    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'run', language: submittedLang, code: submittedCode }));
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'status') {
        setStatus(msg.status);
        if (msg.status === 'running') {
          setTimeout(() => terminalInputRef.current?.focus(), 30);
        }
      } else if (msg.type === 'stdout') {
        stdoutBuf += msg.data || '';
        setChunks((p) => [...p, { type: 'stdout', text: msg.data }]);
      } else if (msg.type === 'stderr') {
        stderrBuf += msg.data || '';
        setChunks((p) => [...p, { type: 'stderr', text: msg.data }]);
      } else if (msg.type === 'exit') {
        setStatus('completed');
        setMeta({ exitCode: msg.exitCode, executionTimeMs: msg.executionTimeMs });
        requestCodeSense({
          language: submittedLang,
          code: submittedCode,
          stderr: stderrBuf,
          stdout: stdoutBuf,
          exitCode: msg.exitCode,
        });
      }
    };

    ws.onerror = () => {
      setChunks((p) => [...p, { type: 'stderr', text: '\n[WebSocket connection error]\n' }]);
      setStatus('error');
    };

    ws.onclose = () => {
      setStatus((prev) => (['connecting', 'starting', 'running'].includes(prev) ? 'disconnected' : prev));
    };
  }, [isRunning, execMode, handleBatchRun, code, language, requestCodeSense]);

  const handleTerminalKeyDown = (e) => {
    if (e.key === 'Enter' && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      e.preventDefault();
      const line = terminalInput;
      setTerminalInput('');
      setChunks((p) => [...p, { type: 'stdin', text: line + '\n' }]);
      wsRef.current.send(JSON.stringify({ type: 'stdin', data: line + '\n' }));
    } else if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'eof' }));
      }
    }
  };

  const handleEditorMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      handleRun();
    });
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <h1>Online Compiler — RCE Sandbox</h1>
        </div>
        <div className="controls">
          <select value={execMode} onChange={(e) => setExecMode(e.target.value)} disabled={isRunning} title="Execution mode">
            <option value="interactive">Interactive (WS)</option>
            <option value="batch">Batch (Queue)</option>
          </select>
          <select value={csMode} onChange={(e) => setCsMode(e.target.value)} title="CodeSense explanation level">
            <option value="beginner">CodeSense: Beginner</option>
            <option value="intermediate">CodeSense: Intermediate</option>
            <option value="advanced">CodeSense: Advanced</option>
            <option value="assessment">CodeSense: Assessment</option>
          </select>
          <select value={language} onChange={handleLanguageChange} disabled={isRunning}>
            {Object.entries(LANGUAGE_TEMPLATES).map(([id, cfg]) => (
              <option key={id} value={id}>
                {cfg.label}
              </option>
            ))}
          </select>
          <button className="secondary-btn" onClick={handleReset} disabled={isRunning}>
            Reset
          </button>
          {isRunning ? (
            <button
              className="stop-btn"
              onClick={() => {
                if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                  wsRef.current.send(JSON.stringify({ type: 'stop' }));
                }
              }}
            >
              ■ Stop
            </button>
          ) : (
            <button className="run-btn" onClick={handleRun} title="Ctrl+Enter">
              ▶ Run Code
            </button>
          )}
        </div>
      </header>

      <main className="workspace">
        <section className="editor-pane">
          <div className="editor-tabs">
            <div className="editor-tab active">{currentTemplate.filename}</div>
            <span className="shortcut-hint">Ctrl+Enter to run</span>
          </div>
          <div className="editor-container">
            <Editor
              height="100%"
              language={currentTemplate.monacoLanguage}
              theme="vs-dark"
              value={code}
              onChange={(val) => setCode(val ?? '')}
              onMount={handleEditorMount}
              options={{
                fontSize: 14,
                minimap: { enabled: false },
                automaticLayout: true,
                scrollBeyondLastLine: false,
                tabSize: 4,
              }}
            />
          </div>
          {execMode === 'batch' ? (
            <div className="stdin-section">
              <div className="panel-header">
                <span>Standard Input (Batch)</span>
              </div>
              <textarea
                className="stdin-box"
                value={stdin}
                onChange={(e) => setStdin(e.target.value)}
                placeholder="Optional stdin for Batch mode..."
              />
            </div>
          ) : null}
        </section>

        <section className="io-pane">
          <div className="panel output-panel">
            <div className="panel-header">
              <span>CodeSense — Output &amp; Diagnostics</span>
              <div className="panel-actions">
                {meta ? (
                  <span className={meta.exitCode === 0 ? 'meta' : 'meta-err'}>
                    exit {meta.exitCode} · {meta.executionTimeMs} ms
                  </span>
                ) : null}
                {status === 'running' ? (
                  <button
                    className="clear-btn"
                    onClick={() => {
                      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                        wsRef.current.send(JSON.stringify({ type: 'eof' }));
                      }
                    }}
                  >
                    EOF
                  </button>
                ) : null}
                {chunks.length > 0 || codeSenseData?.issues?.length ? (
                  <button className="clear-btn" onClick={handleClear}>
                    Clear
                  </button>
                ) : null}
              </div>
            </div>

            <div
              ref={outputBoxRef}
              className="output-box"
              onClick={() => {
                if (status === 'running') terminalInputRef.current?.focus();
              }}
            >
              <div className="terminal-stream">
                {chunks.length === 0 ? (
                  <span className="placeholder">
                    Click "Run Code" (or press Ctrl+Enter) to run and interact in the terminal.
                  </span>
                ) : (
                  chunks.map((c, idx) => (
                    <span key={idx} className={`term-${c.type}`}>
                      {c.text}
                    </span>
                  ))
                )}
              </div>

              {status === 'running' ? (
                <div className="terminal-input-row">
                  <span className="terminal-prompt">&gt;</span>
                  <input
                    ref={terminalInputRef}
                    className="terminal-input"
                    type="text"
                    value={terminalInput}
                    onChange={(e) => setTerminalInput(e.target.value)}
                    onKeyDown={handleTerminalKeyDown}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Type input and press Enter..."
                  />
                </div>
              ) : null}

              {codeSenseData?.issues?.length ? (
                <div className="unified-diagnostics">
                  <div className="unified-diag-header">
                    <span>CodeSense Explanation ({codeSenseData.mode})</span>
                  </div>
                  <CodeSensePanel data={codeSenseData} />
                </div>
              ) : null}
            </div>
          </div>
        </section>
      </main>

      <footer className="statusbar">
        <div className="status-left">
          <span>Docker Sandbox</span>
          <span>·</span>
          <span>{currentTemplate.label}</span>
        </div>
        <div className="status-right">
          <span>Status: {status}</span>
          <span>UTF-8</span>
          <span>Spaces: 4</span>
        </div>
      </footer>
    </div>
  );
}
