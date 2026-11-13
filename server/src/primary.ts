import crypto from "node:crypto";
import type { Express } from "express";

/*
  "Am I the real server?" (the owner, 2026-11-12, before a test restore). A copy of the server rebuilt from an Azure backup starts up
  exactly like the live one, and would read the Document Inbox (marking the emails read, so the live server never files them), send
  everyone's phones a second round of notifications and run the payroll checker again. So the background jobs wait for this check:
  each server makes up a random id at start and asks the site's public address for it. Only the server that address really reaches
  hears its own id back; a copy hears the live server's id and stays quiet (it asks again every 5 minutes, so a copy that the address
  is moved to in a real emergency starts its jobs by itself). If the address doesn't answer at all for 10 minutes (no internet, or the
  server can't reach its own address), the jobs start anyway: without an answer there's no live server it could clash with.
  Only in production; on a PC (tests, the test copy) the jobs start straight away as before.
*/
const me = crypto.randomBytes(16).toString("hex");

export function addSelfCheck(app: Express) {
  app.get("/health/self", (_req, res) => { res.set("Cache-Control", "no-store"); res.json({ id: me }); });
}

export function whenPrimary(start: () => void) {
  if (process.env.NODE_ENV !== "production") { start(); return; }
  const site = (process.env.PUBLIC_URL || "https://bobcat-dashboard.southcentralus.cloudapp.azure.com").replace(/\/+$/, "");
  const began = Date.now();
  let saidCopy = false;
  const check = async () => {
    let id: string | null = null;
    try {
      const r = await fetch(`${site}/health/self`, { signal: AbortSignal.timeout(15000), headers: { "Cache-Control": "no-cache" } });
      if (r.ok) id = String(((await r.json()) as { id?: unknown }).id ?? "") || null;
    } catch { /* no answer */ }
    if (id === me) { console.log(`Live server check: ${site} reaches this server, so the background jobs (inbox, phone notifications, payroll checker) are on.`); start(); return; }
    if (id) { // another server answered: this is a copy
      if (!saidCopy) console.log(`Live server check: ${site} reaches a DIFFERENT server, so this one is a copy (a restore or test). Background jobs stay OFF; asking again every 5 minutes.`);
      saidCopy = true; setTimeout(() => void check(), 5 * 60e3).unref(); return;
    }
    if (!saidCopy && Date.now() - began > 10 * 60e3) { console.log(`Live server check: ${site} hasn't answered for 10 minutes; starting the background jobs anyway.`); start(); return; }
    setTimeout(() => void check(), 30e3).unref();
  };
  setTimeout(() => void check(), 5000).unref(); // give Caddy a moment to come up
}
