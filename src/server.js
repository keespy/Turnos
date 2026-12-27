'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createPostgresDatabase } = require('./postgres-database');

const PROJECT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const TIME_ZONE = 'America/Bogota';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ANCHOR = '2026-08-17';
const DEFAULT_COMODIN_ID = 'domi_comodin_jose_l_visba';
const PAYROLL_MONTHS = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];
const PAYROLL_SHIFTS = {
  tv: {
    a: { wk: ['07:00', '16:10', 90], sat: ['07:00', '15:10', 90], sun: ['08:00', '12:40', 0] },
    i: { wk: ['08:00', '16:40', 90], sat: ['08:00', '15:30', 60], sun: ['08:00', '12:40', 0] },
    c: { wk: ['09:50', '18:00', 60], sat: ['10:50', '18:00', 60], sun: ['08:00', '12:40', 0] },
  },
  dm: {
    a: { wk: ['08:00', '17:00', 60], sat: ['08:00', '15:30', 30], sun: ['08:00', '14:00', 30] },
    i: { wk: ['09:00', '18:00', 60], sat: ['09:00', '16:30', 30], sun: ['08:00', '14:00', 30] },
    c: { wk: ['10:30', '19:00', 60], sat: ['10:30', '17:30', 30], sun: ['08:00', '14:00', 30] },
  },
};
const DEFAULT_SHIFT_DEFINITIONS = [
  { id: 'a', label: 'Apertura' },
  { id: 'i', label: 'Intermedio' },
  { id: 'c', label: 'Cierre' },
];
const HOLIDAYS = new Set(['2026-12-08', '2026-12-25', '2027-01-01', '2027-01-11']);
const INDEX_FILE = path.join(PROJECT_DIR, 'public', 'index.html');
const DATA_FILE = process.env.TURNOS_DB || path.join(PROJECT_DIR, 'data', 'turnos.sqlite');
const COOKIE_SECURE = process.env.NODE_ENV === 'production';
const NOVELTY_CATEGORIES = new Set([
  'Incapacidad', 'Permiso', 'Ausencia', 'Llegada tarde', 'Vacaciones', 'Otro',
]);
const employeeSeed = [
  ['Yesenia Vera', 'tv', 'La 93'], ['Liz Lemus', 'tv', 'La 93'],
  ['Yovana Rolond', 'tv', 'La 70'], ['Yuleidys Peña', 'tv', 'La 70'],
  ['Kelly Llinas', 'tv', 'La 70'], ['Erika Campo', 'tv', 'La 43'],
  ['Daniela Rodriguez', 'tv', 'La 43'], ['Darlis Padilla', 'tv', 'La 43'],
  ['Denis Herrera', 'tv', 'Alameda'], ['Marily Santiago', 'tv', 'Alameda'],
  ['Valentina Fernandez', 'tv', 'Alameda'], ['Arturo Goez', 'dm', 'La 93'],
  ['Alejandro Alvarez', 'dm', 'La 93'], ['Milton Olivares', 'dm', 'La 93'],
  ['Neftali Movilla', 'dm', 'La 70'], ['Jacir Ruiz', 'dm', 'La 70'],
  ['Edwin Ortega', 'dm', 'La 70'], ['Tulio Correa', 'dm', 'La 70'],
  ['Carlos Banderas', 'dm', 'La 70'],
];

function datePartsInBogota(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function dateOnly(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function mondayOf(date) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - ((value.getUTCDay() + 6) % 7));
  return value.toISOString().slice(0, 10);
}

function addDays(date, amount) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

function slots(count, shiftTypes = DEFAULT_SHIFT_DEFINITIONS.map(({ id }) => id)) {
  const first = shiftTypes[0];
  const last = shiftTypes[shiftTypes.length - 1];
  if (count <= 1) return [first];
  if (count === 2) return [first, last];
  const middle = shiftTypes[Math.floor(shiftTypes.length / 2)];
  if (count === 3) return [first, middle, last];
  const interior = shiftTypes.slice(1, -1);
  const result = [first, first];
  for (let index = 2; index < count - 2; index++) {
    result.push(interior[(index - 2) % interior.length] || middle);
  }
  return result.concat([last, last]).slice(0, count);
}

function scheduleForWeek(employees, monday, columnAssignments = {}, shiftDefinitions = {}) {
  const weekOffset = Math.round(
    (Date.parse(`${monday}T00:00:00Z`) - Date.parse(`${ANCHOR}T00:00:00Z`)) / WEEK_MS,
  );
  const assignments = {};
  const groups = new Map();
  for (const employee of employees.filter((item) => item.on)) {
    const key = `${employee.role}|${employee.pdv}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(employee);
  }

  for (const [key, group] of groups) {
    const stored = columnAssignments[key];
    const storedIds = Array.isArray(stored) ? stored : [];
    const orderedIds = stored
      ? [...storedIds.filter((id, index) => group.some((employee) => employee.id === id)
        && storedIds.indexOf(id) === index),
      ...group.map((employee) => employee.id).filter((id) => !storedIds.includes(id))]
      : group.map((employee) => employee.id);
    const byId = new Map(group.map((employee) => [employee.id, employee]));
    for (let day = 0; day < 7; day++) {
      const date = addDays(monday, day);
      const count = group.length;
      const shiftTypes = shiftDefinitions[key] || DEFAULT_SHIFT_DEFINITIONS.map(({ id }) => id);
      const groupSlots = slots(count, shiftTypes);
      for (let index = 0; index < count; index++) {
        const employee = byId.get(orderedIds[index]);
        const slotIndex = ((index + weekOffset) % count + count) % count;
        const shiftType = groupSlots[slotIndex];
        let assignment = { k: 'w', t: shiftType };
        if (day === 6) {
          assignment = slotIndex === 0 ? assignment : { k: 'r' };
        } else if (slotIndex === 0 && day === ((weekOffset % 5) + 5) % 5) {
          assignment = { k: 'r' };
        }
        assignments[`${employee.id}|${date}`] = assignment;
      }
    }
  }
  return assignments;
}

function createDatabase(file = DATA_FILE) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS employees (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
      pdv TEXT NOT NULL, active INTEGER NOT NULL,
      cedula TEXT NOT NULL DEFAULT '', is_comodin INTEGER NOT NULL DEFAULT 0,
      subpoint TEXT NOT NULL DEFAULT ''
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
      token TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at INTEGER NOT NULL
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
      PRIMARY KEY (role, pdv, shift_type),
      UNIQUE (role, pdv, position)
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
  `);
  const employeeColumns = db.prepare('PRAGMA table_info(employees)').all();
  if (!employeeColumns.some((column) => column.name === 'cedula')) {
    db.exec("ALTER TABLE employees ADD COLUMN cedula TEXT NOT NULL DEFAULT ''");
  }
  if (!employeeColumns.some((column) => column.name === 'is_comodin')) {
    db.exec('ALTER TABLE employees ADD COLUMN is_comodin INTEGER NOT NULL DEFAULT 0');
  }
  if (!employeeColumns.some((column) => column.name === 'subpoint')) {
    db.exec("ALTER TABLE employees ADD COLUMN subpoint TEXT NOT NULL DEFAULT ''");
  }
  const comodinColumns = db.prepare('PRAGMA table_info(comodin_assignments)').all();
  if (!comodinColumns.some((column) => column.name === 'start_time')) {
    db.exec("ALTER TABLE comodin_assignments ADD COLUMN start_time TEXT NOT NULL DEFAULT ''");
  }
  if (!comodinColumns.some((column) => column.name === 'end_time')) {
    db.exec("ALTER TABLE comodin_assignments ADD COLUMN end_time TEXT NOT NULL DEFAULT ''");
  }
  return db;
}

