---
name: dashboard-job-requests
description: "Job Requests page (2026-11-10) — supers send new jobs with drag-drop files; office enters or marks Missing Info shown atop requester's Home"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-16T14:15:27.630Z
---

Job Requests page (page id `jobrequests`, server/src/routes/jobRequests.ts) built 2026-11-10. First version DEPLOYED 2026-11-10 (94b5ab74c125). Change below DEPLOYED 2026-11-10.

- Form fields the owner chose: company, job type, address/city, area, FCC, Atmos work order/project #, work description, files (drag and drop). Owner said NO need-by date and NO notes.
- Office = full access in the company + Change on Jobs: Enter job (creates job or links an existing #, copies files to job Files) or Missing Info (note).
- Missing Info shows as a red chart at the top of the requester's Home (all home kinds) and Job Requests page until they Fix and resend (owner picked "super fixes and resends").
- One-time migration (meta jobrequests_access_2026): everyone with Change on Permit Requests got Change on Job Requests (logged).

- Change (owner, 2026-11-10): no Notes box on Enter job. Missing Info is a separate flag (needs_info): jobs waiting on info still get job numbers and stay on the super's Home "Job Requests" chart until the super sends the info. The chart also shows with-the-office requests and jobs entered in the last 14 days with their numbers.

- 2026-11-12 (owner: "I need the payroll admin position to be able to see and add all job requests to job files and potentially send those
  to permits as well"): BUILT, commit 7e5e372, DEPLOYED 2026-11-12 (1c72b53b63e9): access tag page `jobenter` ("Enter job requests", Jobs group, EMPLOYEE_NEVER)
  → office(w) = (unlimited && jobs edit) || can jobenter; needs Change on Job Requests too. POST /:id/permit "Send to Permits": permits row
  (sources 'Job request', req_by = the super so they follow it, reviewed 0, in the request's company), files copied to permit_files,
  job_requests.permit_id; open permit at same address → noted on it; /enter fills the permit's job_no. Owner must tick the tag on the
  live "Payroll admin" role (couldn't read live roles: ssh query denied by the classifier).
- 2026-11-13 (owner: "two tables. One with requests and one thats the jobs that are waiting on info"): BUILT, tested on a copy, NOT deployed
  yet (waiting for "go"). Page = Requests table (filter has no "Waiting on info" option any more) + Waiting on info table (red border, longest
  waiting first, entered jobs too; `drawWaiting`). A requester with some to fix sees that table above the form, and tapping the row opens Fix it.
  The requester's red chart now lives only on Home (drawMiss removed from the page). (Deployed later 2026-11-13.)
- 2026-11-16 (owner: Reginaldo Huerta's leak sheets "didnt register the leak number or name"): before this, Job Requests never read files.
  BUILT, tested on a copy, waiting for "go": PDFs dropped on the form are read with the Jobs page leak reader (fills leak #, address, city, FCC,
  area); several leaks = one request per leak; older requests get "Read the leak sheets". Reginaldo's live request #4 ("707 James Dr & 3512
  Old Manse Ct", one PDF, two leaks) has no company (shows in every company); after deploy the office can press Read the leak sheets on it.
  Also fixed: the shared PDF reader could fail on a good PDF ("couldn't be opened") when handed a Node Buffer.
**Why:** owner wanted a job request intake with a Missing Info loop back to the requesting superintendent.
**How to apply:** keep the field list as chosen; related: [[dashboard-permits]], [[dashboard-home-screens]], [[dashboard-access-model]].
