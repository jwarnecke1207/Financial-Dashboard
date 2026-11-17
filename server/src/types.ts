export type Role = "employee" | "admin";

export interface UserRow {
  id: number;
  name: string;
  username: string;
  password_hash: string;
  role: Role;
  active: number;
  created_at: string;
  subsidiary_id: number | null;
  external_id: string | null;
}

export interface AuthedUser {
  id: number;
  name: string;
  username: string;
  role: Role;
  subsidiary_id: number | null;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthedUser;
    }
  }
}