async function transaction(db, operation) {
  if (db.transaction) return db.transaction(operation);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function runMany(db, sql, rows) {
  if (db.runMany) return db.runMany(sql, rows);
  const statement = db.prepare(sql);
  for (const row of rows) await statement.run(...row);
  return { changes: rows.length };
}

function passwordRecord(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

async function insertUser(db, username, password, role, employeeId, mustChange, defaultPassword) {
  const { salt, hash } = passwordRecord(password);
  await db.prepare(`INSERT INTO users
    (username, salt, password_hash, role, employee_id, active, must_change, default_password)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
    .run(username, salt, hash, role, employeeId, Number(mustChange), Number(defaultPassword));
}

async function seedDatabase(db) {
  if (Number((await db.prepare('SELECT COUNT(*) AS count FROM users').get()).count)) return;
  if (process.env.REQUIRE_DATABASE_IMPORT === 'true') {
    throw new Error('La base de datos está vacía; importa los datos SQLite antes de iniciar el servicio.');
  }
  await transaction(db, async () => {
    const employees = [];
    for (const [name, role, pdv] of employeeSeed) {
      const id = `${role}_${name.toLowerCase().replace(/\W+/g, '')}`;
      employees.push([id, name, role, pdv, 1]);
    }
    await runMany(db,
      'INSERT INTO employees (id, name, role, pdv, active) VALUES (?, ?, ?, ?, ?)', employees);
    await insertUser(db, 'admin', 'admin', 'admin', null, true, true);
  });
}

async function getEmployees(db) {
  return (await db.prepare(`SELECT id, name, role, pdv, cedula, subpoint, active AS "on",
    is_comodin AS isComodin FROM employees ORDER BY ${db.isPostgres ? 'sort_order, id' : 'rowid'}`)
    .all()).map((row) => ({ ...row, on: Boolean(row.on), isComodin: Boolean(row.isComodin) }));
}

async function getShiftDefinitions(db, role, pdv) {
  const rows = await db.prepare(`SELECT shift_type AS id, label FROM shift_definitions
    WHERE role = ? AND pdv = ? ORDER BY position`).all(role, pdv);
  return rows.length ? rows : DEFAULT_SHIFT_DEFINITIONS;
}

async function shiftDefinitionMap(db, employees) {
  employees = employees || await getEmployees(db);
  const result = {};
  const groups = new Map();
  for (const employee of employees.filter((item) => item.on)) {
    const key = `${employee.role}|${employee.pdv}`;
    if (!groups.has(key)) groups.set(key, { role: employee.role, pdv: employee.pdv });
  }
  for (const [key, { role, pdv }] of groups) {
    result[key] = (await getShiftDefinitions(db, role, pdv)).map(({ id }) => id);
  }
  return result;
}

function publicUser(row) {
  return {
    u: row.username,
    role: row.role,
    empId: row.employee_id || null,
    on: Boolean(row.active),
    must: Boolean(row.must_change),
    dflt: Boolean(row.default_password),
  };
}

async function getState(db) {
  const overrides = {};
  for (const row of await db.prepare('SELECT employee_id, work_date, payload FROM overrides').all()) {
    overrides[`${row.employee_id}|${row.work_date}`] = JSON.parse(row.payload);
  }
  const generated = {};
  for (const row of await db.prepare('SELECT employee_id, work_date, payload FROM generated').all()) {
    generated[`${row.employee_id}|${row.work_date}`] = JSON.parse(row.payload);
  }
  const users = (await db.prepare(`SELECT username, role, employee_id, active, must_change, default_password
    FROM users ORDER BY username`).all()).map(publicUser);
  const shiftParameters = {};
  for (const row of await db.prepare(`SELECT role, pdv, shift_type, day_type, start_time, end_time,
    break_minutes FROM shift_parameters`).all()) {
    shiftParameters[`${row.role}|${row.pdv}|${row.shift_type}|${row.day_type}`] = {
      s: row.start_time, e: row.end_time, b: row.break_minutes,
    };
  }
  const shiftDefinitions = {};
  for (const row of await db.prepare(`SELECT role, pdv, shift_type AS id, label
    FROM shift_definitions ORDER BY role, pdv, position`).all()) {
    const key = `${row.role}|${row.pdv}`;
    if (!shiftDefinitions[key]) shiftDefinitions[key] = [];
    shiftDefinitions[key].push({ id: row.id, label: row.label });
  }
  const columnAssignments = {};
  for (const row of await db.prepare(`SELECT week_start, role, pdv, column_index, employee_id
    FROM column_assignments ORDER BY column_index`).all()) {
    const key = `${row.week_start}|${row.role}|${row.pdv}`;
    if (!columnAssignments[key]) columnAssignments[key] = [];
    columnAssignments[key][row.column_index] = row.employee_id;
  }
  const comodinAssignments = {}, comodinHours = {};
  for (const row of await db.prepare('SELECT pdv, work_date, employee_id, start_time, end_time FROM comodin_assignments').all()) {
    const key = `${row.work_date}|${row.pdv}`;
    comodinAssignments[key] = row.employee_id;
    if (row.start_time && row.end_time) comodinHours[key] = { start: row.start_time, end: row.end_time };
  }
  return {
    emps: await getEmployees(db), ov: overrides, generated, users, shiftParameters, shiftDefinitions,
    columnAssignments, comodinAssignments, comodinHours,
  };
}

async function columnAssignmentMap(db, weekStart, employees, persist = false) {
  const stored = await db.prepare(`SELECT role, pdv, column_index, employee_id FROM column_assignments
    WHERE week_start = ? ORDER BY column_index`).all(weekStart);
  const storedGroups = new Map();
  for (const row of stored) {
    const key = `${row.role}|${row.pdv}`;
    if (!storedGroups.has(key)) storedGroups.set(key, []);
    storedGroups.get(key)[row.column_index] = row.employee_id;
  }
  const groups = new Map();
  for (const employee of employees.filter((item) => item.on)) {
    const key = `${employee.role}|${employee.pdv}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(employee);
  }
  const result = {};
  for (const [key, group] of groups) {
    const separator = key.indexOf('|');
    const role = key.slice(0, separator);
    const pdv = key.slice(separator + 1);
    const previous = storedGroups.get(key);
    const valid = previous
      ? previous.filter((id, index) => group.some((employee) => employee.id === id)
        && previous.indexOf(id) === index)
      : [];
    const ordered = [...valid, ...group.map((employee) => employee.id)
      .filter((id) => !valid.includes(id))];
    result[key] = ordered;
    if (persist && previous) {
      await db.prepare('DELETE FROM column_assignments WHERE week_start = ? AND role = ? AND pdv = ?')
        .run(weekStart, role, pdv);
      const insert = db.prepare(`INSERT INTO column_assignments
        (week_start, role, pdv, column_index, employee_id) VALUES (?, ?, ?, ?, ?)`);
      for (const [index, id] of ordered.entries()) {
        await insert.run(weekStart, role, pdv, index, id);
      }
    }
  }
  return result;
}

function validateShiftDefinitions(shifts) {
  if (!Array.isArray(shifts) || shifts.length < 1 || shifts.length > 12) return false;
  const ids = new Set();
  const labels = new Set();
  for (const shift of shifts) {
    if (!shift || typeof shift.id !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(shift.id)
      || typeof shift.label !== 'string' || !shift.label.trim() || shift.label.trim().length > 40
      || ids.has(shift.id) || labels.has(shift.label.trim().toLocaleLowerCase('es'))) return false;
    ids.add(shift.id);
    labels.add(shift.label.trim().toLocaleLowerCase('es'));
  }
  return true;
}

function validateShiftParameters(input, shifts = DEFAULT_SHIFT_DEFINITIONS) {
  if (!input || !['tv', 'dm'].includes(input.role)
    || typeof input.pdv !== 'string' || !input.pdv.trim() || input.pdv.length > 120
    || !validateShiftDefinitions(shifts)
    || !Array.isArray(input.parameters) || input.parameters.length !== shifts.length * 3) return false;
  const seen = new Set();
  const shiftIds = new Set(shifts.map(({ id }) => id));
  for (const item of input.parameters) {
    if (!item || typeof item !== 'object') return false;
    const key = `${item.shift}|${item.dayType}`;
    if (!shiftIds.has(item.shift) || !['wk', 'sat', 'sun'].includes(item.dayType)
      || seen.has(key) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.start)
      || !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.end) || item.end <= item.start
      || !Number.isInteger(item.breaks) || item.breaks < 0 || item.breaks > 300) return false;
    seen.add(key);
  }
  return seen.size === shifts.length * 3;
}

