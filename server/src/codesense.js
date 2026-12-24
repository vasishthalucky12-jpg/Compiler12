'use strict';

const VALID_MODES = new Set(['beginner', 'intermediate', 'advanced', 'assessment']);

function normalizeMode(mode) {
  const m = String(mode || 'beginner').toLowerCase();
  return VALID_MODES.has(m) ? m : 'beginner';
}

function redactSensitive(text) {
  if (!text) return '';
  return String(text)
    .replace(/\/code\/(main\.[a-z]+|Main\.java)/gi, '$1')
    .replace(/\/(?:home|app|tmp|usr\/local|var)\/[^\s:'"]+/g, '<sandbox-path>')
    .replace(/(REDIS_PASSWORD|EXECUTOR_AUTH_TOKEN|SESSION_SECRET|Bearer\s+[A-Za-z0-9\-._~+/]+=*)/gi, '<REDACTED>');
}

function getSourceLine(code, lineNum) {
  if (!code || !lineNum || lineNum < 1) return null;
  const lines = String(code).split(/\r?\n/);
  return lineNum <= lines.length ? lines[lineNum - 1] : null;
}

function extractIdentifiers(code) {
  if (!code) return [];
  const matches = String(code).match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
  return [...new Set(matches)];
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function findClosestIdentifier(name, code, lineNum) {
  if (!name) return null;
  const lines = String(code || '').split(/\r?\n/);
  const limit = lineNum && lineNum > 1 ? lineNum - 1 : lines.length;
  const priorCode = lines.slice(0, limit).join('\n');
  const candidates = extractIdentifiers(priorCode).filter((id) => id !== name && id.length >= 2);
  let best = null;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const d = levenshtein(name.toLowerCase(), cand.toLowerCase());
    if (d <= 2 && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

function buildIssue(mode, spec) {
  const isAssessment = mode === 'assessment';
  const level = isAssessment ? 'beginner' : mode;

  const whatHappened = spec.what[level] || spec.what.beginner;
  const why = spec.why[level] || spec.why.beginner;
  const fix = isAssessment && spec.assessmentHint ? spec.assessmentHint : (spec.fix[level] || spec.fix.beginner);
  const suggestedCode = isAssessment ? null : (spec.suggestedCode || null);
  const learn = spec.learn
    ? {
        concept: spec.learn.concept,
        explanation: spec.learn[level] || spec.learn.beginner,
        review: spec.learn.review,
      }
    : null;

  return {
    category: spec.category,
    secondaryCategories: spec.secondaryCategories || [],
    title: spec.title,
    resolved: false,
    isWarning: Boolean(spec.isWarning),
    priority: spec.isWarning ? 3 : spec.isSecondary ? 2 : 1,
    location: spec.location || null,
    whatHappened,
    why,
    whyConfidence: spec.whyConfidence || 'Confirmed',
    fix,
    suggestedCode,
    learn,
    technicalDetails: redactSensitive(spec.technicalDetails || ''),
  };
}

function analyzePython(code, stderr, mode) {
  const issues = [];
  const lines = stderr.split(/\r?\n/);

  let lastLine = null;
  let lastCol = null;
  for (let i = 0; i < lines.length; i++) {
    const fileMatch = lines[i].match(/File\s+"[^"]+",\s+line\s+(\d+)/);
    if (fileMatch) {
      lastLine = Number(fileMatch[1]);
      lastCol = null;
      if (i + 2 < lines.length && /^\s*\^/.test(lines[i + 2])) {
        lastCol = lines[i + 2].indexOf('^') + 1;
      }
    }
  }
  const loc = lastLine ? { line: lastLine, column: lastCol } : null;
  const srcLine = getSourceLine(code, lastLine);

  const errLine = [...lines].reverse().find((l) => /^[A-Za-z_]+Error:/.test(l.trim())) || '';

  if (/IndentationError:|TabError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Syntax',
        title: 'Indentation mismatch',
        location: loc,
        what: {
          beginner: 'Python found spaces or tabs that do not line up with the rest of your code.',
          intermediate: 'Unexpected or inconsistent indentation level detected by the Python parser.',
          advanced: `Parser raised IndentationError/TabError at line ${lastLine || '?'}. Python requires consistent block indentation (PEP 8: 4 spaces).`,
        },
        why: {
          beginner: 'In Python, spaces at the start of a line show which lines belong inside an if, loop, or function. Mixing tabs and spaces or indenting too far/not enough confuses Python.',
          intermediate: 'Block structure is determined by leading whitespace; a line is misaligned or mixes tabs and spaces.',
          advanced: 'Lexer INDENT/DEDENT token mismatch or inconsistent tab/space expansion in the same block.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Line up the spaces at the start of this line with the lines around it (use 4 spaces per level, no tabs).',
          intermediate: 'Align leading spaces on the flagged line with its enclosing block (4 spaces per indent level).',
          advanced: 'Normalize leading whitespace to 4 spaces across the block and verify the preceding colon-terminated header.',
        },
        assessmentHint: 'Check the spaces at the start of the flagged line and compare them with the line above it.',
        learn: {
          concept: 'Code Blocks & Indentation',
          beginner: 'Python uses indentation (leading spaces) instead of curly braces `{}` to group statements inside loops, conditions, and functions.',
          intermediate: 'Python relies on off-side rule indentation rather than braces to delimit lexical blocks.',
          advanced: 'Python lexical analysis emits INDENT/DEDENT tokens from leading whitespace changes.',
          review: 'Python indentation rules and block structure',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/SyntaxError:/.test(errLine)) {
    const missingColon = srcLine && /^\s*(if|elif|else|for|while|def|class|try|except|finally|with)\b/.test(srcLine) && !srcLine.trim().endsWith(':');
    const fixedLine = missingColon ? `${srcLine.trimEnd()}:` : null;
    issues.push(
      buildIssue(mode, {
        category: 'Syntax',
        title: missingColon ? 'Missing colon (:) at end of statement' : 'Invalid Python syntax',
        location: loc,
        what: {
          beginner: missingColon
            ? 'You started a block (like if, for, or def) without putting a colon `:` at the end of the line.'
            : 'Python could not understand the grammar of your code at this spot.',
          intermediate: missingColon
            ? 'Compound statement header is missing its trailing colon `:`.'
            : `SyntaxError encountered while parsing token near line ${lastLine || '?'}.`,
          advanced: `CPython parser failed with SyntaxError at line ${lastLine || '?'}${lastCol ? `, col ${lastCol}` : ''}.`,
        },
        why: {
          beginner: missingColon
            ? 'Statements like `if`, `for`, `while`, and `def` must end with `:` to tell Python a new code block starts on the next line.'
            : 'A symbol may be missing (such as `:`, `)`, `]`, or quotes), or a keyword/operator was placed in the wrong order.',
          intermediate: missingColon
            ? 'Compound statement headers require a trailing `:` delimiter.'
            : 'Unmatched delimiters, missing operators, or invalid token ordering prevented AST construction.',
          advanced: 'Grammar production failed during tokenization/parsing; check unmatched parens on previous lines too.',
        },
        whyConfidence: missingColon ? 'Confirmed' : 'Possible',
        fix: {
          beginner: missingColon
            ? 'Add `:` at the end of the flagged line.'
            : 'Check this line and the line just above it for missing colons `:`, unclosed quotes, or missing brackets `()`/`[]`.',
          intermediate: missingColon
            ? 'Append `:` to the compound statement header.'
            : 'Inspect the flagged token and preceding line for unclosed delimiters or missing punctuation.',
          advanced: 'Verify delimiter balance on preceding lines and inspect the exact caret column.',
        },
        assessmentHint: 'Look closely at the punctuation (colons, quotes, or brackets) on this line and the line before it.',
        suggestedCode: fixedLine,
        learn: {
          concept: 'Python Syntax & Delimiters',
          beginner: 'Every programming language has grammar rules. Missing a colon, quote, or parenthesis stops the program before it can even run.',
          intermediate: 'Syntax errors occur during parsing before runtime execution begins.',
          advanced: 'Compile-time/parse-time syntax validation in CPython.',
          review: 'Colon placement and matching brackets/quotes in Python',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/NameError:\s*name\s+'([^']+)'\s+is not defined/.test(errLine)) {
    const varName = errLine.match(/NameError:\s*name\s+'([^']+)'/)[1];
    const closest = findClosestIdentifier(varName, code, lastLine);
    issues.push(
      buildIssue(mode, {
        category: 'Declaration',
        secondaryCategories: ['Runtime'],
        title: `Undefined name '${varName}'`,
        location: loc,
        what: {
          beginner: `You used the name \`${varName}\`, but Python doesn't know what it refers to yet.`,
          intermediate: `Identifier \`${varName}\` was referenced before assignment or import.`,
          advanced: `NameError: \`${varName}\` could not be resolved in local, enclosing, global, or built-in (LEGB) scope.`,
        },
        why: {
          beginner: closest
            ? `It looks like \`${varName}\` might be a typo for \`${closest}\`, or \`${varName}\` was not created before this line.`
            : `Either \`${varName}\` was never created (assigned a value), it was misspelled, or it is a text string missing quotes.`,
          intermediate: closest
            ? `Likely a spelling/case mismatch with \`${closest}\`, or the variable was not assigned before use.`
            : `The identifier was not bound in scope prior to line ${lastLine || '?'}.`,
          advanced: closest
            ? `Unbound identifier \`${varName}\`; fuzzy match suggests \`${closest}\` in earlier lines.`
            : 'LEGB scope lookup failed for the identifier at runtime.',
        },
        whyConfidence: closest ? 'Possible' : 'Confirmed',
        fix: {
          beginner: closest
            ? `Change \`${varName}\` to \`${closest}\` if that was what you meant, or assign \`${varName} = ...\` before using it.`
            : `Create \`${varName}\` before this line (e.g., \`${varName} = ...\`), or put quotes around it if you meant text.`,
          intermediate: closest
            ? `Rename \`${varName}\` to \`${closest}\` or define \`${varName}\` prior to use.`
            : `Define or import \`${varName}\` before line ${lastLine || '?'}.`,
          advanced: 'Verify variable initialization order, scope visibility, and exact case-sensitive spelling.',
        },
        assessmentHint: closest
          ? `Check the spelling/casing of \`${varName}\` against variables you already created above.`
          : `Check whether \`${varName}\` was assigned a value before this line.`,
        suggestedCode: closest && srcLine ? srcLine.replace(new RegExp(`\\b${varName}\\b`), closest) : null,
        learn: {
          concept: 'Variables & Scope',
          beginner: 'Variables must be created (assigned a value) before you can use them, and names are case-sensitive (`Score` and `score` are different).',
          intermediate: 'Python resolves names using LEGB scope rules and requires binding before evaluation.',
          advanced: 'Python LEGB namespace resolution and dynamic name binding.',
          review: 'Variable declaration/assignment order and case sensitivity',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/ZeroDivisionError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Runtime',
        title: 'Division by zero',
        location: loc,
        what: {
          beginner: 'Your program tried to divide a number by 0, which is not allowed in math or Python.',
          intermediate: 'Arithmetic division or modulo operation had a zero divisor at runtime.',
          advanced: `ZeroDivisionError raised at line ${lastLine || '?'}.`,
        },
        why: {
          beginner: 'The value on the right side of `/`, `//`, or `%` evaluated to `0` when this line ran.',
          intermediate: 'The denominator expression evaluated to 0 at runtime.',
          advanced: 'Divisor operand evaluated to 0 during `/` / `//` / `%` execution.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Check the denominator with an `if` statement before dividing (for example, `if divisor != 0:`).',
          intermediate: 'Guard the division with a non-zero check on the divisor.',
          advanced: 'Add a zero-divisor guard or trace why the denominator became 0.',
        },
        assessmentHint: 'What value could the number after `/` or `%` have when this line runs? How can you check it first?',
        learn: {
          concept: 'Runtime Guards & Edge Cases',
          beginner: 'Always check for special edge cases like `0` before dividing so your program does not crash.',
          intermediate: 'Defensive input/state validation prevents runtime arithmetic exceptions.',
          advanced: 'Precondition checks and boundary-value handling.',
          review: 'Conditional checks (`if`) before division',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/TypeError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Type',
        secondaryCategories: ['Runtime'],
        title: 'Incompatible data types',
        location: loc,
        what: {
          beginner: 'You tried to combine or use values of incompatible types (for example, adding text and a number, or calling something that is not a function).',
          intermediate: 'An operation or function call received an argument of an unsupported type.',
          advanced: `TypeError raised at line ${lastLine || '?'}: ${errLine.replace('TypeError:', '').trim()}.`,
        },
        why: {
          beginner: 'Python cannot automatically mix certain types (like `"age: " + 20`), or a function received the wrong kind/number of arguments.',
          intermediate: 'Operand types or callable signature did not match at runtime.',
          advanced: 'Dynamic type check failed during operator dispatch or function invocation.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Convert values to the matching type first (e.g., `str(num)` for text or `int(text)` for numbers), and check your function arguments.',
          intermediate: 'Convert operands explicitly (`int()`, `float()`, `str()`) or verify the function signature.',
          advanced: 'Inspect runtime types of operands/arguments at the failing line using `type()`.',
        },
        assessmentHint: 'Check the data types (text vs. number, list vs. function) of the values on this line.',
        learn: {
          concept: 'Data Types & Type Conversion',
          beginner: 'Numbers (`int`, `float`) and text (`str`) behave differently. Use `int()`, `float()`, or `str()` to convert between them.',
          intermediate: 'Strong dynamic typing in Python requires explicit conversion between incompatible types.',
          advanced: 'Python data model, strong typing, and operator overloading.',
          review: 'Data types (`int`, `str`, `list`) and type casting',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/ValueError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Input',
        secondaryCategories: ['Runtime'],
        title: 'Invalid value for conversion or operation',
        location: loc,
        what: {
          beginner: 'A function received the right type of data (like text), but the value inside it could not be used (for example, converting `"abc"` into a number with `int()`).',
          intermediate: 'ValueError: argument had the expected type but an invalid value.',
          advanced: `ValueError at line ${lastLine || '?'}: ${errLine.replace('ValueError:', '').trim()}.`,
        },
        why: {
          beginner: 'Input or text did not match the expected format (such as an empty string or letters when a number was expected).',
          intermediate: 'Input parsing or value unpacking failed due to unexpected content.',
          advanced: 'Conversion/unpacking routine rejected the runtime value.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Make sure the input matches what your code expects (for example, enter digits when using `int()`), or validate input before converting.',
          intermediate: 'Validate input format before conversion or wrap conversion in `try/except ValueError`.',
          advanced: 'Sanitize/validate input or handle ValueError with a try/except block.',
        },
        assessmentHint: 'Check what value was passed into `int()`, `float()`, or unpacking on this line.',
        learn: {
          concept: 'Input Validation',
          beginner: 'User input comes in as text. If it is not a valid number, `int()` will fail unless you check or handle it.',
          intermediate: 'Defensive parsing and exception handling for untrusted input.',
          advanced: 'Input validation and ValueError handling.',
          review: 'Converting user input safely',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/IndexError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Memory',
        secondaryCategories: ['Runtime'],
        title: 'List index out of range',
        location: loc,
        what: {
          beginner: 'You tried to access an item position in a list that does not exist.',
          intermediate: 'Sequence subscript index exceeded valid bounds `[0, len - 1]`.',
          advanced: `IndexError at line ${lastLine || '?'}.`,
        },
        why: {
          beginner: 'Remember that Python counts positions starting at `0`. A list with 3 items only has positions `0`, `1`, and `2`.',
          intermediate: 'The index used was >= `len(seq)` or < `-len(seq)`.',
          advanced: 'Bounds check failed during sequence indexing.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Check the length of your list with `len(...)` and make sure your index stops before `len(list)` (e.g., `range(len(items))`).',
          intermediate: 'Verify loop bounds or check `if idx < len(seq)` before indexing.',
          advanced: 'Audit loop termination conditions and off-by-one indexing.',
        },
        assessmentHint: 'Remember indexing starts at 0. What is the maximum valid index for a list of length N?',
        learn: {
          concept: 'Zero-Based Indexing',
          beginner: 'In most languages, the first item is at index `0` and the last item is at `length - 1`.',
          intermediate: 'Off-by-one errors and sequence bounds checking.',
          advanced: 'Bounds safety in zero-indexed sequences.',
          review: 'List indexing and `range(len(...))`',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/EOFError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Input',
        secondaryCategories: ['Runtime'],
        title: 'Program expected input, but none was provided',
        location: loc,
        what: {
          beginner: 'Your code called `input()`, but no input was entered (or input ended early).',
          intermediate: 'EOFError: `input()` reached End-Of-File on stdin.',
          advanced: `EOFError on stdin read at line ${lastLine || '?'}.`,
        },
        why: {
          beginner: 'In Batch mode, standard input is empty unless provided, or in Interactive mode `Ctrl+D`/EOF was sent before `input()` finished.',
          intermediate: 'Standard input stream closed before the requested `input()` call received data.',
          advanced: 'EOF encountered on fd 0 during `input()`.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Use Interactive (WS) mode and type your input in the terminal when prompted, or handle empty input with `try/except EOFError`.',
          intermediate: 'Run in Interactive mode to supply stdin interactively, or handle `EOFError`.',
          advanced: 'Provide stdin or guard `input()` with `EOFError` handling.',
        },
        assessmentHint: 'Look at how your program reads input (`input()`). Was any input provided when it ran?',
        learn: {
          concept: 'Standard Input (stdin)',
          beginner: '`input()` pauses and waits for the user to type something. If the input stream closes first, Python raises `EOFError`.',
          intermediate: 'Standard input streams and EOF handling.',
          advanced: 'EOF semantics on stdin.',
          review: 'Reading user input with `input()`',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/(ModuleNotFoundError|ImportError):/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Runtime',
        title: 'Module or library not found',
        location: loc,
        what: {
          beginner: 'Your code tried to `import` a library that is not installed in this sandbox or has a misspelled name.',
          intermediate: 'Python could not locate the requested module in `sys.path`.',
          advanced: `Import resolution failed: ${errLine}.`,
        },
        why: {
          beginner: 'Either the module name is spelled wrong, or that third-party package is not pre-installed in the sandbox.',
          intermediate: 'Module name typo or package not installed in the sandbox environment.',
          advanced: 'Import machinery could not find module spec in sandbox site-packages.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Double-check the spelling of the module name. If it is an external package not installed here, use built-in Python libraries instead.',
          intermediate: 'Verify module spelling; only standard library and pre-installed packages are available offline.',
          advanced: 'Check `sys.modules` / spelling; sandbox has no network access for `pip install`.',
        },
        assessmentHint: 'Check the exact spelling of the `import` statement.',
        learn: {
          concept: 'Modules & Imports',
          beginner: '`import` loads extra tools into your program. Only built-in and pre-installed libraries can be imported.',
          intermediate: 'Python module resolution and environment dependencies.',
          advanced: 'Python import system (`sys.path`).',
          review: 'Python standard library and import syntax',
        },
        technicalDetails: errLine,
      })
    );
  }

  return issues;
}

function analyzeGccLike(language, code, stderr, mode) {
  const issues = [];
  const lines = stderr.split(/\r?\n/);
  const diagRegex = /^(?:[^:\s]+):(\d+):(?:(\d+):)?\s*(fatal error|error|warning):\s*(.+)$/;
  const seen = new Set();

  for (const raw of lines) {
    const m = raw.match(diagRegex);
    if (!m) continue;
    const line = Number(m[1]);
    const col = m[2] ? Number(m[2]) : null;
    const severity = m[3];
    const msg = m[4].trim();
    const key = `${severity}:${line}:${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const isWarning = severity === 'warning';
    const loc = { line, column: col };
    const srcLine = getSourceLine(code, line);

    if (/expected\s*';'/.test(msg)) {
      const prevLine = getSourceLine(code, line - 1);
      issues.push(
        buildIssue(mode, {
          category: 'Syntax',
          title: 'Missing semicolon `;`',
          location: loc,
          what: {
            beginner: `The compiler expected a semicolon \`;\` at the end of a statement near line ${line}.`,
            intermediate: `Missing \`;\` statement terminator near line ${line}.`,
            advanced: `Parser expected \`;\` before token at ${line}:${col || 1}.`,
          },
          why: {
            beginner: `In ${language === 'cpp' ? 'C++' : 'C'}, every statement must end with \`;\`. Often the missing \`;\` is at the end of the previous line.`,
            intermediate: 'Statement terminator `;` was omitted on this or the preceding line.',
            advanced: 'Grammar recovery expected `;` after previous expression/declaration.',
          },
          whyConfidence: 'Confirmed',
          fix: {
            beginner: `Check line ${line} and line ${Math.max(1, line - 1)}, and add \`;\` at the end of the statement.`,
            intermediate: `Add the missing \`;\` at the end of the statement on line ${line} or ${Math.max(1, line - 1)}.`,
            advanced: 'Insert `;` at the end of the preceding statement.',
          },
          assessmentHint: `Look at the end of line ${Math.max(1, line - 1)} and line ${line}. Is a statement terminator missing?`,
          suggestedCode: prevLine && !prevLine.trim().endsWith(';') && !prevLine.trim().endsWith('{') ? `${prevLine.trimEnd()};` : null,
          learn: {
            concept: 'Statement Terminators (`;`)',
            beginner: 'C and C++ use a semicolon `;` to mark where one instruction ends, like a period at the end of a sentence.',
            intermediate: 'Semicolons delimit statements in C-family languages.',
            advanced: 'Lexical statement termination in C/C++.',
            review: 'Semicolon placement in C/C++',
          },
          technicalDetails: raw,
        })
      );
      continue;
    }

    const undeclared = msg.match(/'([^']+)'\s+(?:undeclared|was not declared in this scope)/);
    if (undeclared) {
      const ident = undeclared[1];
      const closest = findClosestIdentifier(ident, code, line);
      issues.push(
        buildIssue(mode, {
          category: 'Declaration',
          title: `Undeclared identifier '${ident}'`,
          location: loc,
          what: {
            beginner: `You used \`${ident}\`, but it has not been declared yet.`,
            intermediate: `Identifier \`${ident}\` is not declared in the current scope.`,
            advanced: `Name lookup failed for \`${ident}\` at ${line}:${col || 1}.`,
          },
          why: {
            beginner: closest
              ? `It may be a typo for \`${closest}\`, or you forgot to declare \`${ident}\` with its type (like \`int ${ident};\`) or include a header.`
              : `In ${language === 'cpp' ? 'C++' : 'C'}, every variable and function must be declared (with a type or header like \`#include <stdio.h>\`) before you use it.`,
            intermediate: closest
              ? `Possible misspelling/case mismatch of \`${closest}\`, or missing declaration/header.`
              : 'Variable/function was not declared in scope or required header was not included.',
            advanced: 'Unqualified lookup failed; check declaration order, namespace (`std::`), or missing `#include`.',
          },
          whyConfidence: closest ? 'Possible' : 'Confirmed',
          fix: {
            beginner: closest
              ? `Change \`${ident}\` to \`${closest}\`, or declare \`${ident}\` before using it.`
              : `Declare \`${ident}\` before line ${line} (for example, \`int ${ident};\`), or add the needed \`#include\` at the top.`,
            intermediate: closest
              ? `Correct spelling to \`${closest}\` or declare \`${ident}\` in scope.`
              : `Add a declaration for \`${ident}\` or include its header.`,
            advanced: 'Check declaration order, scope, and header/namespace qualification.',
          },
          assessmentHint: closest
            ? `Check the spelling/casing of \`${ident}\` against names declared above.`
            : `Did you declare \`${ident}\` with a type or include its header file?`,
          suggestedCode: closest && srcLine ? srcLine.replace(new RegExp(`\\b${ident}\\b`), closest) : null,
          learn: {
            concept: 'Variable Declaration & Headers',
            beginner: 'C/C++ requires you to declare variables with a type (like `int` or `double`) before using them.',
            intermediate: 'Static declaration and header inclusion in C/C++.',
            advanced: 'Two-phase/lexical name lookup and header prototypes.',
            review: 'Declaring variables and `#include` headers',
          },
          technicalDetails: raw,
        })
      );
      continue;
    }

    if (isWarning) {
      issues.push(
        buildIssue(mode, {
          category: 'Warning',
          isWarning: true,
          title: 'Compiler warning',
          location: loc,
          what: {
            beginner: `The compiler noticed a potential issue on line ${line}, though it may still run.`,
            intermediate: `Compiler warning: ${msg}`,
            advanced: `Diagnostic warning at ${line}:${col || 1}: ${msg}`,
          },
          why: {
            beginner: 'Warnings point out risky code (like an unused variable or mismatched format specifier) that could cause bugs later.',
            intermediate: 'The compiler flagged a non-fatal construct that may indicate a bug.',
            advanced: `Compiler warning flag triggered: ${msg}`,
          },
          whyConfidence: 'Confirmed',
          fix: {
            beginner: 'Review this line to see if it matches what you intended.',
            intermediate: `Address the warning: ${msg}`,
            advanced: `Resolve diagnostic at ${line}:${col || 1}.`,
          },
          assessmentHint: 'Read the warning message and check if the types or variables on that line match.',
          learn: {
            concept: 'Compiler Warnings',
            beginner: 'Warnings are not errors, but fixing them helps prevent hidden bugs.',
            intermediate: 'Static diagnostics help catch subtle bugs early.',
            advanced: 'Compiler warning diagnostics.',
            review: 'Clean, warning-free code practices',
          },
          technicalDetails: raw,
        })
      );
      continue;
    }

    issues.push(
      buildIssue(mode, {
        category: 'Compilation',
        title: 'Compilation error',
        location: loc,
        what: {
          beginner: `The compiler found an error on line ${line}: ${msg}`,
          intermediate: `Compilation failed at line ${line}: ${msg}`,
          advanced: `${severity} at ${line}:${col || 1}: ${msg}`,
        },
        why: {
          beginner: 'The code breaks one of the language rules at this line.',
          intermediate: msg,
          advanced: raw,
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: `Check line ${line} carefully for typos, missing symbols, or mismatched types.`,
          intermediate: `Fix the reported issue on line ${line}: ${msg}`,
          advanced: `Inspect line ${line} and surrounding declarations.`,
        },
        assessmentHint: `Inspect line ${line} and compare it with the message: "${msg}".`,
        learn: {
          concept: 'Compilation',
          beginner: 'C and C++ must be compiled (translated into machine code) before they can run.',
          intermediate: 'Compile-time syntax and semantic checks.',
          advanced: 'Compiler front-end diagnostics.',
          review: 'Reading compiler line/column diagnostics',
        },
        technicalDetails: raw,
      })
    );
  }

  if (issues.length === 0 && /undefined reference to/i.test(stderr)) {
    const lineMatch = stderr.match(/undefined reference to\s+[`'"]?([^'"\r\n]+)[`'"]?/i);
    issues.push(
      buildIssue(mode, {
        category: 'Compilation',
        title: `Linker error: undefined reference to '${lineMatch ? lineMatch[1] : 'symbol'}'`,
        what: {
          beginner: 'Your code compiled, but the linker could not find the definition of a function or `main()`.',
          intermediate: 'Linker failed to resolve an external symbol reference.',
          advanced: `ld returned undefined reference for ${lineMatch ? lineMatch[1] : 'symbol'}.`,
        },
        why: {
          beginner: 'Either `main()` is missing/misspelled, or you declared a function without writing its body.',
          intermediate: 'A referenced function or `main` entry point has no compiled definition.',
          advanced: 'Object file symbol resolution failed during linking.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Make sure you have `int main()` spelled correctly and every function you call has a body `{ ... }`.',
          intermediate: 'Ensure `main` and all called functions are defined.',
          advanced: 'Verify symbol definitions and linkage.',
        },
        assessmentHint: 'Check whether `main()` or one of your functions is declared without a `{ ... }` body.',
        learn: {
          concept: 'Linking & Function Definitions',
          beginner: 'Declaring a function tells the compiler it exists; defining it `{ ... }` provides the actual code.',
          intermediate: 'Compilation vs. linking stages.',
          advanced: 'Symbol resolution in the linker.',
          review: 'Function declarations vs. definitions',
        },
        technicalDetails: stderr.trim(),
      })
    );
  }

  return issues;
}

function analyzeJava(code, stderr, mode) {
  const issues = [];
  const lines = stderr.split(/\r?\n/);
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/Main\.java:(\d+):\s*(error|warning):\s*(.+)$/);
    if (m) {
      const line = Number(m[1]);
      const isWarning = m[2] === 'warning';
      const msg = m[3].trim();
      const key = `${line}:${msg}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let col = null;
      if (i + 2 < lines.length && /^\s*\^/.test(lines[i + 2])) {
        col = lines[i + 2].indexOf('^') + 1;
      }
      const loc = { line, column: col };

      if (/cannot find symbol/.test(msg)) {
        const symLine = lines.slice(i + 1, i + 5).find((l) => /symbol:\s*/.test(l));
        const sym = symLine ? symLine.replace(/.*symbol:\s*/, '').trim() : '';
        issues.push(
          buildIssue(mode, {
            category: 'Declaration',
            title: 'Cannot find symbol',
            location: loc,
            what: {
              beginner: `Java does not recognize a name (${sym || 'variable, method, or class'}) on line ${line}.`,
              intermediate: `Unresolved symbol (${sym || 'identifier'}) at line ${line}.`,
              advanced: `javac symbol resolution failed at line ${line}: ${sym}.`,
            },
            why: {
              beginner: 'This usually happens because of a spelling/capitalization mistake, a missing variable declaration, or a missing `import` statement.',
              intermediate: 'Identifier is undeclared, misspelled (case-sensitive), or missing an import.',
              advanced: 'Symbol not found in scope or imported packages.',
            },
            whyConfidence: 'Confirmed',
            fix: {
              beginner: 'Check the exact spelling and capitalization, make sure the variable is declared with a type, or add the needed `import` at the top.',
              intermediate: 'Verify spelling/case, declaration, and `import` statements.',
              advanced: 'Inspect symbol scope and imports.',
            },
            assessmentHint: 'Check spelling, capitalization, and whether the variable or `import` is declared.',
            learn: {
              concept: 'Java Declarations & Case Sensitivity',
              beginner: 'Java is strictly case-sensitive (`System` is not `system`) and requires every variable to have a declared type.',
              intermediate: 'Static typing and symbol resolution in Java.',
              advanced: 'javac name and type resolution.',
              review: 'Variable declarations and Java `import` statements',
            },
            technicalDetails: lines.slice(i, i + 4).join('\n'),
          })
        );
        continue;
      }

      if (/';' expected/.test(msg)) {
        const srcLine = getSourceLine(code, line);
        issues.push(
          buildIssue(mode, {
            category: 'Syntax',
            title: 'Missing semicolon `;`',
            location: loc,
            what: {
              beginner: `Java expected a semicolon \`;\` on line ${line}.`,
              intermediate: `Missing \`;\` statement terminator at line ${line}.`,
              advanced: `javac parser expected \`;\` at ${line}:${col || 1}.`,
            },
            why: {
              beginner: 'Every Java statement must end with `;`.',
              intermediate: 'Statement terminator `;` was omitted.',
              advanced: 'Semicolon delimiter missing.',
            },
            whyConfidence: 'Confirmed',
            fix: {
              beginner: `Add \`;\` at the end of the statement on line ${line}.`,
              intermediate: `Append \`;\` to the statement on line ${line}.`,
              advanced: `Insert \`;\` at ${line}:${col || 1}.`,
            },
            assessmentHint: `Check the end of line ${line} for a missing \`;\`.`,
            suggestedCode: srcLine && !srcLine.trim().endsWith(';') ? `${srcLine.trimEnd()};` : null,
            learn: {
              concept: 'Java Statement Syntax',
              beginner: 'Java statements end with `;` so the compiler knows where one instruction finishes.',
              intermediate: 'Statement termination in Java.',
              advanced: 'Java grammar statement delimiters.',
              review: 'Semicolons and braces in Java',
            },
            technicalDetails: lines[i],
          })
        );
        continue;
      }

      issues.push(
        buildIssue(mode, {
          category: isWarning ? 'Warning' : 'Compilation',
          isWarning,
          title: isWarning ? 'Java compiler warning' : 'Java compilation error',
          location: loc,
          what: {
            beginner: `Java found a problem on line ${line}: ${msg}`,
            intermediate: `${isWarning ? 'Warning' : 'Error'} at line ${line}: ${msg}`,
            advanced: `javac ${m[2]} at ${line}:${col || 1}: ${msg}`,
          },
          why: {
            beginner: 'The code breaks a Java syntax or type rule on this line.',
            intermediate: msg,
            advanced: lines[i],
          },
          whyConfidence: 'Confirmed',
          fix: {
            beginner: `Inspect line ${line} and fix the reported issue (${msg}).`,
            intermediate: `Resolve at line ${line}: ${msg}`,
            advanced: `Fix diagnostic at ${line}:${col || 1}.`,
          },
          assessmentHint: `Check line ${line} for the issue described: "${msg}".`,
          learn: {
            concept: 'Java Compilation',
            beginner: 'Java checks your code for syntax and type errors before running it.',
            intermediate: 'Static compilation checks in Java.',
            advanced: 'javac diagnostics.',
            review: 'Java syntax and type rules',
          },
          technicalDetails: lines[i],
        })
      );
    }
  }

  // Runtime Java exceptions
  const rtMatch = stderr.match(/Exception in thread "[^"]+"\s+([A-Za-z0-9_.]+)(?::\s*(.*))?/);
  if (rtMatch) {
    const exc = rtMatch[1].split('.').pop();
    const detail = (rtMatch[2] || '').trim();
    const lineMatch = stderr.match(/at Main\.[^(]+\(Main\.java:(\d+)\)/);
    const loc = lineMatch ? { line: Number(lineMatch[1]), column: null } : null;
    issues.push(
      buildIssue(mode, {
        category: exc === 'InputMismatchException' || exc === 'NoSuchElementException' ? 'Input' : 'Runtime',
        secondaryCategories: ['Runtime'],
        title: `Java runtime exception: ${exc}`,
        location: loc,
        what: {
          beginner: `Your Java program compiled, but crashed while running with \`${exc}\`${detail ? ` (${detail})` : ''}.`,
          intermediate: `Runtime exception \`${exc}\` thrown${loc ? ` at line ${loc.line}` : ''}.`,
          advanced: `Unhandled ${rtMatch[1]}${detail ? `: ${detail}` : ''}${loc ? ` at Main.java:${loc.line}` : ''}.`,
        },
        why: {
          beginner:
            exc === 'NullPointerException'
              ? 'You tried to use an object variable that is `null` (empty/not initialized).'
              : exc === 'ArrayIndexOutOfBoundsException'
                ? 'You tried to access an array position that does not exist (arrays start at 0).'
                : exc === 'InputMismatchException' || exc === 'NoSuchElementException'
                  ? 'The input provided did not match what `Scanner` expected (e.g., text instead of an integer, or missing input).'
                  : 'An invalid operation happened while the program was running.',
          intermediate: `Unhandled ${exc} occurred during execution.`,
          advanced: `JVM threw ${rtMatch[1]} on the main thread.`,
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: loc
            ? `Look at line ${loc.line} and check the values or input being used right before the crash.`
            : 'Check the stack trace line number and inspect the values/input used there.',
          intermediate: `Inspect ${loc ? `Main.java:${loc.line}` : 'the stack trace'} and guard against invalid state or input.`,
          advanced: 'Trace variables at the throwing frame and add precondition checks.',
        },
        assessmentHint: `Look at what happened at ${loc ? `line ${loc.line}` : 'the failing line'} while the program was running.`,
        learn: {
          concept: 'Runtime Exceptions in Java',
          beginner: 'Even if code compiles, invalid values or missing objects can cause runtime exceptions when the program runs.',
          intermediate: 'Compile-time vs. runtime errors and exception handling.',
          advanced: 'JVM exception propagation and stack traces.',
          review: 'Null checks, array bounds, and `Scanner` input',
        },
        technicalDetails: stderr.trim().split(/\r?\n/).slice(0, 5).join('\n'),
      })
    );
  }

  return issues;
}

function analyzeJavascript(code, stderr, mode) {
  const issues = [];
  const lines = stderr.split(/\r?\n/);
  const locMatch = stderr.match(/main\.js:(\d+)(?::(\d+))?/);
  const loc = locMatch ? { line: Number(locMatch[1]), column: locMatch[2] ? Number(locMatch[2]) : null } : null;
  const errLine = lines.find((l) => /^(SyntaxError|ReferenceError|TypeError|RangeError):/.test(l.trim())) || '';

  if (/ReferenceError:\s*([^\s]+)\s+is not defined/.test(errLine)) {
    const ident = errLine.match(/ReferenceError:\s*([^\s]+)\s+is not defined/)[1];
    const closest = findClosestIdentifier(ident, code, loc ? loc.line : null);
    const srcLine = loc ? getSourceLine(code, loc.line) : null;
    issues.push(
      buildIssue(mode, {
        category: 'Declaration',
        secondaryCategories: ['Runtime'],
        title: `Undefined variable '${ident}'`,
        location: loc,
        what: {
          beginner: `You used \`${ident}\`, but it has not been declared yet.`,
          intermediate: `ReferenceError: \`${ident}\` is not defined in scope.`,
          advanced: `V8 threw ReferenceError for undeclared identifier \`${ident}\`.`,
        },
        why: {
          beginner: closest
            ? `It looks like \`${ident}\` might be a typo for \`${closest}\`, or you forgot to declare it with \`let\` or \`const\`.`
            : `Either \`${ident}\` was not declared with \`let\`/\`const\`, or it was misspelled.`,
          intermediate: closest
            ? `Likely a typo for \`${closest}\` or missing declaration.`
            : 'Identifier is not bound in lexical scope.',
          advanced: 'Lexical environment lookup failed (undeclared or TDZ).',
        },
        whyConfidence: closest ? 'Possible' : 'Confirmed',
        fix: {
          beginner: closest
            ? `Rename \`${ident}\` to \`${closest}\`, or declare \`let ${ident} = ...\` before using it.`
            : `Declare \`${ident}\` with \`let\` or \`const\` before this line.`,
          intermediate: closest
            ? `Fix typo to \`${closest}\` or declare \`${ident}\`.`
            : `Declare \`${ident}\` in scope before use.`,
          advanced: 'Check lexical scope, TDZ (`let`/`const`), and exact spelling.',
        },
        assessmentHint: closest
          ? `Check the spelling/casing of \`${ident}\` compared to variables declared above.`
          : `Did you declare \`${ident}\` with \`let\` or \`const\` before using it?`,
        suggestedCode: closest && srcLine ? srcLine.replace(new RegExp(`\\b${ident}\\b`), closest) : null,
        learn: {
          concept: 'Variable Declarations (`let` / `const`)',
          beginner: 'Declare variables with `let` or `const` before using them, and watch capitalization.',
          intermediate: 'Lexical scoping and variable declarations in JavaScript.',
          advanced: 'Scope chain and Temporal Dead Zone.',
          review: '`let`, `const`, and variable scope',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/SyntaxError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Syntax',
        title: 'JavaScript syntax error',
        location: loc,
        what: {
          beginner: 'JavaScript could not understand the syntax of your code.',
          intermediate: `SyntaxError: ${errLine.replace('SyntaxError:', '').trim()}`,
          advanced: `V8 parser failed: ${errLine}`,
        },
        why: {
          beginner: 'A bracket `()`, brace `{}`, quote, or comma may be missing or in the wrong place.',
          intermediate: 'Unexpected token or unclosed delimiter prevented parsing.',
          advanced: 'Parsing failed at the reported token.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Check the flagged line and the line above it for missing `{ }`, `( )`, or quotes.',
          intermediate: 'Inspect the flagged line for unmatched delimiters or invalid tokens.',
          advanced: 'Verify token grammar and delimiter balance.',
        },
        assessmentHint: 'Check matching `{ }`, `( )`, and quotes near the flagged line.',
        learn: {
          concept: 'JavaScript Syntax',
          beginner: 'Every opening `(`, `{`, or quote needs a matching closing symbol.',
          intermediate: 'Parse-time syntax validation in JavaScript.',
          advanced: 'ECMAScript grammar parsing.',
          review: 'Brackets, braces, and quotes in JavaScript',
        },
        technicalDetails: errLine,
      })
    );
  } else if (/TypeError:/.test(errLine)) {
    issues.push(
      buildIssue(mode, {
        category: 'Type',
        secondaryCategories: ['Runtime'],
        title: 'JavaScript type error',
        location: loc,
        what: {
          beginner: 'You tried to use a value in a way that its type does not support (for example, reading a property of `undefined`, or calling something that is not a function).',
          intermediate: `TypeError: ${errLine.replace('TypeError:', '').trim()}`,
          advanced: `V8 threw ${errLine}`,
        },
        why: {
          beginner: 'A variable was `undefined`, `null`, or not a function when this line ran.',
          intermediate: 'Target value was `null`/`undefined` or not callable.',
          advanced: 'Runtime type guard failed on property access or call.',
        },
        whyConfidence: 'Confirmed',
        fix: {
          beginner: 'Check that the variable has a real value (not `undefined` or `null`) before using it.',
          intermediate: 'Verify the value is defined and of the expected type before accessing properties or calling it.',
          advanced: 'Inspect runtime value/type at the throwing frame.',
        },
        assessmentHint: 'Which variable on this line might be `undefined` or not a function?',
        learn: {
          concept: 'JavaScript Types & `undefined`',
          beginner: 'If a variable has no value yet, it is `undefined`, and you cannot read properties from it.',
          intermediate: 'Null/undefined guards and dynamic typing in JS.',
          advanced: 'JavaScript runtime type checks.',
          review: 'Checking for `undefined` and `null`',
        },
        technicalDetails: errLine,
      })
    );
  }

  return issues;
}

function explainErrors({ language, code = '', stderr = '', stdout = '', exitCode = 0, mode = 'beginner' }) {
  const m = normalizeMode(mode);
  const cleanStderr = String(stderr || '').trim();
  const cleanStdout = String(stdout || '').trim();
  const hasError = exitCode !== 0 || cleanStderr.length > 0;

  if (!hasError) {
    return { mode: m, language, hasErrors: false, issues: [] };
  }

  // Check execution / memory limits first
  if (exitCode === 124 || /Execution timed out/i.test(cleanStderr)) {
    return {
      mode: m,
      language,
      hasErrors: true,
      issues: [
        buildIssue(m, {
          category: 'Execution',
          title: 'Program timed out',
          what: {
            beginner: 'Your program took too long to finish and was stopped automatically.',
            intermediate: 'Execution exceeded the sandbox time limit.',
            advanced: 'Process terminated with timeout (exit 124 / SIGKILL).',
          },
          why: {
            beginner: 'This usually happens because of an infinite loop (a `while` or `for` loop that never ends) or waiting for input that never arrived.',
            intermediate: 'Likely an infinite loop, excessive recursion, or blocking stdin read.',
            advanced: 'Wall-clock execution limit exceeded.',
          },
          whyConfidence: 'Possible',
          fix: {
            beginner: 'Check your loops to make sure the condition eventually becomes false, and make sure you are not waiting forever for input.',
            intermediate: 'Verify loop termination conditions and input handling.',
            advanced: 'Audit loop invariants and blocking I/O.',
          },
          assessmentHint: 'Look at your loops—is there a case where the loop condition never stops?',
          learn: {
            concept: 'Loop Termination',
            beginner: 'Every loop needs a clear stopping condition that is guaranteed to be reached.',
            intermediate: 'Termination conditions and time complexity.',
            advanced: 'Bounded execution and loop invariants.',
            review: 'Loop conditions (`while` / `for`)',
          },
          technicalDetails: cleanStderr || `Process exited with code ${exitCode}`,
        }),
      ],
    };
  }

  if (exitCode === 139 || /Segmentation fault/i.test(cleanStderr)) {
    return {
      mode: m,
      language,
      hasErrors: true,
      issues: [
        buildIssue(m, {
          category: 'Memory',
          secondaryCategories: ['Runtime'],
          title: 'Segmentation fault (invalid memory access)',
          what: {
            beginner: 'Your program tried to read or write memory it does not own and crashed.',
            intermediate: 'Segmentation fault (SIGSEGV / exit 139) due to invalid memory access.',
            advanced: 'Process received SIGSEGV (exit 139).',
          },
          why: {
            beginner: 'Common causes are going past the end of an array, using an uninitialized or `NULL` pointer, or infinite recursion.',
            intermediate: 'Out-of-bounds array access, null/dangling pointer dereference, or stack overflow.',
            advanced: 'Invalid virtual memory access or stack overflow.',
          },
          whyConfidence: 'Possible',
          fix: {
            beginner: 'Check array sizes, pointer initializations, and `scanf` `&` address operators.',
            intermediate: 'Audit array bounds, pointer validity, and recursion depth.',
            advanced: 'Trace pointer dereferences and array indices.',
          },
          assessmentHint: 'Check all array indices and pointers—could one be `NULL` or past the end of the array?',
          learn: {
            concept: 'Memory Safety & Bounds',
            beginner: 'Arrays and pointers only let you access memory that has been allocated for your program.',
            intermediate: 'Pointer safety and array bounds in C/C++.',
            advanced: 'Virtual memory protection and SIGSEGV.',
            review: 'Pointers, `NULL` checks, and array bounds',
          },
          technicalDetails: cleanStderr || `Process exited with code ${exitCode}`,
        }),
      ],
    };
  }

  let issues = [];
  if (language === 'python') issues = analyzePython(code, cleanStderr, m);
  else if (language === 'c' || language === 'cpp') issues = analyzeGccLike(language, code, cleanStderr, m);
  else if (language === 'java') issues = analyzeJava(code, cleanStderr, m);
  else if (language === 'javascript') issues = analyzeJavascript(code, cleanStderr, m);

  if (issues.length === 0 && cleanStderr.length > 0) {
    // Safe fallback for Unknown errors (never invent causes or locations)
    issues.push(
      buildIssue(m, {
        category: 'Unknown',
        title: 'Execution reported an error',
        what: {
          beginner: 'The compiler or runtime reported an issue, but the exact cause could not be automatically pinpointed from the message alone.',
          intermediate: 'Unclassified compiler/runtime diagnostic.',
          advanced: `Unmatched diagnostic (exit code ${exitCode}).`,
        },
        why: {
          beginner: 'The error message does not match a single specific pattern, so I cannot confirm the exact cause without guessing.',
          intermediate: 'Insufficient pattern evidence to confirm a single root cause.',
          advanced: 'Diagnostic did not match known language-specific rules.',
        },
        whyConfidence: 'Possible',
        fix: {
          beginner: 'Read the Technical Details below carefully, check the last line you edited, and test with a smaller piece of code.',
          intermediate: 'Inspect the technical diagnostic below and isolate the failing statement.',
          advanced: 'Review full stderr output and test minimal reproduction.',
        },
        assessmentHint: 'Check the Technical Details below and look at the line or symbol mentioned.',
        learn: {
          concept: 'Systematic Debugging',
          beginner: 'When an error is unfamiliar, read the message line by line and test small parts of your code to narrow it down.',
          intermediate: 'Isolating defects via minimal reproduction.',
          advanced: 'Differential debugging.',
          review: 'Reading error output and testing small sections',
        },
        technicalDetails: cleanStderr || cleanStdout || `Exit code ${exitCode}`,
      })
    );
  }

  // Sort: root errors (priority 1), secondary (2), warnings (3)
  issues.sort((a, b) => a.priority - b.priority);

  return {
    mode: m,
    language,
    hasErrors: issues.some((i) => !i.isWarning),
    issues,
  };
}

module.exports = {
  explainErrors,
  normalizeMode,
  redactSensitive,
};
