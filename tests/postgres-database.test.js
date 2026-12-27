'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBulkStatement } = require('../src/postgres-database');

test('PostgreSQL bulk statements parameterize every row and preserve SQL constants', () => {
  const result = buildBulkStatement(
    'INSERT INTO employees (id, name, active) VALUES (?, ?, 1) ON CONFLICT DO NOTHING',
    [['tv_1', "A person's name ?",], ['tv_2', 'Otra persona']],
  );

  assert.equal(result.sql,
    'INSERT INTO employees (id, name, active) VALUES ($1, $2, 1), ($3, $4, 1) ON CONFLICT DO NOTHING');
  assert.deepEqual(result.values, ['tv_1', "A person's name ?", 'tv_2', 'Otra persona']);
});

test('PostgreSQL bulk statements reject inconsistent input rows', () => {
  assert.throws(() => buildBulkStatement(
    'INSERT INTO employees (id, name) VALUES (?, ?)',
    [['tv_1']],
  ), /mismo número de valores/);
});
