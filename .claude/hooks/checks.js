// Stop hook: the checks run by hand after every change (CLAUDE.md "Editing and checking"), now automatic before Claude finishes.
// Only when the code changed since the last time they passed:
//  - server .ts changed     -> npx tsc --noEmit
//  - web/index.html changed -> node --check on its largest <script>, exactly one __BOBCAT_VERSION__
//  - any of them changed    -> no backspace characters (a shell heredoc turning \b into one)
// A failure exits 2: the reason goes back to Claude, which keeps working until they pass.
const fs = require('fs'), path = require('path'), os = require('os'), { execSync } = require('child_process');
const root = process.env.CLAUDE_PROJECT_DIR || process.cwd(), server = path.join(root, 'server');
const stampFile = path.join(root, '.claude', 'state', 'checks-ok.json');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.ts$/.test(e.name) ? [path.join(d, e.name)] : []));
let raw = ''; process.stdin.on('data', (x) => (raw += x)).on('end', () => {
  let stamp = 0; try { stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8')).at || 0; } catch { /* first run */ }
  const html = path.join(server, 'web', 'index.html');
  const ts = walk(path.join(server, 'src')).filter((f) => fs.statSync(f).mtimeMs > stamp);
  const htmlChanged = fs.existsSync(html) && fs.statSync(html).mtimeMs > stamp;
  if (!ts.length && !htmlChanged) process.exit(0); // nothing changed: nothing to check
  const started = Date.now(), fails = [];
  for (const f of [...ts, ...(htmlChanged ? [html] : [])]) if (fs.readFileSync(f).includes(0x08)) fails.push(`${path.relative(root, f)} has a backspace character (a shell turned \\b into one)`);
  if (ts.length) {
    try { execSync('npx tsc --noEmit', { cwd: server, stdio: 'pipe', timeout: 150e3 }); }
    catch (e) { fails.push('TypeScript errors (npx tsc --noEmit):\n' + String(e.stdout || e.message).split('\n').slice(0, 15).join('\n')); }
  }
  if (htmlChanged) {
    const s = fs.readFileSync(html, 'utf8');
    const n = (s.match(/__BOBCAT_VERSION__/g) || []).length; if (n !== 1) fails.push(`index.html must have exactly one __BOBCAT_VERSION__ (it has ${n})`);
    const big = [...s.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0] || '';
    const tmp = path.join(os.tmpdir(), `bobcat-check-${process.pid}.js`); fs.writeFileSync(tmp, big);
    try { execSync(`node --check "${tmp}"`, { stdio: 'pipe' }); }
    catch (e) { fails.push('index.html script does not parse (node --check):\n' + String(e.stderr || e.message).split('\n').slice(0, 8).join('\n')); }
    finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
  }
  if (fails.length) { process.stderr.write('The post-change checks failed. Fix these before finishing:\n- ' + fails.join('\n- ')); process.exit(2); }
  fs.mkdirSync(path.dirname(stampFile), { recursive: true }); fs.writeFileSync(stampFile, JSON.stringify({ at: started }));
  process.exit(0);
});
