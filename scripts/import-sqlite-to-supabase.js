'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createDatabase } = require('../src/server');
const { createPostgresDatabase } = require('../src/postgres-database');

const TABLES = [
  'employees',
  'users',
  'overrides',
  'generated',
  'schedule_runs',
  'novelties',
  'shift_parameters',
  'shift_definitions',
  'column_assignments',
  'comodin_assignments',
  'payroll_api_settings',
];

function decodeKey(value, variableName) {
  const key = Buffer.from(value || '', 'base64');
  if (key.length !== 32) {
    throw new Error(`${variableName} debe ser Base64 y representar exactamente 32 bytes.`);
  }
  return key;
}

function decryptToken(row, key) {
  if (!row.token_ciphertext) return '';
  if (!key) throw new Error('Falta la clave de cifrado anterior para importar la configuración de nómina.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.token_iv, 'base64'));
  decipher.setAuthTag(Buffer.from(row.token_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(row.token_ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function encryptToken(token, key) {
  if (!token) return { ciphertext: '', iv: '', tag: '' };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

async function main() {
  const sourceFile = path.resolve(process.argv[2] || process.env.TURNOS_DB
    || path.join(__dirname, '..', 'data', 'turnos.sqlite'));
  if (!process.env.DATABASE_URL) throw new Error('Configura DATABASE_URL de Supabase antes de importar.');
  if (!process.env.PAYROLL_CONFIG_ENCRYPTION_KEY) {
    throw new Error('Configura PAYROLL_CONFIG_ENCRYPTION_KEY antes de importar.');
  }
  if (!fs.existsSync(sourceFile)) throw new Error(`No se encontró la base SQLite: ${sourceFile}`);

  const targetKey = decodeKey(process.env.PAYROLL_CONFIG_ENCRYPTION_KEY,
    'PAYROLL_CONFIG_ENCRYPTION_KEY');
  const sourceKeyFile = process.env.PAYROLL_CONFIG_KEY_FILE || `${sourceFile}.payroll-key`;
  const sourceKeyValue = process.env.PAYROLL_SOURCE_CONFIG_ENCRYPTION_KEY
    || (fs.existsSync(sourceKeyFile)
      ? fs.readFileSync(sourceKeyFile).toString('base64')
      : process.env.PAYROLL_CONFIG_ENCRYPTION_KEY);
  const sourceKey = sourceKeyValue ? decodeKey(sourceKeyValue, 'clave anterior de nómina') : null;
  const sqlite = createDatabase(sourceFile);
  const postgres = await createPostgresDatabase(process.env.DATABASE_URL);
  try {
    const existing = await postgres.prepare('SELECT COUNT(*) AS count FROM users').get();
    if (Number(existing.count) !== 0) {
      throw new Error('La base Supabase ya tiene usuarios; se cancela para no duplicar ni sobrescribir datos.');
    }

    await postgres.transaction(async () => {
      for (const table of TABLES) {
        const order = table === 'employees' ? ' ORDER BY rowid' : '';
        const rows = sqlite.prepare(`SELECT * FROM ${table}${order}`).all();
        let columns;
        const values = [];
        for (const row of rows) {
          if (table === 'payroll_api_settings') {
            const token = decryptToken(row, sourceKey);
            const encrypted = encryptToken(token, targetKey);
            row.token_ciphertext = encrypted.ciphertext;
            row.token_iv = encrypted.iv;
            row.token_tag = encrypted.tag;
          }
          columns = columns || Object.keys(row);
          values.push(columns.map((column) => row[column]));
        }
        if (columns && values.length) {
          const columnList = columns.map((column) => `"${column}"`).join(', ');
          const placeholders = columns.map(() => '?').join(', ');
          await postgres.runMany(
            `INSERT INTO "${table}" (${columnList}) VALUES (${placeholders})`,
            values,
          );
        }
        console.log(`${table}: ${rows.length} registros importados`);
      }
    });
    console.log('Importación completada. Las sesiones no se copian; inicia sesión de nuevo.');
  } finally {
    sqlite.close();
    await postgres.close();
  }
}

main().catch((error) => {
  console.error(`No se pudo importar la base SQLite: ${error.message}`);
  process.exitCode = 1;
});
