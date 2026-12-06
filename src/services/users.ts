import { randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';
import { conflict, notFound } from '../errors.ts';

export interface User {
  id: string;
  email: string;
  createdAt: string;
}

interface UserRow {
  id: string;
  email: string;
  created_at: string;
}

const toUser = (r: UserRow): User => ({ id: r.id, email: r.email, createdAt: r.created_at });

export class UserService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  create(email: string): User {
    const normalized = email.trim().toLowerCase();
    if (this.db.prepare('SELECT 1 FROM users WHERE email = ?').get(normalized)) {
      throw conflict('email_taken', 'A user with this email already exists');
    }
    const row: UserRow = { id: randomUUID(), email: normalized, created_at: nowIso() };
    this.db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run(row.id, row.email, row.created_at);
    return toUser(row);
  }

  get(id: string): User {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    if (!row) throw notFound('User');
    return toUser(row);
  }
}
