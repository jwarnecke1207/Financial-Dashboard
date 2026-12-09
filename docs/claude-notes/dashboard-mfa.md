---
name: dashboard-mfa
description: "Two-step sign-in (TOTP) required for EVERY dashboard login since 2026-11-02, plus a 5-try/15-min lockout; phone app grace switch until the new app is installed"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-02T18:39:45.355Z
---

The user asked for MFA for everyone and a lockout on 2026-11-02 ("Everyone needs MFA").
- Server: src/mfa.ts (TOTP RFC 6238, the secret AES-GCM sealed with a key from JWT_SECRET, 10 SHA-256 backup codes, 30-day remembered-device pass with mfa_version, lockout, login_attempts log, phone-app grace) and src/routes/auth.ts (POST /auth/login, then /auth/mfa).
- Tokens carry amr "mfa" or "grace"; requireAuth refuses tokens without amr, so anything signed before MFA is refused. Test tokens must now be signed with amr:'mfa'.
- The web page and the new phone app send X-Bobcat-MFA: 1. Without that header it's treated as the old phone app: allowed (password only, amr grace) only while meta mfa_phone_grace is on (default on) AND the login has field pages only (no payroll/office pages, not "every company").
  - Live 2026-11-02: 867 employee logins qualify. 8 full-access, 10 superintendents (their default includes Payroll view) and 2 office logins need the code now.
- Logins page: a Sign-in security card (counts, grace checkbox, sign-in log), a Two-step column/filter, and Reset two-step sign-in / Unlock now on each login. Endpoints: /dash/security, /dash/security/grace, /dash/logins/:id/mfa-reset, /dash/logins/:id/unlock.
- Phone app (mobile/) v1.1.0: AuthContext has challenge/backupCodes/submitCode, and LoginScreen has CodeStep/BackupCodes. The user must build it with EAS and get it to the crews, then untick phone app grace.
- If the server moves and JWT_SECRET changes, every MFA secret becomes unreadable. An admin resets MFA for everyone and each person sets it up again.

**Why:** the user is reviewing the security of the whole site.
**How to apply:** never weaken the second step. Any new sign-in path must issue amr tokens only after the code. Never handle the user's real codes or secrets. See [[dashboard-access-model]] and [[mobile-app-eas-build]].

2026-11-02: the user said nobody uses the phone app ("its all through the website for now"). They were told to untick Phone app grace on Logins (any limited login could otherwise skip the code by posing as the old app). The new app 1.1.0 is ready but unbuilt; build it only when crews start using it.

LOGIN OFF (2026-11-03, the user asked for a bulk "turn off login" on Logins): users.login_off/login_off_by/login_off_at is SEPARATE from users.active.
- users.active = the employee's status (dismissed on Employees). It takes people off time entry, crews, payroll approval and Daily time entry, and the team import sets it.
- login_off only blocks sign-in (password, /auth/mfa, Microsoft callback and claim), and requireAuth signs them out on their next request (401).
- POST /dash/logins-off {ids, off} skips your own login.
- The Logins selection bar has "Turn off N logins" (two clicks) and "Turn on N logins". The single button in the Change panel now uses login_off too (it used to set active=0, which dismissed the employee).
- Status filter "Login on" = active && !login_off.

PHONE APP REMOVED (2026-11-03, the user: "Its not going to be used and no one has access to it"):
- Deleted: mobile/ and the .claude/launch.json mobile configs.
- Deleted the phone-only server routes: /jobs, /users, /time-entries, /subsidiaries, /equipment (routes/*.ts and the index.ts mounts). /favorites stays because the web uses it.
- Removed phone app grace: mfa.ts graceOn/setGrace/graceAllowed, the old-app login branch (a request without X-Bobcat-MFA gets 409 if it's a browser, otherwise 403 "Sign in on the dashboard website"), "grace" tokens (requireAuth now accepts amr "mfa" only), /dash/security/grace, and the Logins checkbox.
- The meta key mfa_phone_grace is left in the DB, unused. README rewritten for the web-only dashboard.
- The user's Expo account/project (if any) is theirs to delete.
