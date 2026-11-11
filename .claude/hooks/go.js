// UserPromptSubmit: when the owner's own message says "go" (or /deploy), record the time, so guard.js lets deploy.ps1 run for 2 hours.
// Only the owner's typed message reaches this hook; Claude can't write the record (guard.js blocks any tool call that names it).
const fs = require('fs'), path = require('path');
let raw = ''; process.stdin.on('data', (d) => (raw += d)).on('end', () => {
  const p = String(JSON.parse(raw || '{}').prompt || '').trim();
  // "go", "go.", "yes go", "ok go", "go. and then fix ...", "go and fix ...", "... go", "/deploy"
  if (/^\s*((yes|ok|okay|sure)[,.!]?\s+)?go\b/i.test(p) || /\bgo\s*[.!]?\s*$/i.test(p) || /^\/deploy\b/i.test(p)) {
    const dir = path.join(process.env.CLAUDE_PROJECT_DIR || process.cwd(), '.claude', 'state');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'user-said-go.json'), JSON.stringify({ at: Date.now(), said: p.slice(0, 120) }));
  }
  process.exit(0);
});
