'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool } = require('pg');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS employees (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
    pdv TEXT NOT NULL, active INTEGER NOT NULL,
    cedula TEXT NOT NULL DEFAULT '', is_comodin INTEGER NOT NULL DEFAULT 0,
    subpoint TEXT NOT NULL DEFAULT '', sort_order BIGSERIAL
  );
  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL,
    role TEXT NOT NULL, employee_id TEXT, active INTEGER NOT NULL,
    must_change INTEGER NOT NULL, default_password INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS overrides (
    employee_id TEXT NOT NULL, work_date TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (employee_id, work_date)
  );
  CREATE TABLE IF NOT EXISTS generated (
    employee_id TEXT NOT NULL, work_date TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (employee_id, work_date)
  );
  CREATE TABLE IF NOT EXISTS schedule_runs (
    week_start TEXT PRIMARY KEY, generated_at TEXT NOT NULL, source TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS novelties (
    id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, role TEXT NOT NULL,
    event_date TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS novelties_role_date ON novelties(role, event_date);
  CREATE TABLE IF NOT EXISTS shift_parameters (
    role TEXT NOT NULL, pdv TEXT NOT NULL, shift_type TEXT NOT NULL,
    day_type TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL,
    break_minutes INTEGER NOT NULL,
    PRIMARY KEY (role, pdv, shift_type, day_type)
  );
  CREATE TABLE IF NOT EXISTS shift_definitions (
    role TEXT NOT NULL, pdv TEXT NOT NULL, shift_type TEXT NOT NULL,
    label TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY (role, pdv, shift_type), UNIQUE (role, pdv, position)
  );
  CREATE TABLE IF NOT EXISTS column_assignments (
    week_start TEXT NOT NULL, role TEXT NOT NULL, pdv TEXT NOT NULL,
    column_index INTEGER NOT NULL, employee_id TEXT NOT NULL,
    PRIMARY KEY (week_start, role, pdv, column_index),
    UNIQUE (week_start, role, pdv, employee_id)
  );
  CREATE TABLE IF NOT EXISTS comodin_assignments (
    pdv TEXT NOT NULL, work_date TEXT NOT NULL, employee_id TEXT NOT NULL,
    start_time TEXT NOT NULL DEFAULT '', end_time TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (pdv, work_date)
  );
  CREATE TABLE IF NOT EXISTS payroll_api_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    endpoint_url TEXT NOT NULL DEFAULT '',
    token_ciphertext TEXT NOT NULL DEFAULT '',
    token_iv TEXT NOT NULL DEFAULT '',
    token_tag TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
`;

function placeholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function buildBulkStatement(sql, rows) {
  const valuesClause = /\bVALUES\s*\(([^)]+)\)/i.exec(sql);
  if (!valuesClause) throw new Error('runMany solo admite sentencias INSERT con VALUES.');
  const valueCount = (valuesClause[1].match(/\?/g) || []).length;
  if (rows.some((row) => row.length !== valueCount)) {
    throw new Error('Las filas para insertar deben tener el mismo número de valores.');
  }
  const values = [];
  const tuples = rows.map((row) => {
    let valueIndex = 0;
    return `(${valuesClause[1].replace(/\?/g, () => {
      values.push(row[valueIndex++]);
      return `$${values.length}`;
    })})`;
  });
  const clauseStart = valuesClause.index;
  const clauseEnd = clauseStart + valuesClause[0].length;
  return {
    sql: `${sql.slice(0, clauseStart)}VALUES ${tuples.join(', ')}${sql.slice(clauseEnd)}`,
    values,
  };
}

async function createPostgresDatabase(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL es obligatorio para PostgreSQL.');
  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: true },
    max: Number(process.env.PG_POOL_MAX || 5),
  });
  const transactions = new AsyncLocalStorage();
  const query = (sql, values = []) => {
    const client = transactions.getStore() || pool;
    return client.query(placeholders(sql), values);
  };
  const db = {
    isPostgres: true,
    prepare(sql) {
      return {
        all: async (...values) => (await query(sql, values)).rows,
        get: async (...values) => (await query(sql, values)).rows[0],
        run: async (...values) => {
          const result = await query(sql, values);
          return { changes: result.rowCount };
        },
      };
    },
    async runMany(sql, rows) {
      if (!rows.length) return { changes: 0 };
      let changes = 0;
      for (let offset = 0; offset < rows.length; offset += 500) {
        const statement = buildBulkStatement(sql, rows.slice(offset, offset + 500));
        const result = await query(statement.sql, statement.values);
        changes += result.rowCount;
      }
      return { changes };
    },
    exec: async (sql) => query(sql),
    async transaction(operation) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await transactions.run(client, operation);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };

  try {
    await pool.query(SCHEMA);
    await pool.query('ALTER TABLE employees ADD COLUMN IF NOT EXISTS sort_order BIGSERIAL');
  } catch (error) {
    await pool.end();
    throw error;
  }
  return db;
}

module.exports = { buildBulkStatement, createPostgresDatabase };
