---
name: dashboard-microsoft-signin
description: "Sign in with Microsoft (Entra ID) next to the password login, built 2026-11-03; app registered in Default Directory with guests; settings ENTRA_* on the VM"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-03T17:56:47.271Z
---

The user moved a security conversation over from another chat on 2026-11-03.
- I advised against restricting the website to the office IP, because supers and crews use it in the field.
- I advised against a Microsoft-only login, because ~4,000 crew logins have no M365 account.
- The user chose "Sign in with Microsoft" ALONGSIDE the existing password + TOTP login.

Azure (the user did it; I never sign in):
- App "Bobcat Dashboard" in Default Directory, tenant baf0fb89-f193-48a5-a481-ee98feb9ad56, client ID 216d1c85-81cb-4004-81e0-9b1304ccad00. Single tenant.
- Redirect https://bobcat-dashboard.southcentralus.cloudapp.azure.com/auth/microsoft/callback. Optional claim "email" on the ID token. Security defaults are ON.
- The company's M365 is NOT in this directory (only one directory is visible), so coworkers are invited as GUESTS, with Assignment required = Yes.
- The secret is 24 months (expires ~2028-11). The user set ENTRA_TENANT_ID / ENTRA_CLIENT_ID / ENTRA_CLIENT_SECRET via azure/set-secret.ps1. I verified the shape and that the IDs match without printing them.

Code:
- routes/auth.ts: /auth/config, /auth/microsoft/start (PKCE, state cookie bobcat_ms, nonce), /auth/microsoft/callback (token exchange with the secret; checks iss/aud/tid/nonce/exp; matches users.ms_email from email|preferred_username|upn), then #ms=<one-time pass>, then POST /auth/microsoft/claim.
- If amr includes "mfa", the user is signed in. Otherwise secondStep() asks for the dashboard's own TOTP (shared with password login).
- users.ms_email (unique, lowercase) and users.ms_only (password login refused).
- Logins: PUT /dash/logins/:id/microsoft {email, only}. The Change panel has "Microsoft account" and "Microsoft only"; the list shows a Microsoft pill. Sign-in log entries use client "Microsoft".
- Matching is by EMAIL, so moving to the company's real directory later means a new app registration there plus swapping the 3 settings; no code change.

**How to apply:** never handle the secret. A new web address needs another redirect URI in the app's Authentication page. Related: [[dashboard-mfa]], [[dashboard-access-model]], [[dashboard-azure-move]].
Bulk link (2026-11-03, the user asked): POST /dash/logins-microsoft {ids} sets ms_email = username@bobcatcontracting.com.
- Skips: logins already linked, any username with a digit (emp#### crew logins, and jpavelka2-style duplicates), anything not plain letters, and an email already on another login. It returns skipped[] with reasons.
- UI: a "Link Microsoft accounts" button (two clicks) in the Logins selection bar, with a "Left alone" drawer.
- Azure bulk invite: Users → Bulk operations → Bulk invite (CSV, redirect to the dashboard URL). Assignment: multi-select individual users (groups need a paid plan).
