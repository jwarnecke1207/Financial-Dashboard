import { Router } from "express";
import { db } from "../db";

export const favoritesRouter = Router();

favoritesRouter.get("/", (req, res) => {
  const rows = db
    .prepare(
      `SELECT u.id, u.name -- (no username or role: the check-up, 2026-11-17; the page only needs the id)
       FROM favorites f
       JOIN users u ON u.id = f.favorite_user_id
       WHERE f.user_id = ?
       ORDER BY u.name`
    )
    .all(req.user!.id);
  res.json(rows);
});

favoritesRouter.post("/", (req, res) => {
  const { favoriteUserId } = req.body ?? {};
  if (typeof favoriteUserId !== "number") {
    return res.status(400).json({ error: "favoriteUserId is required" });
  }
  const target = db.prepare("SELECT id FROM users WHERE id = ?").get(favoriteUserId);
  if (!target) {
    return res.status(404).json({ error: "User not found" });
  }
  db.prepare(
    "INSERT OR IGNORE INTO favorites (user_id, favorite_user_id) VALUES (?, ?)"
  ).run(req.user!.id, favoriteUserId);
  res.status(201).json({ ok: true });
});

favoritesRouter.delete("/:favoriteUserId", (req, res) => {
  db.prepare("DELETE FROM favorites WHERE user_id = ? AND favorite_user_id = ?").run(
    req.user!.id,
    Number(req.params.favoriteUserId)
  );
  res.status(204).send();
});
