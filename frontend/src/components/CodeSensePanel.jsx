import React from 'react';

export default function CodeSensePanel({ data }) {
  if (!data || !Array.isArray(data.issues) || data.issues.length === 0) {
    return null;
  }

  return (
    <div className="codesense-body">
      {data.issues.map((issue, idx) => (
        <div key={idx} className={`cs-card ${issue.isWarning ? 'cs-warning' : ''}`}>
          <div className="cs-card-head">
            <span className="cs-badge">{issue.category || 'Unknown'}</span>
            <span className="cs-title">{issue.title || 'Issue detected'}</span>
            {issue.location?.line ? (
              <span className="cs-loc">
                Line {issue.location.line}
                {issue.location.column ? `, Col ${issue.location.column}` : ''}
              </span>
            ) : null}
          </div>

          {issue.whatHappened ? (
            <div className="cs-row">
              <span className="cs-label">What happened: </span>
              <span>{issue.whatHappened}</span>
            </div>
          ) : null}

          {issue.why ? (
            <div className="cs-row">
              <span className="cs-label">Why ({issue.whyConfidence || 'Possible'}): </span>
              <span>{issue.why}</span>
            </div>
          ) : null}

          {issue.fix ? (
            <div className="cs-row">
              <span className="cs-label">How to fix: </span>
              <span>{issue.fix}</span>
            </div>
          ) : null}

          {issue.suggestedCode ? (
            <>
              <div className="cs-row">
                <span className="cs-label">Suggested code (not auto-applied):</span>
              </div>
              <pre className="cs-code">{issue.suggestedCode}</pre>
            </>
          ) : null}

          {issue.learn?.concept ? (
            <div className="cs-learn">
              <strong>Learn — {issue.learn.concept}: </strong>
              <span>{issue.learn.explanation}</span>
              {issue.learn.review ? <div>Review: {issue.learn.review}</div> : null}
            </div>
          ) : null}

          {issue.technicalDetails ? (
            <details className="cs-details">
              <summary>Technical details</summary>
              <pre>{issue.technicalDetails}</pre>
            </details>
          ) : null}
        </div>
      ))}
    </div>
  );
}