function validateEmployee(employee) {
  return employee && typeof employee.id === 'string' && employee.id.length <= 120
    && typeof employee.name === 'string' && employee.name.trim().length > 0
    && employee.name.length <= 120 && ['tv', 'dm'].includes(employee.role)
    && typeof employee.pdv === 'string' && employee.pdv.trim().length > 0
    && employee.pdv.length <= 120 && typeof employee.cedula === 'string'
    && employee.cedula.length <= 32 && typeof employee.on === 'boolean'
    && (employee.subpoint === undefined || employee.subpoint === ''
      || (employee.role === 'tv' && employee.subpoint === 'CENTEX'))
    && (employee.isComodin === undefined || typeof employee.isComodin === 'boolean')
    && (employee.role === 'dm' || employee.isComodin !== true);
}

function validateDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function validPassword(password) {
  return typeof password === 'string' && password.length >= 6 && password.length <= 256;
}

function payrollConfigKey() {
  if (process.env.PAYROLL_CONFIG_ENCRYPTION_KEY) {
    const key = Buffer.from(process.env.PAYROLL_CONFIG_ENCRYPTION_KEY, 'base64');
    if (key.length !== 32) {
      const error = new Error('PAYROLL_CONFIG_ENCRYPTION_KEY debe ser una clave Base64 de 32 bytes.');
      error.status = 500;
      throw error;
    }
    if (process.env.DATABASE_URL) {
      const error = new Error('PAYROLL_CONFIG_ENCRYPTION_KEY es obligatorio cuando se usa Supabase.');
      error.status = 500;
      throw error;
    }
    return key;
  }
  const keyFile = path.resolve(process.env.PAYROLL_CONFIG_KEY_FILE || `${DATA_FILE}.payroll-key`);
  try {
    const key = fs.readFileSync(keyFile);
    if (key.length !== 32) {
      const error = new Error('El archivo de clave de nómina no es válido.');
      error.status = 500;
      throw error;
    }
    return key;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(keyFile, key, { flag: 'wx', mode: 0o600 });
    return key;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = fs.readFileSync(keyFile);
    if (existing.length !== 32) {
      const invalid = new Error('El archivo de clave de nómina no es válido.');
      invalid.status = 500;
      throw invalid;
    }
    return existing;
  }
}

