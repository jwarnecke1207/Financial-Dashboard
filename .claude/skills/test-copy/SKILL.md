---
name: test-copy
description: Start the dashboard locally on a throwaway copy of test data (never live data) to try a change as different logins, by API and in the browser pane. Use before asking the owner for "go".
---

# Test a change on a copy

1. **A copy, never the live data.** Copy the test database (`timeentry.db` from an earlier test-data folder in the scratchpad)
   into a new folder in the scratchpad, e.g. `<scratchpad>/acutest/`. Write tests change it; that's fine on a copy. Don't
   download the live database. Delete copies that hold real employee data when done.
2. **Start it** (stop anything on port 4010 first):
   `powershell -Command "Get-NetTCPConnection -LocalPort 4010 -State Listen | % { Stop-Process -Id \$_.OwningProcess -Force }"`
   then from `server/`: `DATA_DIR=<copy folder> JWT_SECRET=dev-only-secret-change-me PORT=4010 AZURE_MAPS_KEY=local-test-not-a-key npx tsx src/index.ts`
   in the background, and wait for `curl -s localhost:4010/version`. Restart it after editing index.html (the page is cached at start).
3. **Sign in as anyone** with a test token: `jwt.sign({ id, name, amr: 'mfa' }, 'dev-only-secret-change-me', { expiresIn: '1h' })`
   (`amr` must be the string "mfa"). Full access: an admin login (id 1 on the test data). For a limited login, make a test role
   with `PUT /dash/positions/new` and put the person in it with `PUT /dash/logins/:id/access {"full":false,"positions":[id]}`.
   Note: with no Architect on the test data, any full-access login counts as the Architect.
4. **Check both sides:** the API (a login without the page or the Money tag gets 403; money fields are null) and the screen in
   the browser pane (localStorage `bobcat-token`; `resize_window` mobile preset for the 375 px phone check).
5. **Clean up:** stop the server, delete the copy, reset the browser viewport.
