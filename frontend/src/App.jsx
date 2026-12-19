import React, { useState, useRef, useEffect, useCallback } from 'react';
import Editor from '@monaco-editor/react';
import axios from 'axios';
import { LANGUAGE_TEMPLATES } from './templates';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
const POLL_INTERVAL_MS = 400;
const MAX_POLL_ATTEMPTS = 60;

export default function App() {
  const [language, setLanguage] = useState('python');
  const [code, setCode] = useState(LANGUAGE_TEMPLATES.python.code);
  const [stdin, setStdin] = useState('');
  const [status, setStatus] = useState('idle');
  const [result, setResult] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const pollTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  const handleLanguageChange = (e) => {
    const nextLang = e.target.value;
    setLanguage(nextLang);
    setCode(LANGUAGE_TEMPLATES[nextLang].code);
    setResult(null);
    setErrorMsg('');
    setStatus('idle');
  };

  const handleReset = () => {
    setCode(LANGUAGE_TEMPLATES[language].code);
    setResult(null);
    setErrorMsg('');
    setStatus('idle');
  };

  const pollStatus = useCallback(async (jobId, attempt = 0) => {
    if (attempt >= MAX_POLL_ATTEMPTS) {
      setStatus('error');
      setErrorMsg('Polling timed out waiting for execution result.');
      return;
    }

    try {
      const { data } = await axios.get(`${API_URL}/api/status/${jobId}`);
      if (data.status === 'completed') {
        setStatus('completed');
        setResult(data.result);
        return;
      }
      if (data.status === 'failed') {
        setStatus('error');
        setErrorMsg(data.error || 'Execution failed.');
        return;
      }

      setStatus(data.status);
      pollTimerRef.current = setTimeout(() => pollStatus(jobId, attempt + 1), POLL_INTERVAL_MS);
    } catch (err) {
      setStatus('error');
      setErrorMsg(err.response?.data?.error || err.message);
    }
  }, []);

  const handleRun = useCallback(async () => {
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    setStatus('submitting');
    setResult(null);
    setErrorMsg('');

    try {
      const { data } = await axios.post(`${API_URL}/api/execute`, {
        language,
        code,
        stdin,
      });
      setStatus('queued');
      pollStatus(data.jobId);
    } catch (err) {
      setStatus('error');
      setErrorMsg(err.response?.data?.error || err.message);
    }
  }, [language, code, stdin, pollStatus]);

  const handleEditorMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      handleRun();
    });
  };

  const isRunning = ['submitting', 'queued', 'waiting', 'active'].includes(status);
  const currentTemplate = LANGUAGE_TEMPLATES[language];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <h1>Online Compiler — RCE Sandbox</h1>
        </div>
        <div className="controls">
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
          <button className="run-btn" onClick={handleRun} disabled={isRunning} title="Ctrl+Enter">
            {isRunning ? `Running (${status})...` : '▶ Run Code'}
          </button>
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
              theme="vs-dark"
              language={currentTemplate.monacoLanguage}
              value={code}
              onChange={(val) => setCode(val ?? '')}
              onMount={handleEditorMount}
              options={{
                fontSize: 14,
                tabSize: 4,
                minimap: { enabled: false },
                automaticLayout: true,
                scrollBeyondLastLine: false,
                smoothScrolling: true,
                cursorBlinking: 'smooth',
              }}
            />
          </div>
        </section>

        <section className="io-pane">
          <div className="panel">
            <div className="panel-header">Standard Input (stdin)</div>
            <textarea
              className="stdin-box"
              placeholder="Optional input passed to your program..."
              value={stdin}
              onChange={(e) => setStdin(e.target.value)}
            />
          </div>

          <div className="panel output-panel">
            <div className="panel-header">
              <span>Terminal Output</span>
              <div className="panel-actions">
                {result && (
                  <span className={result.exitCode === 0 ? 'meta' : 'meta-err'}>
                    exit {result.exitCode} · {result.executionTimeMs} ms
                  </span>
                )}
                {(result || errorMsg) && (
                  <button
                    className="clear-btn"
                    onClick={() => {
                      setResult(null);
                      setErrorMsg('');
                      setStatus('idle');
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
            <div className="output-box">
              {errorMsg && <pre className="stderr">{errorMsg}</pre>}
              {result?.stdout && <pre className="stdout">{result.stdout}</pre>}
              {result?.stderr && <pre className="stderr">{result.stderr}</pre>}
              {!errorMsg && !result && (
                <span className="placeholder">
                  {isRunning ? 'Executing inside isolated Docker container...' : 'Click "Run Code" (or press Ctrl+Enter) to compile and run.'}
                </span>
              )}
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