function encryptPayrollToken(token) {
  if (!token) return { ciphertext: '', iv: '', tag: '' };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', payrollConfigKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

function decryptPayrollToken(settings) {
  if (!settings.token_ciphertext) return '';
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    payrollConfigKey(),
    Buffer.from(settings.token_iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(settings.token_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(settings.token_ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function validPayrollEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  if (!endpoint.trim()) return true;
  let target;
  try {
    target = new URL(endpoint.trim());
  } catch {
    return false;
  }
  const localHttp = target.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  return (target.protocol === 'https:' || localHttp)
    && !target.username && !target.password && !target.hash;
}

async function payrollApiConfig(db) {
  const stored = await db.prepare(`SELECT endpoint_url, token_ciphertext, token_iv, token_tag
    FROM payroll_api_settings WHERE id = 1`).get();
  if (stored) {
    return {
      endpointUrl: stored.endpoint_url,
      token: decryptPayrollToken(stored),
      source: 'app',
    };
  }
  return {
    endpointUrl: process.env.PAYROLL_API_URL || '',
    token: process.env.PAYROLL_API_TOKEN || '',
    source: 'env',
  };
}

async function publicPayrollApiConfig(db) {
  const config = await payrollApiConfig(db);
  return {
    endpointUrl: config.endpointUrl,
    tokenConfigured: Boolean(config.token),
    source: config.source,
  };
}

function payrollPeriod(year, month, half) {
  if (!Number.isInteger(year) || year < 2000 || year > 2200
    || !Number.isInteger(month) || month < 1 || month > 12
    || !['first', 'second'].includes(half)) {
    const error = new Error('Selecciona un año, mes y quincena válidos.');
    error.status = 400;
    throw error;
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const start = `${year}-${String(month).padStart(2, '0')}-${half === 'first' ? '01' : '16'}`;
  const end = `${year}-${String(month).padStart(2, '0')}-${String(half === 'first' ? 15 : lastDay).padStart(2, '0')}`;
  return { year, month, half, start, end };
}

function baseAssignment(employee, employees, date, shiftTypes = DEFAULT_SHIFT_DEFINITIONS.map(({ id }) => id)) {
  const group = employees.filter((item) => item.on
    && item.role === employee.role && item.pdv === employee.pdv);
  const index = group.findIndex((item) => item.id === employee.id);
  if (index < 0 || !group.length) return { k: 'r' };
  const weekOffset = Math.round(
    (Date.parse(`${mondayOf(date)}T00:00:00Z`) - Date.parse(`${ANCHOR}T00:00:00Z`)) / WEEK_MS,
  );
  const slotIndex = ((index + weekOffset) % group.length + group.length) % group.length;
  const type = slots(group.length, shiftTypes)[slotIndex];
  const day = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  if (day === 6) return slotIndex === 0 ? { k: 'w', t: type } : { k: 'r' };
  if (slotIndex === 0 && day === ((weekOffset % 5) + 5) % 5) return { k: 'r' };
  return { k: 'w', t: type };
}

async function configuredShift(db, employee, shiftType, dayType) {
  const configured = await db.prepare(`SELECT start_time, end_time, break_minutes
    FROM shift_parameters WHERE role = ? AND pdv = ? AND shift_type = ? AND day_type = ?`)
    .get(employee.role, employee.pdv, shiftType, dayType);
  if (configured) return [configured.start_time, configured.end_time, configured.break_minutes];
  const fallback = PAYROLL_SHIFTS[employee.role][shiftType];
  if (!fallback) {
    const error = new Error(`Faltan horarios configurados para el turno ${shiftType} de ${employee.name}.`);
    error.status = 500;
    throw error;
  }
  return fallback[dayType];
}

async function payrollReport(db, period, date = new Date()) {
  const state = await getState(db);
  const employees = state.emps.filter((employee) => employee.on);
  const recordedNovelties = await db.prepare(`SELECT employee_id, event_date, category, description, created_by
    FROM novelties WHERE event_date BETWEEN ? AND ? ORDER BY event_date`)
    .all(period.start, period.end);
  const noveltiesByEmployee = new Map();
  for (const novelty of recordedNovelties) {
    if (!noveltiesByEmployee.has(novelty.employee_id)) {
      noveltiesByEmployee.set(novelty.employee_id, []);
    }
    noveltiesByEmployee.get(novelty.employee_id).push({
      fecha: novelty.event_date,
      novedad: novelty.category,
      detalle: novelty.description,
      registrado_por: novelty.created_by,
    });
  }
  const shiftDefinitionCache = new Map();
  const configuredShiftCache = new Map();
  const details = await Promise.all(employees.map(async (employee) => {
    const shifts = [];
    const novelties = [...(noveltiesByEmployee.get(employee.id) || [])];
    const groupKey = `${employee.role}|${employee.pdv}`;
    if (!shiftDefinitionCache.has(groupKey)) {
      shiftDefinitionCache.set(groupKey, getShiftDefinitions(db, employee.role, employee.pdv));
    }
    const shiftDefinitions = await shiftDefinitionCache.get(groupKey);
    const shiftLabels = new Map(shiftDefinitions.map(({ id, label }) => [id, label]));
    const shiftTypes = shiftDefinitions.map(({ id }) => id);
    let totalHours = 0;
    let holidayHours = 0;
    const first = new Date(`${period.start}T00:00:00Z`);
    const last = new Date(`${period.end}T00:00:00Z`);
    for (let cursor = first; cursor <= last; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      const workDate = cursor.toISOString().slice(0, 10);
      const key = `${employee.id}|${workDate}`;
      const assignment = state.ov[key] || state.generated[key]
        || baseAssignment(employee, employees, workDate, shiftTypes);
      const dayIndex = (cursor.getUTCDay() + 6) % 7;
      const holiday = HOLIDAYS.has(workDate) || dayIndex === 6;
      const dayType = dayIndex === 6 || HOLIDAYS.has(workDate) ? 'sun' : dayIndex === 5 ? 'sat' : 'wk';
      if (assignment.k !== 'w') {
        novelties.push({
          fecha: workDate,
          novedad: assignment.k === 'm' ? 'Comodín'
            : assignment.k === 'r' ? 'Descanso'
            : assignment.k === 'x' ? 'Incapacidad' : 'Vacaciones',
        });
        continue;
      }
      const shiftKey = `${groupKey}|${assignment.t}|${dayType}`;
      if (!configuredShiftCache.has(shiftKey)) {
        configuredShiftCache.set(shiftKey, configuredShift(db, employee, assignment.t, dayType));
      }
      const defaults = await configuredShiftCache.get(shiftKey);
      const start = assignment.s || defaults[0];
      const end = assignment.e || defaults[1];
      const breaks = assignment.b != null ? assignment.b : defaults[2];
      const shiftName = shiftLabels.get(assignment.t);
      if (!shiftName) {
        const error = new Error(`El turno asignado a ${employee.name} ya no está configurado.`);
        error.status = 500;
        throw error;
      }
      const minutes = (time) => {
        const [hour, minute] = time.split(':').map(Number);
        return hour * 60 + minute;
      };
      const hours = Math.round(((minutes(end) - minutes(start) - breaks) / 60) * 100) / 100;
      shifts.push({
        fecha: workDate,
        turno: shiftName,
        inicio: start,
        fin: end,
        pausas_min: breaks,
        horas: hours,
        dominical_festivo: holiday,
      });
      totalHours += hours;
      if (holiday) holidayHours += hours;
    }
    return {
      id: employee.id,
      nombre: employee.name,
      rol: employee.role === 'tv' ? 'televentas' : 'domiciliario',
      pdv: employee.pdv,
      turnos: shifts,
      novedades: novelties,
      total_horas: Math.round(totalHours * 100) / 100,
      horas_dominical_festivo: Math.round(holidayHours * 100) / 100,
    };
  }));
  return {
    periodo_inicio: period.start,
    periodo_fin: period.end,
    periodo: period.half === 'first' ? 'primera quincena' : 'segunda quincena',
    generado: date.toISOString(),
    empleados: details,
  };
}

async function validateNovelty(db, input) {
  const employee = input && await db.prepare(
    'SELECT id, role FROM employees WHERE id = ? AND active = 1',
  ).get(input.employee_id);
  if (!employee || !['tv', 'dm'].includes(input.role) || employee.role !== input.role
    || !validateDate(input.event_date) || !NOVELTY_CATEGORIES.has(input.category)
    || typeof input.description !== 'string' || input.description.trim().length > 2000) {
    const error = new Error('Revisa el empleado, la fecha, el tipo y el detalle de la novedad.');
    error.status = 400;
    throw error;
  }
  return { employee, description: input.description.trim() };
}

async function listNovelties(db, role) {
  const rows = role
    ? await db.prepare(`SELECT n.*, e.name AS employee_name, e.pdv AS employee_pdv
        FROM novelties n JOIN employees e ON e.id = n.employee_id
        WHERE n.role = ? ORDER BY n.event_date DESC, n.created_at DESC`).all(role)
    : await db.prepare(`SELECT n.*, e.name AS employee_name, e.pdv AS employee_pdv
        FROM novelties n JOIN employees e ON e.id = n.employee_id
        ORDER BY n.event_date DESC, n.created_at DESC`).all();
  return rows;
}

async function saveState(db, input) {
  if (!input || !Array.isArray(input.emps) || input.emps.some((item) => !validateEmployee(item))
    || !input.ov || typeof input.ov !== 'object' || Array.isArray(input.ov)
    || Object.keys(input.ov).length > 10000) {
    const error = new Error('Los datos de programación no son válidos.');
    error.status = 400;
    throw error;
  }
  const existingEmployees = await getEmployees(db);
  const rosterBefore = JSON.stringify(existingEmployees);
  const existingSubpoints = new Map(existingEmployees.map(employee => [employee.id, employee.subpoint]));
  const employeesById = new Map(input.emps.map((item) => [item.id, item]));
  const shiftTypesByEmployee = new Map();
  for (const employee of input.emps) {
    shiftTypesByEmployee.set(employee.id, new Set(
      (await getShiftDefinitions(db, employee.role, employee.pdv)).map(({ id }) => id),
    ));
  }
  for (const [key, value] of Object.entries(input.ov)) {
    const separator = key.lastIndexOf('|');
    const employeeId = key.slice(0, separator);
    const date = key.slice(separator + 1);
    if (separator <= 0 || !employeesById.has(employeeId) || !validateDate(date)
      || !value || !['w', 'r', 'x', 'v', 'm'].includes(value.k)
      || (value.k === 'w' && !shiftTypesByEmployee.get(employeeId).has(value.t))
      || (value.k !== 'w' && value.t !== undefined
        && !shiftTypesByEmployee.get(employeeId).has(value.t))
      || (value.columnOwner !== undefined && (typeof value.columnOwner !== 'string' || value.columnOwner.length < 1
        || value.columnOwner.length > 120))
      || (value.showTime !== undefined && (typeof value.showTime !== 'boolean'
        || employeesById.get(employeeId).role !== 'dm'))) {
      const error = new Error('Uno o más cambios de turno no son válidos.');
      error.status = 400;
      throw error;
    }
  }
  await transaction(db, async () => {
    await db.exec('DELETE FROM employees; DELETE FROM overrides;');
    const employeeRows = input.emps.map((employee) => [
      employee.id, employee.name.trim(), employee.role, employee.pdv.trim(),
      employee.cedula.trim(), Number(employee.on), Number(employee.isComodin === true),
      employee.role === 'tv' ? (employee.subpoint ?? existingSubpoints.get(employee.id) ?? '') : '',
    ]);
    await runMany(db, `INSERT INTO employees
      (id, name, role, pdv, cedula, active, is_comodin, subpoint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    employeeRows);
    const overrideRows = Object.entries(input.ov).map(([key, value]) => {
      const separator = key.lastIndexOf('|');
      return [key.slice(0, separator), key.slice(separator + 1), JSON.stringify(value)];
    });
    await runMany(db,
      'INSERT INTO overrides (employee_id, work_date, payload) VALUES (?, ?, ?)', overrideRows);
  });
  if (rosterBefore !== JSON.stringify(input.emps)) await refreshGeneratedWeeks(db, input.emps);
}

async function generateAndSaveWeek(db, weekStart, source = 'manual', date = new Date()) {
  if (!validateDate(weekStart) || mondayOf(weekStart) !== weekStart) {
    const error = new Error('La semana debe comenzar un lunes válido.');
    error.status = 400;
    throw error;
  }
  const employees = await getEmployees(db);
  const mappings = await columnAssignmentMap(db, weekStart, employees);
  const generated = scheduleForWeek(employees, weekStart, mappings, await shiftDefinitionMap(db, employees));
  await transaction(db, async () => {
    await columnAssignmentMap(db, weekStart, employees, true);
    for (let day = 0; day < 7; day++) {
      const workDate = addDays(weekStart, day);
      await db.prepare('DELETE FROM overrides WHERE work_date = ?').run(workDate);
      await db.prepare('DELETE FROM generated WHERE work_date = ?').run(workDate);
    }
    const generatedRows = Object.entries(generated).map(([key, assignment]) => {
      const separator = key.lastIndexOf('|');
      return [key.slice(0, separator), key.slice(separator + 1), JSON.stringify(assignment)];
    });
    await runMany(db,
      'INSERT INTO generated (employee_id, work_date, payload) VALUES (?, ?, ?)', generatedRows);
      await db.prepare(`INSERT INTO schedule_runs (week_start, generated_at, source) VALUES (?, ?, ?)
        ON CONFLICT(week_start) DO UPDATE SET generated_at = excluded.generated_at,
        source = CASE WHEN schedule_runs.source = 'automatic' THEN 'automatic' ELSE excluded.source END`)
      .run(weekStart, date.toISOString(), source);
  });
  return generated;
}

async function refreshGeneratedWeeks(db, employees, date = new Date()) {
  employees = employees || await getEmployees(db);
  const firstWeek = mondayOf(dateOnly(datePartsInBogota(date)));
  const weeks = (await db.prepare('SELECT week_start FROM schedule_runs WHERE week_start >= ?')
    .all(firstWeek)).map((row) => row.week_start);
  for (const weekStart of weeks) {
    const mappings = await columnAssignmentMap(db, weekStart, employees);
    const generated = scheduleForWeek(employees, weekStart, mappings, await shiftDefinitionMap(db, employees));
    await transaction(db, async () => {
      await columnAssignmentMap(db, weekStart, employees, true);
      for (let day = 0; day < 7; day++) {
        await db.prepare('DELETE FROM generated WHERE work_date = ?').run(addDays(weekStart, day));
      }
      const generatedRows = Object.entries(generated).map(([key, assignment]) => {
        const separator = key.lastIndexOf('|');
        return [key.slice(0, separator), key.slice(separator + 1), JSON.stringify(assignment)];
      });
      await runMany(db,
        'INSERT INTO generated (employee_id, work_date, payload) VALUES (?, ?, ?)', generatedRows);
      await db.prepare('UPDATE schedule_runs SET generated_at = ? WHERE week_start = ?')
        .run(date.toISOString(), weekStart);
    });
  }
}

async function saveColumnAssignment(db, input) {
  const weekStart = input && String(input.week_start || '');
  if (!validateDate(weekStart) || mondayOf(weekStart) !== weekStart
    || !['tv', 'dm'].includes(input.role) || typeof input.pdv !== 'string'
    || !input.pdv.trim() || input.pdv.length > 120 || !Number.isInteger(input.column_index)
    || typeof input.employee_id !== 'string') {
    const error = new Error('La asignación de columna no es válida.');
    error.status = 400;
    throw error;
  }
  const employees = await getEmployees(db);
  const group = employees.filter((employee) => employee.on
    && employee.role === input.role && employee.pdv === input.pdv.trim());
  const mappings = await columnAssignmentMap(db, weekStart, employees);
  const key = `${input.role}|${input.pdv.trim()}`;
  const ordered = mappings[key];
  if (!ordered || input.column_index < 0 || input.column_index >= ordered.length
    || !group.some((employee) => employee.id === input.employee_id)) {
    const error = new Error('Selecciona una persona activa del mismo punto y área.');
    error.status = 400;
    throw error;
  }
  const targetIndex = ordered.indexOf(input.employee_id);
  [ordered[input.column_index], ordered[targetIndex]] =
    [ordered[targetIndex], ordered[input.column_index]];
  await transaction(db, async () => {
    await db.prepare('DELETE FROM column_assignments WHERE week_start = ? AND role = ? AND pdv = ?')
      .run(weekStart, input.role, input.pdv.trim());
    await runMany(db, `INSERT INTO column_assignments
      (week_start, role, pdv, column_index, employee_id) VALUES (?, ?, ?, ?, ?)`,
    ordered.map((id, index) => [weekStart, input.role, input.pdv.trim(), index, id]));
    const allMappings = await columnAssignmentMap(db, weekStart, employees);
    const generated = scheduleForWeek(employees, weekStart, allMappings,
      await shiftDefinitionMap(db, employees));
    for (let day = 0; day < 7; day++) {
      await db.prepare('DELETE FROM generated WHERE work_date = ?').run(addDays(weekStart, day));
    }
    const generatedRows = Object.entries(generated).map(([assignmentKey, assignment]) => {
      const separator = assignmentKey.lastIndexOf('|');
      return [assignmentKey.slice(0, separator), assignmentKey.slice(separator + 1),
        JSON.stringify(assignment)];
    });
    await runMany(db,
      'INSERT INTO generated (employee_id, work_date, payload) VALUES (?, ?, ?)', generatedRows);
    await db.prepare(`INSERT INTO schedule_runs (week_start, generated_at, source) VALUES (?, ?, 'manual')
      ON CONFLICT(week_start) DO UPDATE SET generated_at = excluded.generated_at`)
      .run(weekStart, new Date().toISOString());
  });
}

async function saveComodinAssignment(db, input) {
  const date = input && String(input.date || '');
  const pdv = input && typeof input.pdv === 'string' ? input.pdv.trim() : '';
  const employeeId = input && String(input.employee_id || '');
  const employeeIsEligibleComodin = (await getEmployees(db)).some((employee) => employee.id === employeeId
    && employee.role === 'dm' && employee.on && employee.isComodin);
  if (!validateDate(date) || !pdv || pdv.length > 120
    || (employeeId && employeeId !== DEFAULT_COMODIN_ID && !employeeIsEligibleComodin)) {
    const error = new Error('Selecciona al Domi comodín o a un Domiciliario marcado como comodín.');
    error.status = 400;
    throw error;
  }
  const hasHours = input && (input.start !== undefined || input.end !== undefined);
  if (hasHours) {
    const { start, end } = input;
    const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!employeeId || typeof start !== 'string' || typeof end !== 'string'
      || !((start === '' && end === '') || (timePattern.test(start) && timePattern.test(end) && end > start))) {
      const error = new Error('Indica una hora de entrada y salida válida para el comodín.');
      error.status = 400;
      throw error;
    }
    const result = await db.prepare(`UPDATE comodin_assignments SET start_time = ?, end_time = ?
      WHERE pdv = ? AND work_date = ? AND employee_id = ?`).run(start, end, pdv, date, employeeId);
    if (!result.changes) {
      const error = new Error('La asignación del comodín cambió. Actualiza la programación antes de guardar el horario.');
      error.status = 409;
      throw error;
    }
    return;
  }
  if (!employeeId) {
    await db.prepare('DELETE FROM comodin_assignments WHERE pdv = ? AND work_date = ?').run(pdv, date);
    return;
  }
  await db.prepare(`INSERT INTO comodin_assignments (pdv, work_date, employee_id) VALUES (?, ?, ?)
    ON CONFLICT(pdv, work_date) DO UPDATE SET
      start_time = CASE WHEN employee_id = excluded.employee_id THEN start_time ELSE '' END,
      end_time = CASE WHEN employee_id = excluded.employee_id THEN end_time ELSE '' END,
      employee_id = excluded.employee_id`)
    .run(pdv, date, employeeId);
}

function nextWeekAfter(date) {
  return addDays(mondayOf(date), 7);
}

async function automaticSundayRun(db, date = new Date()) {
  const parts = datePartsInBogota(date);
  if (parts.weekday !== 'Sun') return false;
  const targetWeek = nextWeekAfter(dateOnly(parts));
  const exists = await db.prepare('SELECT 1 FROM schedule_runs WHERE week_start = ? AND source = ?')
    .get(targetWeek, 'automatic');
  if (exists) return false;
  await generateAndSaveWeek(db, targetWeek, 'automatic', date);
  return true;
}

async function ensureCurrentWeek(db, date = new Date()) {
  const currentWeek = mondayOf(dateOnly(datePartsInBogota(date)));
  const exists = await db.prepare('SELECT 1 FROM schedule_runs WHERE week_start = ?').get(currentWeek);
  if (!exists) await generateAndSaveWeek(db, currentWeek, 'initial', date);
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => {
    const index = part.indexOf('=');
    if (index < 0) return ['', ''];
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        const error = new Error('La solicitud es demasiado grande.');
        error.status = 413;
        reject(error);
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        const error = new Error('El cuerpo debe ser JSON válido.');
        error.status = 400;
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function createApp(db, indexFile = INDEX_FILE) {
  const loginAttempts = new Map();
  const secureCookie = COOKIE_SECURE ? '; Secure' : '';

  async function getSession(request) {
    const token = parseCookies(request.headers.cookie).sid;
    if (!token) return null;
    const session = await db.prepare(`SELECT users.* FROM sessions
      JOIN users ON users.username = sessions.username
      WHERE sessions.token = ? AND sessions.expires_at > ? AND users.active = 1`)
      .get(token, Date.now());
    if (!session) return null;
    if (session.role !== 'admin') return null;
    if (session.employee_id) {
      const employee = await db.prepare('SELECT active FROM employees WHERE id = ?').get(session.employee_id);
      if (!employee || !employee.active) return null;
    }
    return { token, row: session, user: publicUser(session) };
  }

  async function requireSession(request, response, admin = false) {
    const session = await getSession(request);
    if (!session) {
      sendJson(response, 401, { error: 'Inicia sesión para continuar.' });
      return null;
    }
    if (session.row.must_change && request.url !== '/api/account/password') {
      sendJson(response, 403, { error: 'Debes cambiar tu contraseña temporal primero.' });
      return null;
    }
    if (admin && session.row.role !== 'admin') {
      sendJson(response, 403, { error: 'Esta acción requiere permisos de administrador.' });
      return null;
    }
    return session;
  }

  async function sessionResponse(session) {
    const state = await getState(db);
    if (session.row.role !== 'admin') {
      state.users = state.users.filter((user) => user.u === session.user.u);
      state.ov = Object.fromEntries(Object.entries(state.ov)
        .filter(([key]) => key.startsWith(`${session.user.empId}|`)));
      state.generated = Object.fromEntries(Object.entries(state.generated)
        .filter(([key]) => key.startsWith(`${session.user.empId}|`)));
      state.shiftParameters = {};
      state.shiftDefinitions = {};
      state.columnAssignments = {};
    }
    return { user: session.user, state };
  }

  async function handle(request, response) {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    try {
      if (pathname.startsWith('/api/')) {
        if (request.method === 'GET' && pathname === '/api/health') {
          return sendJson(response, 200, { status: 'ok' });
        }
        if (request.method === 'GET' && pathname === '/api/session') {
          const session = await getSession(request);
          if (!session) return sendJson(response, 401, { error: 'Inicia sesión para continuar.' });
          return sendJson(response, 200, await sessionResponse(session));
        }
        if (request.method === 'POST' && pathname === '/api/login') {
          const ip = (process.env.TRUST_PROXY === 'true'
            && request.headers['x-forwarded-for']?.split(',')[0].trim())
            || request.socket.remoteAddress || 'unknown';
          const attempt = loginAttempts.get(ip);
          if (attempt && attempt.until > Date.now()) {
            return sendJson(response, 429, { error: 'Demasiados intentos. Espera 30 segundos.' });
          }
          const body = await readBody(request);
          const username = String(body.username || '').trim().toLowerCase();
          const user = await db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username);
          const employee = user && user.employee_id
            ? await db.prepare('SELECT active FROM employees WHERE id = ?').get(user.employee_id) : null;
          let valid = false;
          const password = String(body.password || '');
          if (user && user.role === 'admin' && password.length <= 256
            && (!user.employee_id || (employee && employee.active))) {
            const candidate = crypto.scryptSync(password, user.salt, 64);
            valid = crypto.timingSafeEqual(candidate, Buffer.from(user.password_hash, 'hex'));
          }
          if (!valid) {
            const count = (attempt && attempt.count || 0) + 1;
            loginAttempts.set(ip, count >= 5
              ? { count: 0, until: Date.now() + 30_000 }
              : { count, until: 0 });
            return sendJson(response, 401, { error: 'Usuario o contraseña incorrectos.' });
          }
          loginAttempts.delete(ip);
          const token = crypto.randomBytes(32).toString('hex');
          const expires = Date.now() + 8 * 60 * 60 * 1000;
          await db.prepare('INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)')
            .run(token, user.username, expires);
          const session = { row: user, user: publicUser(user) };
          return sendJson(response, 200, await sessionResponse(session), {
            'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secureCookie}`,
          });
        }
        if (request.method === 'POST' && pathname === '/api/logout') {
          const token = parseCookies(request.headers.cookie).sid;
          if (token) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
          return sendJson(response, 200, { ok: true }, {
            'Set-Cookie': `sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie}`,
          });
        }

        const adminOnly = (request.method !== 'GET' && pathname !== '/api/account/password')
          || pathname === '/api/payroll/config';
        const session = await requireSession(request, response, adminOnly);
        if (!session) return;

        if (request.method === 'PUT' && pathname === '/api/state') {
          await saveState(db, await readBody(request));
          return sendJson(response, 200, { ok: true });
        }
        if (request.method === 'POST' && pathname === '/api/account/password') {
          const body = await readBody(request);
          const password = String(body.password || '');
          if (!validPassword(password) || password === 'admin' || password === '42turnos') {
            return sendJson(response, 400, { error: 'Elige una contraseña distinta de al menos 6 caracteres.' });
          }
          const credentials = passwordRecord(password);
          await db.prepare(`UPDATE users SET salt = ?, password_hash = ?, must_change = 0,
            default_password = 0 WHERE username = ?`)
            .run(credentials.salt, credentials.hash, session.user.u);
          const updated = await db.prepare('SELECT * FROM users WHERE username = ?').get(session.user.u);
          return sendJson(response, 200, { user: publicUser(updated) });
        }
        if (request.method === 'GET' && pathname === '/api/payroll/config') {
          return sendJson(response, 200, await publicPayrollApiConfig(db));
        }
        if (request.method === 'PUT' && pathname === '/api/admin/payroll/config') {
          const body = await readBody(request);
          const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
          const token = body.token === undefined ? '' : body.token;
          if (!validPayrollEndpoint(endpointUrl) || typeof token !== 'string' || token.length > 4096
            || (body.clearToken !== undefined && typeof body.clearToken !== 'boolean')) {
            return sendJson(response, 400, { error: 'Revisa la URL y la credencial de la API de nómina.' });
          }
          const existing = await payrollApiConfig(db);
          const nextToken = body.clearToken ? '' : token || existing.token;
          const encrypted = encryptPayrollToken(nextToken);
          await db.prepare(`INSERT INTO payroll_api_settings
            (id, endpoint_url, token_ciphertext, token_iv, token_tag, updated_at)
            VALUES (1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET endpoint_url = excluded.endpoint_url,
            token_ciphertext = excluded.token_ciphertext, token_iv = excluded.token_iv,
            token_tag = excluded.token_tag, updated_at = excluded.updated_at`)
            .run(endpointUrl, encrypted.ciphertext, encrypted.iv, encrypted.tag, new Date().toISOString());
          return sendJson(response, 200, await publicPayrollApiConfig(db));
        }
        if (request.method === 'POST' && pathname === '/api/payroll/send') {
          const body = await readBody(request);
          const period = payrollPeriod(Number(body.year), Number(body.month), body.half);
          const config = await payrollApiConfig(db), configuredUrl = config.endpointUrl;
          if (!configuredUrl) {
            return sendJson(response, 503, {
              error: 'El envío de nómina todavía no está configurado en el servidor.',
            });
          }
          if (!validPayrollEndpoint(configuredUrl)) {
            return sendJson(response, 503, { error: 'La configuración de nómina del servidor no es válida.' });
          }
          const target = new URL(configuredUrl);
          let upstream;
          try {
            upstream = await fetch(target, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
              },
              body: JSON.stringify(await payrollReport(db, period)),
              redirect: 'error',
              signal: AbortSignal.timeout(15_000),
            });
          } catch (error) {
            if (error.name === 'TimeoutError' || error.name === 'AbortError') {
              return sendJson(response, 504, { error: 'La API de nómina tardó demasiado en responder.' });
            }
            console.error('Payroll API request failed:', error);
            return sendJson(response, 502, { error: 'No fue posible conectar con la API de nómina.' });
          }
          if (!upstream.ok) {
            return sendJson(response, 502, {
              error: `La API de nómina rechazó el envío (HTTP ${upstream.status}).`,
            });
          }
          return sendJson(response, 200, {
            ok: true,
            message: `Nómina enviada para la ${period.half === 'first' ? 'primera' : 'segunda'} quincena de ${PAYROLL_MONTHS[period.month - 1]} de ${period.year}.`,
          });
        }
        if (request.method === 'GET' && pathname === '/api/novelties') {
          if (session.row.role !== 'admin') {
            return sendJson(response, 403, { error: 'Solo el administrador puede consultar las novedades.' });
          }
          const role = url.searchParams.get('role');
          if (role && !['tv', 'dm'].includes(role)) {
            return sendJson(response, 400, { error: 'El área solicitada no es válida.' });
          }
          return sendJson(response, 200, { novelties: await listNovelties(db, role) });
        }
        if (request.method === 'POST' && pathname === '/api/novelties') {
          const input = await readBody(request);
          const { employee, description } = await validateNovelty(db, input);
          const now = new Date().toISOString();
          const id = crypto.randomUUID();
          await db.prepare(`INSERT INTO novelties
            (id, employee_id, role, event_date, category, description, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, employee.id, employee.role, input.event_date, input.category,
              description, session.user.u, now, now);
          return sendJson(response, 201, { novelties: await listNovelties(db, employee.role) });
        }
        const noveltyPath = pathname.match(/^\/api\/novelties\/([a-f0-9-]+)$/i);
        if (noveltyPath && request.method === 'PATCH') {
          const input = await readBody(request);
          const { employee, description } = await validateNovelty(db, input);
          const result = await db.prepare(`UPDATE novelties
            SET employee_id = ?, role = ?, event_date = ?, category = ?, description = ?, updated_at = ?
            WHERE id = ?`)
            .run(employee.id, employee.role, input.event_date, input.category, description,
              new Date().toISOString(), noveltyPath[1]);
          if (!result.changes) return sendJson(response, 404, { error: 'No se encontró esa novedad.' });
          return sendJson(response, 200, { novelties: await listNovelties(db, employee.role) });
        }
        if (noveltyPath && request.method === 'DELETE') {
          const result = await db.prepare('DELETE FROM novelties WHERE id = ?').run(noveltyPath[1]);
          if (!result.changes) return sendJson(response, 404, { error: 'No se encontró esa novedad.' });
          return sendJson(response, 200, { ok: true });
        }
        if (request.method === 'POST' && pathname === '/api/employees') {
          const body = await readBody(request);
          const employee = body.employee;
          if (!validateEmployee(employee)) {
            return sendJson(response, 400, { error: 'Los datos del empleado no son válidos.' });
          }
          try {
            await db.prepare(`INSERT INTO employees
              (id, name, role, pdv, cedula, active, is_comodin, subpoint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(employee.id, employee.name.trim(), employee.role, employee.pdv.trim(),
                employee.cedula.trim(), Number(employee.on), Number(employee.isComodin === true),
                employee.subpoint || '');
          } catch (error) {
            if (['SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_UNIQUE', '23505'].includes(error.code)) {
              return sendJson(response, 409, { error: 'Ya existe un empleado con ese identificador.' });
            }
            throw error;
          }
          await refreshGeneratedWeeks(db);
          return sendJson(response, 201, { state: await getState(db) });
        }
        const employeePath = pathname.match(/^\/api\/employees\/([a-z0-9_-]+)$/i);
        if (employeePath && request.method === 'PATCH') {
          const employee = await readBody(request);
          if (employee.id !== employeePath[1] || !validateEmployee(employee)) {
            return sendJson(response, 400, { error: 'Los datos del empleado no son válidos.' });
          }
          const result = await transaction(db, async () => {
            const updated = await db.prepare(`UPDATE employees
              SET name = ?, role = ?, pdv = ?, cedula = ?, active = ?, is_comodin = ?,
                subpoint = CASE WHEN ? = 'tv' THEN COALESCE(?, subpoint) ELSE '' END
              WHERE id = ?`)
              .run(employee.name.trim(), employee.role, employee.pdv.trim(), employee.cedula.trim(),
                Number(employee.on), Number(employee.isComodin === true), employee.role,
                employee.subpoint === undefined ? null : employee.subpoint, employee.id);
            if (updated.changes) {
              await db.prepare('UPDATE novelties SET role = ? WHERE employee_id = ?')
                .run(employee.role, employee.id);
            }
            return updated;
          });
          if (!result.changes) return sendJson(response, 404, { error: 'No se encontró el empleado.' });
          await refreshGeneratedWeeks(db);
          return sendJson(response, 200, { state: await getState(db) });
        }
        if (request.method === 'POST' && pathname === '/api/admin/users') {
          const body = await readBody(request);
          const username = String(body.username || '').trim().toLowerCase();
          const password = String(body.password || '');
          if (!/^[a-z0-9._-]{3,64}$/.test(username) || !validPassword(password)) {
            return sendJson(response, 400, { error: 'Usuario inválido o contraseña de menos de 6 caracteres.' });
          }
          try {
            await insertUser(db, username, password, 'admin', null, false, false);
          } catch (error) {
            if (['SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_UNIQUE', '23505'].includes(error.code)) {
              return sendJson(response, 409, { error: 'Ese usuario ya existe.' });
            }
            throw error;
          }
          return sendJson(response, 201, { state: await getState(db) });
        }
        const userPath = pathname.match(/^\/api\/admin\/users\/([^/]+)(?:\/(reset))?$/);
        if (userPath && request.method === 'POST' && userPath[2] === 'reset') {
          const username = decodeURIComponent(userPath[1]);
          const target = await db.prepare('SELECT role FROM users WHERE username = ?').get(username);
          if (!target) return sendJson(response, 404, { error: 'No se encontró el usuario.' });
          const password = String((await readBody(request)).password || '');
          if (!validPassword(password)) {
            return sendJson(response, 400, { error: 'La contraseña temporal debe tener entre 6 y 256 caracteres.' });
          }
          const credentials = passwordRecord(password);
          await db.prepare(`UPDATE users SET salt = ?, password_hash = ?, must_change = ?,
            default_password = 0 WHERE username = ?`)
            .run(credentials.salt, credentials.hash, Number(target.role !== 'admin'), username);
          return sendJson(response, 200, { state: await getState(db) });
        }
        if (userPath && request.method === 'PATCH' && !userPath[2]) {
          const username = decodeURIComponent(userPath[1]);
          if (username === session.user.u) {
            return sendJson(response, 400, { error: 'No puedes desactivar tu propio usuario.' });
          }
          const target = await db.prepare('SELECT active FROM users WHERE username = ?').get(username);
          if (!target) return sendJson(response, 404, { error: 'No se encontró el usuario.' });
          await db.prepare('UPDATE users SET active = ? WHERE username = ?')
            .run(Number(!(target.active)), username);
          return sendJson(response, 200, { state: await getState(db) });
        }
        if (request.method === 'POST' && pathname === '/api/schedule/regenerate') {
          const body = await readBody(request);
          const weekStart = String(body.week_start || '');
          await generateAndSaveWeek(db, weekStart, 'manual');
          return sendJson(response, 200, { state: await getState(db) });
        }
        if (request.method === 'PUT' && pathname === '/api/schedule/columns') {
          if (session.row.role !== 'admin') {
            return sendJson(response, 403, { error: 'Esta acción requiere permisos de administrador.' });
          }
          await saveColumnAssignment(db, await readBody(request));
          return sendJson(response, 200, { state: await getState(db) });
        }
        if (request.method === 'PUT' && pathname === '/api/schedule/comodin') {
          if (session.row.role !== 'admin') {
            return sendJson(response, 403, { error: 'Esta acción requiere permisos de administrador.' });
          }
          await saveComodinAssignment(db, await readBody(request));
          return sendJson(response, 200, { state: await getState(db) });
        }
        if (request.method === 'PUT' && pathname === '/api/admin/shift-parameters') {
          if (session.row.role !== 'admin') {
            return sendJson(response, 403, { error: 'Esta acción requiere permisos de administrador.' });
          }
          const body = await readBody(request);
          const role = body && body.role;
          const pdv = body && typeof body.pdv === 'string' ? body.pdv.trim() : '';
          const currentShifts = ['tv', 'dm'].includes(role) && pdv
            ? await getShiftDefinitions(db, role, pdv) : DEFAULT_SHIFT_DEFINITIONS;
          const shifts = !body || body.shifts === undefined ? currentShifts : body.shifts;
          if (!validateShiftParameters(body, shifts)) {
            return sendJson(response, 400, { error: 'Revisa los horarios, minutos de almuerzo y días configurados.' });
          }
          const definitionsChanged = Boolean(body && body.shifts !== undefined)
            && JSON.stringify(currentShifts) !== JSON.stringify(shifts);
          await transaction(db, async () => {
            if (definitionsChanged) {
              const retainedIds = new Set(shifts.map((shift) => shift.id));
              const removedShifts = currentShifts
                .map((shift, index) => ({ ...shift, index }))
                .filter((shift) => !retainedIds.has(shift.id));
              const removedIds = new Set(removedShifts.map((shift) => shift.id));
              if (removedIds.size) {
                const employeesById = new Map((await getEmployees(db))
                  .map((employee) => [employee.id, employee]));
                for (const table of ['overrides', 'generated']) {
                  const updateAssignment = db.prepare(`UPDATE ${table} SET payload = ?
                    WHERE employee_id = ? AND work_date = ?`);
                  for (const row of await db.prepare(
                    `SELECT employee_id, work_date, payload FROM ${table}`,
                  ).all()) {
                    const employee = employeesById.get(row.employee_id);
                    if (!employee || employee.role !== role || employee.pdv !== pdv) continue;
                    const assignment = JSON.parse(row.payload);
                    if (!removedIds.has(assignment.t)) continue;
                    const removed = removedShifts.find((shift) => shift.id === assignment.t);
                    assignment.t = shifts[Math.min(removed.index, shifts.length - 1)].id;
                    await updateAssignment.run(JSON.stringify(assignment), row.employee_id, row.work_date);
                  }
                }
                const deleteParameters = db.prepare(`DELETE FROM shift_parameters
                  WHERE role = ? AND pdv = ? AND shift_type = ?`);
                for (const shift of removedShifts) {
                  await deleteParameters.run(role, pdv, shift.id);
                }
              }
              await db.prepare('DELETE FROM shift_definitions WHERE role = ? AND pdv = ?')
                .run(role, pdv);
              const saveDefinition = db.prepare(`INSERT INTO shift_definitions
                (role, pdv, shift_type, label, position) VALUES (?, ?, ?, ?, ?)`);
              for (const [position, shift] of shifts.entries()) {
                await saveDefinition.run(role, pdv, shift.id, shift.label.trim(), position);
              }
            }
            const saveParameter = db.prepare(`INSERT INTO shift_parameters
              (role, pdv, shift_type, day_type, start_time, end_time, break_minutes)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(role, pdv, shift_type, day_type) DO UPDATE SET
              start_time = excluded.start_time, end_time = excluded.end_time,
              break_minutes = excluded.break_minutes`);
            for (const parameter of body.parameters) {
              await saveParameter.run(role, pdv, parameter.shift, parameter.dayType,
                parameter.start, parameter.end, parameter.breaks);
            }
          });
          if (definitionsChanged) await refreshGeneratedWeeks(db);
          return sendJson(response, 200, { state: await getState(db) });
        }
        return sendJson(response, 404, { error: 'Ruta no encontrada.' });
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' });
        return response.end('Method not allowed');
      }
      if (pathname !== '/' || !fs.existsSync(indexFile) || !fs.statSync(indexFile).isFile()) {
        response.writeHead(404);
        return response.end('Not found');
      }
      const resolved = path.resolve(indexFile);
      const contentType = resolved.endsWith('.html') ? 'text/html; charset=utf-8'
        : resolved.endsWith('.js') ? 'text/javascript; charset=utf-8'
          : resolved.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream';
      response.writeHead(200, {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      });
      if (request.method === 'HEAD') return response.end();
      fs.createReadStream(resolved).pipe(response);
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, error.status || 500, {
          error: error.status ? error.message : 'Ocurrió un error interno.',
        });
      } else {
        response.destroy(error);
      }
      if (!error.status) console.error(error);
    }
  }

  return http.createServer((request, response) => {
    handle(request, response);
  });
}

