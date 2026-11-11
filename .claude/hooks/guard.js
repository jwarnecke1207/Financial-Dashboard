// PreToolUse guard: the owner's "never" rules (CLAUDE.md ground rules), enforced on every tool call instead of only written down.
//  - nothing on the X: drive (read, list, search, write, or a command that names it)
//  - no SELECT * on users from a command (password hashes); the app's own code is not checked here
//  - never print or read secrets (environment secrets, .env files, docker inspect); never run set-secret.ps1 (the owner does)
//  - deploy.ps1 runs only within 2 hours of the owner saying "go" (recorded by go.js from the owner's own message)
// Blocks with exit code 2; the reason goes back to Claude. Fails closed (settings: onFailure "block").
const fs = require('fs'), path = require('path');
let raw = ''; process.stdin.on('data', (d) => (raw += d)).on('end', () => {
  const ev = JSON.parse(raw || '{}'), tool = ev.tool_name || '', ti = ev.tool_input || {};
  const cmd = typeof ti.command === 'string' ? ti.command : '';
  const paths = [ti.file_path, ti.path, ti.notebook_path, ti.pattern, ti.glob].filter((x) => typeof x === 'string');
  const all = [cmd, ...paths].join('\n');
  const block = (why) => { process.stderr.write(`Blocked by the project guard (.claude/hooks/guard.js): ${why}`); process.exit(2); };

  // 1. the X: drive (C:\... is fine; X:\ or Git Bash's /x/ is not)
  if (/(^|[\s"'`(=,;|&<>])[xX]:[\\/]/.test(all) || /(^|[\s"'`(=,;|&<>])\/[xX]\//.test(all) || paths.some((p) => /^[xX]:/.test(p) || /^\/[xX](\/|$)/.test(p)))
    return block('the X: drive is off limits. Ask the owner for a local copy of the file instead.');

  // the "go" record can only be written by the hook, never by a tool call
  if (/user-said-go/i.test(all)) return block("the deploy approval file is written only from the owner's own message.");

  if (cmd) {
    // 2. SELECT * on users from a command
    if (/select\s+(?:\w+\.)?\*\s+from\s+users\b/i.test(cmd)) return block('never SELECT * on users (password hashes). Name the columns you need.');
    // 3. secrets: printing the environment, expanding a secret, reading .env files, docker inspect
    if (/(^|[\s;&|(])(printenv|env|set|Get-ChildItem\s+env:|gci\s+env:|dir\s+env:)\s*($|[|;&>)])/i.test(cmd)) return block('printing the environment can show secrets.');
    if (/\$\{?[A-Z0-9_]*(SECRET|PASSWORD|API_KEY|APP_PASSWORD|TOKEN|PRIVATE_KEY)[A-Z0-9_]*\b/.test(cmd) || /\$env:[A-Za-z0-9_]*(secret|password|key|token)/i.test(cmd))
      return block('that would read or print a secret. The owner sets secrets with azure\\set-secret.ps1.');
    if (/\bdocker\s+(inspect|compose\s+config)\b|\bdocker\s+exec\b[^\n]*\b(env|printenv)\b/i.test(cmd)) return block('docker inspect / config / env shows the server secrets.');
    if (/(cat|type|less|more|head|tail|Get-Content|gc|sed|awk|grep|rg|strings|cp|scp)\b[^\n|;&]*(^|[\s"'\/\\])\.env\b/i.test(cmd) || /(^|[\s"'\/\\])\.env\b[^\n]*\|/.test(cmd))
      return block('.env files hold secrets.');
    // 4. set-secret.ps1 is the owner's to run
    if (/(-File\b|&\s*|powershell|pwsh|\.[\\/]azure[\\/])[^\n]*set-secret\.ps1/i.test(cmd)) return block('only the owner runs set-secret.ps1 (it asks for the secret with the typing hidden).');
    // 5. deploy only after "go"
    if (/(-File\b|&\s*|powershell|pwsh|\.[\\/]azure[\\/])[^\n]*deploy\.ps1/i.test(cmd)) {
      const f = path.join(process.env.CLAUDE_PROJECT_DIR || process.cwd(), '.claude', 'state', 'user-said-go.json');
      let at = 0; try { at = JSON.parse(fs.readFileSync(f, 'utf8')).at || 0; } catch { /* never said */ }
      if (Date.now() - at > 2 * 3600e3) return block('deploying needs the owner\'s "go" first (none in the last 2 hours). Show what changed, test it, then ask.');
    }
  }
  // reading a secrets file with the Read tool
  if (tool === 'Read' && paths.some((p) => /(^|[\\/])\.env$|\.(pem|key)$|[\\/]id_(rsa|ed25519)$/i.test(p))) return block('that file holds secrets.');
  process.exit(0);
});
