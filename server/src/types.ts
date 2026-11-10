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

export interface JobRow {
  id: number;
  job_number: string;
  description: string;
  active: number;
  created_at: string;
  subsidiary_id: number | null;
}

export interface SubsidiaryRow {
  id: number;
  code: string | null;
  name: string;
  active: number;
  created_at: string;
}

export interface EquipmentRow {
  id: number;
  name: string;
  active: number;
  created_at: string;
}

export interface TimeEntryRow {
  id: number;
  user_id: number;
  job_id: number;
  date: string;
  start_time: string;
  end_time: string;
  hours: number;
  notes: string | null;
  created_at: string;
  created_by: number;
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
