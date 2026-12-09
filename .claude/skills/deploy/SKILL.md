---
name: deploy
description: Put the dashboard live on the Azure server and confirm it took, then save it to GitHub. Use only after the owner has said "go" for the changes (the project guard refuses deploy.ps1 otherwise).
---

# Deploy the dashboard

Only after the owner said **"go"** in their own message for these changes. The guard hook (`.claude/hooks/guard.js`) refuses
`deploy.ps1` unless they did within the last 2 hours; never try to get around it.

0. **From main only** (owner, 2026-12-09: the work-in-progress area). Everyone who edits works in the `wip` branch; main only ever
   holds finished work, the only thing deployed. deploy.ps1 refuses any branch but main. "Go" means the work is finished:
   commit it on wip and `git push origin wip`, then `git checkout main; git pull --ff-only; git merge wip` (a conflict: stop and tell
   the owner in plain words; never force anything), then steps 1-4 from main. Afterwards `git checkout wip; git merge main; git push
   origin wip` so the next work starts from what's live. Nothing new in wip, just deploying what's on GitHub: on main, `git pull --ff-only`.
1. **Checks pass.** deploy.ps1 also runs the access and Money tests (`server/test/access.test.ts`) first and stops if any fail: read the
   failure, fix the code (or, if a rule changed on purpose, the test). Add `-SkipTests` only for a change that can't affect who sees
   what (wording, a menu name, colours, layout); anything touching the server, pages' data, access or logins runs them (owner, 2026-11-12).
   The Stop hook runs the code checks, but run them now if code changed since: `cd server && npx tsc --noEmit`, and
   `node --check` on the largest `<script>` of `server/web/index.html`.
   **Bring in everything that's live first.** Other sessions deploy from other copies. deploy.ps1 stops if GitHub has changes this copy
   lacks, or if the live version (written on the VM in /srv/bobcat/deployed-commit by each deploy) isn't in this copy (owner, 2026-11-17,
   after two deploys took another session's change off the site). When it stops: `git pull --rebase` (commit your own work first), re-run
   the checks, deploy again. Never use `-SkipGitCheck` unless GitHub itself is down and the owner agrees. Push right after every deploy.
2. **Deploy** with the PowerShell tool (not Bash: Git Bash's tar reads `C:` as a remote host):
   `Set-Location "<project folder>"; powershell -ExecutionPolicy Bypass -File .\azure\deploy.ps1`
   It must end with `Dashboard is up` and `/health -> ok=True`. If it errors, read the error and run it once more; don't
   change anything on the server by hand.
3. **Confirm it's live:** `curl -s https://bobcat-dashboard.southcentralus.cloudapp.azure.com/version` (a new hash when
   index.html changed), and grep the live HTML for something the change added. For a server-only change, look at the
   start-up log: `ssh -i <azure/vm.json sshKey> <adminUser>@<host> "sudo docker logs --since 10m bobcat-app-1 2>&1 | tail"`
   (it should show `Time entry API listening` and no errors). Never `docker inspect` (shows secrets).
4. **Save to GitHub:** `git add` only the files this change touched (never `*.db`, `*.xlsx`, employee files), commit with a
   plain-words message ending with the Co-Authored-By line, `git push origin main` (origin pushes to both GitHub copies), then
   bring wip up to date (step 0).
5. **Tell the owner** in plain words: it's live, what they'll notice, and anything they need to do. Then update
   HANDOFF.md / memory if a business rule changed.
