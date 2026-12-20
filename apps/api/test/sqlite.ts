import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Database, Statement } from "@small-rag/database/bindings";

export function applyMigrations(db: DatabaseSync, after = "") {
  const directory = new URL("../../../packages/database/migrations/", import.meta.url);
  for (const name of readdirSync(directory).sort()) {
    if (name.endsWith(".sql") && name > after) db.exec(readFileSync(new URL(name, directory), "utf8"));
  }
}

export function executeD1Query(db: DatabaseSync, body: unknown) {
  if (typeof body !== "string") throw new Error("Missing D1 query body");
  const { sql, params } = JSON.parse(body);
  const statement = db.prepare(sql);
  const results = statement.columns().length ? statement.all(...params) : (statement.run(...params), []);
  return [{ success: true, results }];
}

export class SQLiteDatabase implements Database {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    applyMigrations(this.sqlite);
  }
  prepare(sql: string): Statement {
    const query = this.sqlite.prepare(sql);
    let parameters: (string | number | null)[] = [];
    const statement: Statement = {
      bind(...values: unknown[]) {
        parameters = values.map(value => {
          if (typeof value === "string" || typeof value === "number" || value === null) return value;
          throw new Error("Unsupported SQL parameter");
        });
        return statement;
      },
      async first() { return query.get(...parameters) ?? null; },
      async all() { return { results: query.all(...parameters) }; },
      async run() { return query.run(...parameters); },
    };
    return statement;
  }
}