async function start() {
  if (process.env.REQUIRE_POSTGRES === 'true' && !process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL es obligatorio para este servicio; no se iniciará con una base efímera.');
  }
  if (process.env.DATABASE_URL) payrollConfigKey();
  const db = process.env.DATABASE_URL
    ? await createPostgresDatabase(process.env.DATABASE_URL)
    : createDatabase();
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  await seedDatabase(db);
  await ensureCurrentWeek(db);
  const server = createApp(db);
  let runningTick = false;
  const tick = async () => {
    if (runningTick) return;
    runningTick = true;
    try {
      await automaticSundayRun(db);
    } catch (error) {
      console.error('No se pudo generar la programación automática:', error);
    } finally {
      runningTick = false;
    }
  };
  void tick();
  const timer = setInterval(tick, 30_000);
  server.on('close', () => {
    clearInterval(timer);
    db.close();
  });
  server.listen(PORT, HOST, () => {
    console.log(`CSC - MiTurno disponible en http://localhost:${PORT}`);
    console.log(`Zona horaria para la generación: ${TIME_ZONE}`);
    if (COOKIE_SECURE) console.log('Cookies seguras habilitadas; sirve esta app detrás de HTTPS.');
  });
}

if (require.main === module) start();

module.exports = {
  automaticSundayRun,
  createApp,
  createDatabase,
  datePartsInBogota,
  generateAndSaveWeek,
  getState,
  mondayOf,
  refreshGeneratedWeeks,
  scheduleForWeek,
  saveState,
  seedDatabase,
};
