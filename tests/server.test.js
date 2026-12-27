'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  automaticSundayRun,
  createApp,
  createDatabase,
  datePartsInBogota,
  generateAndSaveWeek,
  getState,
  mondayOf,
  scheduleForWeek,
  saveState,
  seedDatabase,
} = require('../src/server');

test('Bogota midnight on Sunday maps to the following Monday week', () => {
  const sunday = new Date('2026-12-13T05:00:00.000Z');
  assert.equal(datePartsInBogota(sunday).weekday, 'Sun');
  assert.equal(mondayOf('2026-12-14'), '2026-12-14');
});

test('weekly generation replaces manual edits and stores a full rotation', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    db.prepare('INSERT INTO overrides (employee_id, work_date, payload) VALUES (?, ?, ?)')
      .run('tv_yeseniavera', '2026-12-14', JSON.stringify({ k: 'x' }));
    await generateAndSaveWeek(db, '2026-12-14');

    const state = await getState(db);
    assert.equal(state.ov['tv_yeseniavera|2026-12-14'], undefined);
    assert.equal(Object.keys(state.generated).length, 19 * 7);
    assert.equal(state.generated['tv_yeseniavera|2026-12-20'].k, 'r');
    assert.equal(state.generated['tv_lizlemus|2026-12-20'].k, 'w');
  } finally {
    db.close();
  }
});

test('weekly column assignments move the complete shift and rest sequence', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    const employees = (await getState(db)).emps;
    const group = employees.filter(employee => employee.on
      && employee.role === 'tv' && employee.pdv === 'La 70');
    const original = scheduleForWeek(employees, '2026-12-14');
    const reordered = scheduleForWeek(employees, '2026-12-14', {
      'tv|La 70': [group[1].id, group[0].id, group[2].id],
    });
    assert.deepEqual(reordered[`${group[1].id}|2026-12-14`], original[`${group[0].id}|2026-12-14`]);
    assert.deepEqual(reordered[`${group[0].id}|2026-12-14`], original[`${group[1].id}|2026-12-14`]);
  } finally {
    db.close();
  }
});

test('custom shift row order drives the automatic rotation', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    const employees = (await getState(db)).emps;
    const group = employees.filter(employee => employee.on
      && employee.role === 'tv' && employee.pdv === 'La 70');
    employees.push(
      { ...group[0], id: 'tv_extra1' },
      { ...group[0], id: 'tv_extra2' },
    );
    const customOrder = scheduleForWeek(employees, '2026-12-14', {}, {
      'tv|La 70': ['c', 'extended', 'a', 'i'],
    });

    assert.equal(customOrder[`${group[0].id}|2026-12-14`].t, 'extended');
    assert.equal(customOrder['tv_extra1|2026-12-14'].t, 'c');
    assert.equal(customOrder['tv_extra2|2026-12-14'].t, 'c');
  } finally {
    db.close();
  }
});

test('automatic generator runs once per Sunday for the following week', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    const sunday = new Date('2026-12-13T05:00:00.000Z');
    assert.equal(await automaticSundayRun(db, sunday), true);
    await generateAndSaveWeek(db, '2026-12-14', 'manual', sunday);
    assert.equal(await automaticSundayRun(db, sunday), false);
    assert.equal(db.prepare('SELECT source FROM schedule_runs WHERE week_start = ?')
      .get('2026-12-14').source, 'automatic');
  } finally {
    db.close();
  }
});

test('changing staff refreshes generated weeks without clearing manual overrides', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    const bogota = datePartsInBogota(new Date());
    const currentWeek = mondayOf(`${bogota.year}-${bogota.month}-${bogota.day}`);
    await generateAndSaveWeek(db, currentWeek, 'automatic');
    const state = await getState(db);
    state.emps.push({
      id: 'tv_nuevapersona',
      name: 'Nueva Persona',
      role: 'tv',
      pdv: 'La 93',
      cedula: '',
      on: true,
    });
    state.emps.push({
      id: 'dm_nuevodomiciliario',
      name: 'Nuevo Domiciliario',
      role: 'dm',
      pdv: 'La Granja',
      cedula: '',
      on: true,
    });
    state.ov[`tv_yeseniavera|${currentWeek}`] = { k: 'x' };
    await saveState(db, state);

    const updated = await getState(db);
    assert.equal(updated.generated[`tv_nuevapersona|${currentWeek}`].k, 'w');
    assert.equal(updated.generated[`dm_nuevodomiciliario|${currentWeek}`].k, 'w');
    assert.equal(updated.ov[`tv_yeseniavera|${currentWeek}`].k, 'x');
    assert.equal(Object.keys(updated.generated).length, 21 * 7);
  } finally {
    db.close();
  }
});

test('cell time visibility persists per override and rejects non-boolean values', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    const state = await getState(db);
    const employee = state.emps.find(item => item.on && item.role === 'dm');
    const key = `${employee.id}|2026-12-14`;
    state.ov[key] = { k: 'w', t: 'a', s: '08:00', e: '17:00', b: 30, showTime: true };
    await saveState(db, state);

    assert.equal((await getState(db)).ov[key].showTime, true);
    state.ov[key].showTime = 'yes';
    await assert.rejects(() => saveState(db, state), error => error.status === 400);
    assert.equal((await getState(db)).ov[key].showTime, true);

    state.ov[key].showTime = true;
    const televentas = state.emps.find(item => item.on && item.role === 'tv');
    state.ov[`${televentas.id}|2026-12-14`] = { k: 'w', t: 'a', showTime: true };
    await assert.rejects(() => saveState(db, state), error => error.status === 400);
  } finally {
    db.close();
  }
});

test('daily positions and saved work hours survive status changes', async () => {
  const db = createDatabase(':memory:');
  try {
    await seedDatabase(db);
    const state = await getState(db);
    const group = state.emps.filter(item => item.on && item.role === 'dm' && item.pdv === 'La 70');
    const first = `${group[0].id}|2026-12-14`, second = `${group[1].id}|2026-12-14`;
    state.ov[first] = { k: 'x', t: 'a', s: '08:30', e: '17:00', b: 60, columnOwner: group[1].id };
    state.ov[second] = { k: 'w', t: 'c', columnOwner: group[0].id };
    await saveState(db, state);
    assert.deepEqual((await getState(db)).ov[first], state.ov[first]);
    assert.deepEqual((await getState(db)).ov[second], state.ov[second]);
    state.ov[first].columnOwner = 5;
    await assert.rejects(() => saveState(db, state), error => error.status === 400);
    assert.equal((await getState(db)).ov[first].columnOwner, group[1].id);
  } finally {
    db.close();
  }
});

test('existing employee databases gain staff fields without losing records', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-miturno-'));
  const file = path.join(folder, 'legacy.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE employees (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
    pdv TEXT NOT NULL, active INTEGER NOT NULL
  );
  INSERT INTO employees VALUES ('tv_legacy', 'Persona Existente', 'tv', 'La 93', 1);
  CREATE TABLE comodin_assignments (
    pdv TEXT NOT NULL, work_date TEXT NOT NULL, employee_id TEXT NOT NULL,
    PRIMARY KEY (pdv, work_date)
  );
  INSERT INTO comodin_assignments VALUES ('La 93', '2026-12-14', 'domi_comodin_jose_l_visba');`);
  legacy.close();
  const db = createDatabase(file);
  try {
    const employee = db.prepare('SELECT id, name, cedula, is_comodin, subpoint FROM employees').get();
    assert.equal(employee.id, 'tv_legacy');
    assert.equal(employee.name, 'Persona Existente');
    assert.equal(employee.cedula, '');
    assert.equal(employee.is_comodin, 0);
    assert.equal(employee.subpoint, '');
    assert.ok(db.prepare('PRAGMA table_info(employees)').all().some(column => column.name === 'cedula'));
    assert.ok(db.prepare('PRAGMA table_info(employees)').all()
      .some(column => column.name === 'is_comodin'));
    assert.equal((await getState(db)).comodinAssignments['2026-12-14|La 93'], 'domi_comodin_jose_l_visba');
    assert.deepEqual((await getState(db)).comodinHours, {});
  } finally {
    db.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('configured database import guard prevents silent production reseeding', async () => {
  const previous = process.env.REQUIRE_DATABASE_IMPORT;
  const db = createDatabase(':memory:');
  try {
    process.env.REQUIRE_DATABASE_IMPORT = 'true';
    await assert.rejects(() => seedDatabase(db), /importa los datos SQLite/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
  } finally {
    if (previous === undefined) delete process.env.REQUIRE_DATABASE_IMPORT;
    else process.env.REQUIRE_DATABASE_IMPORT = previous;
    db.close();
  }
});

test('admin login changes the initial password and exposes no password hashes', async () => {
  const db = createDatabase(':memory:');
  const server = createApp(db);
  const previousPayrollUrl = process.env.PAYROLL_API_URL;
  const previousPayrollToken = process.env.PAYROLL_API_TOKEN;
  const previousPayrollEncryptionKey = process.env.PAYROLL_CONFIG_ENCRYPTION_KEY;
  let payrollApi;
  try {
    delete process.env.PAYROLL_API_URL;
    delete process.env.PAYROLL_API_TOKEN;
    process.env.PAYROLL_CONFIG_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    await seedDatabase(db);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
    assert.equal((await fetch(`${origin}/server.js`)).status, 404);
    assert.equal((await fetch(`${origin}/data/turnos.sqlite`)).status, 404);
    const login = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const beforePasswordChange = await fetch(`${origin}/api/state`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ emps: [], ov: {} }),
    });
    assert.equal(beforePasswordChange.status, 403);

    const passwordChange = await fetch(`${origin}/api/account/password`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secure-password-1' }),
    });
    assert.equal(passwordChange.status, 200);
    const session = await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } });
    const result = await session.json();
    assert.equal(session.status, 200);
    assert.equal(result.user.must, false);
    assert.equal('salt' in result.state.users[0], false);
    assert.equal('password_hash' in result.state.users[0], false);
    assert.deepEqual(result.state.comodinAssignments, {});

    const activeDm70 = result.state.emps.filter(employee => employee.on
      && employee.role === 'dm' && employee.pdv === 'La 70');
    const defaultComodin = await fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: '2026-12-14',
        pdv: 'La 93',
        employee_id: 'domi_comodin_jose_l_visba',
      }),
    });
    assert.equal(defaultComodin.status, 200);
    assert.equal((await defaultComodin.json()).state.comodinAssignments['2026-12-14|La 93'],
      'domi_comodin_jose_l_visba');
    const saveHours = (employeeId, start, end) => fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-14', pdv: 'La 93', employee_id: employeeId, start, end }),
    });
    const savedHours = await saveHours('domi_comodin_jose_l_visba', '08:00', '17:00');
    assert.equal(savedHours.status, 200);
    assert.deepEqual((await savedHours.json()).state.comodinHours['2026-12-14|La 93'],
      { start: '08:00', end: '17:00' });
    assert.deepEqual((await getState(db)).comodinHours['2026-12-14|La 93'],
      { start: '08:00', end: '17:00' });
    const sameComodin = await fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-14', pdv: 'La 93', employee_id: 'domi_comodin_jose_l_visba' }),
    });
    assert.deepEqual((await sameComodin.json()).state.comodinHours['2026-12-14|La 93'],
      { start: '08:00', end: '17:00' });
    assert.equal((await saveHours('domi_comodin_jose_l_visba', '18:00', '08:00')).status, 400);
    assert.equal((await saveHours('domi_comodin_jose_l_visba', '08:00', '')).status, 400);
    assert.equal((await saveHours('', '08:00', '17:00')).status, 400);
    const unmarkedComodin = await fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: '2026-12-14',
        pdv: 'La 93',
        employee_id: activeDm70[1].id,
      }),
    });
    assert.equal(unmarkedComodin.status, 400);
    const markComodin = await fetch(`${origin}/api/employees/${activeDm70[1].id}`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...activeDm70[1], isComodin: true }),
    });
    assert.equal(markComodin.status, 200);
    const selectedComodin = await fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: '2026-12-14',
        pdv: 'La 93',
        employee_id: activeDm70[1].id,
      }),
    });
    assert.equal(selectedComodin.status, 200);
    const selectedState = (await selectedComodin.json()).state;
    assert.equal(selectedState.comodinAssignments['2026-12-14|La 93'], activeDm70[1].id);
    assert.equal(selectedState.comodinHours['2026-12-14|La 93'], undefined);
    assert.equal((await saveHours('domi_comodin_jose_l_visba', '08:00', '17:00')).status, 409);
    const assignedHours = await saveHours(activeDm70[1].id, '10:00', '19:00');
    assert.equal(assignedHours.status, 200);
    const removedHours = await saveHours(activeDm70[1].id, '', '');
    assert.equal((await removedHours.json()).state.comodinHours['2026-12-14|La 93'], undefined);
    assert.equal((await saveHours(activeDm70[1].id, '10:00', '19:00')).status, 200);
    const invalidComodin = await fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: '2026-12-14',
        pdv: 'La 93',
        employee_id: 'tv_yeseniavera',
      }),
    });
    assert.equal(invalidComodin.status, 400);
    const clearedComodin = await fetch(`${origin}/api/schedule/comodin`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: '2026-12-14',
        pdv: 'La 93',
        employee_id: '',
      }),
    });
    assert.equal(clearedComodin.status, 200);
    const clearedState = (await clearedComodin.json()).state;
    assert.equal(clearedState.comodinAssignments['2026-12-14|La 93'], undefined);
    assert.equal(clearedState.comodinHours['2026-12-14|La 93'], undefined);
    const columnAssignment = await fetch(`${origin}/api/schedule/columns`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        week_start: '2026-12-14',
        role: 'dm',
        pdv: 'La 70',
        column_index: 0,
        employee_id: activeDm70[1].id,
      }),
    });
    assert.equal(columnAssignment.status, 200);
    const assignedState = (await columnAssignment.json()).state;
    assert.equal(assignedState.columnAssignments['2026-12-14|dm|La 70'][0], activeDm70[1].id);
    assert.deepEqual(
      assignedState.generated[`${activeDm70[1].id}|2026-12-14`],
      { k: 'w', t: 'i' },
    );

    const shifts = [
      { id: 'a', label: 'Apertura' },
      { id: 'i', label: 'Intermedio' },
      { id: 'c', label: 'Cierre' },
      { id: 'extended', label: 'Cierre extendido' },
    ];
    const parameters = shifts.flatMap(({ id }) => [
      { shift: id, dayType: 'wk', start: id === 'a' ? '06:00' : id === 'extended' ? '12:00' : '08:00',
        end: id === 'extended' ? '20:00' : '16:00', breaks: id === 'extended' ? 45 : 30 },
      { shift: id, dayType: 'sat', start: '08:00', end: '15:00', breaks: 30 },
      { shift: id, dayType: 'sun', start: '08:00', end: '12:00', breaks: 0 },
    ]);
    const saveParameters = await fetch(`${origin}/api/admin/shift-parameters`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'tv', pdv: 'La 93', shifts, parameters }),
    });
    assert.equal(saveParameters.status, 200);
    const parameterState = (await saveParameters.json()).state;
    assert.deepEqual(parameterState.shiftParameters['tv|La 93|a|wk'], {
      s: '06:00', e: '16:00', b: 30,
    });
    assert.deepEqual(parameterState.shiftDefinitions['tv|La 93'], shifts);
    const invalidParameters = await fetch(`${origin}/api/admin/shift-parameters`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'tv', pdv: 'La 93', parameters: [] }),
    });
    assert.equal(invalidParameters.status, 400);

    const addEmployee = await fetch(`${origin}/api/employees`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee: {
          id: 'tv_nuevavendedora',
          name: 'Nueva Vendedora',
          role: 'tv',
          pdv: 'La 99',
          cedula: '123456789',
          subpoint: 'CENTEX',
          on: true,
        },
      }),
    });
    assert.equal(addEmployee.status, 201);
    const addedStaff = (await addEmployee.json()).state;
    assert.equal(addedStaff.emps.find(employee => employee.id === 'tv_nuevavendedora').cedula, '123456789');
    assert.equal(addedStaff.emps.find(employee => employee.id === 'tv_nuevavendedora').subpoint, 'CENTEX');
    assert.equal(addedStaff.users.length, 1);
    await saveState(db, { emps: addedStaff.emps, ov: addedStaff.ov });
    assert.equal((await getState(db)).emps.find(employee => employee.id === 'tv_nuevavendedora').subpoint, 'CENTEX');
    const legacyStaff = await getState(db);
    for (const employee of legacyStaff.emps) delete employee.subpoint;
    await saveState(db, { emps: legacyStaff.emps, ov: legacyStaff.ov });
    assert.equal((await getState(db)).emps.find(employee => employee.id === 'tv_nuevavendedora').subpoint, 'CENTEX');
    const invalidSubpoint = await fetch(`${origin}/api/employees/tv_nuevavendedora`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...addedStaff.emps.find(employee => employee.id === 'tv_nuevavendedora'), role: 'dm' }),
    });
    assert.equal(invalidSubpoint.status, 400);
    const newStaffNovelty = await fetch(`${origin}/api/novelties`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'tv',
        employee_id: 'tv_nuevavendedora',
        event_date: '2026-12-10',
        category: 'Permiso',
        description: 'Cambio de área pendiente',
      }),
    });
    assert.equal(newStaffNovelty.status, 201);
    const newStaffNoveltyId = (await newStaffNovelty.json()).novelties[0].id;
    const updateEmployee = await fetch(`${origin}/api/employees/tv_nuevavendedora`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'tv_nuevavendedora',
        name: 'Vendedora Actualizada',
        role: 'dm',
        pdv: 'La 70',
        cedula: '987654321',
        on: true,
      }),
    });
    assert.equal(updateEmployee.status, 200);
    const updatedStaff = (await updateEmployee.json()).state.emps
      .find(employee => employee.id === 'tv_nuevavendedora');
    assert.equal(updatedStaff.subpoint, '');
    assert.deepEqual(
      { name: updatedStaff.name, role: updatedStaff.role, pdv: updatedStaff.pdv, cedula: updatedStaff.cedula },
      { name: 'Vendedora Actualizada', role: 'dm', pdv: 'La 70', cedula: '987654321' },
    );
    const movedNovelty = await fetch(`${origin}/api/novelties?role=dm`, { headers: { Cookie: cookie } });
    assert.ok((await movedNovelty.json()).novelties.some(item => item.id === newStaffNoveltyId));
    const removeMovedNovelty = await fetch(`${origin}/api/novelties/${newStaffNoveltyId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(removeMovedNovelty.status, 200);

    const payrollRequest = (body) => fetch(`${origin}/api/payroll/send`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const unconfigured = await payrollRequest({ year: 2027, month: 2, half: 'first' });
    assert.equal(unconfigured.status, 503);
    assert.match((await unconfigured.json()).error, /no está configurado/);
    const invalidPeriod = await payrollRequest({ year: 2027, month: 2, half: 'third' });
    assert.equal(invalidPeriod.status, 400);

    const received = [];
    payrollApi = http.createServer((request, response) => {
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => {
        received.push({ authorization: request.headers.authorization, payload: JSON.parse(raw) });
        response.writeHead(204);
        response.end();
      });
    });
    await new Promise((resolve) => payrollApi.listen(0, '127.0.0.1', resolve));
    process.env.PAYROLL_API_URL = `http://127.0.0.1:${payrollApi.address().port}/payroll`;
    process.env.PAYROLL_API_TOKEN = 'test-secret';
    const configUrl = `${origin}/api/admin/payroll/config`;
    const invalidConfig = await fetch(configUrl, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpointUrl: 'http://example.com/payroll', token: 'test-secret' }),
    });
    assert.equal(invalidConfig.status, 400);
    const saveConfig = await fetch(configUrl, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpointUrl: process.env.PAYROLL_API_URL, token: process.env.PAYROLL_API_TOKEN }),
    });
    assert.equal(saveConfig.status, 200);
    const safeConfig = await saveConfig.json();
    assert.equal(safeConfig.tokenConfigured, true);
    assert.equal(safeConfig.source, 'app');
    assert.equal(JSON.stringify(safeConfig).includes('test-secret'), false);
    const storedConfig = db.prepare('SELECT endpoint_url, token_ciphertext FROM payroll_api_settings WHERE id = 1').get();
    assert.equal(storedConfig.endpoint_url, process.env.PAYROLL_API_URL);
    assert.equal(storedConfig.token_ciphertext.includes('test-secret'), false);
    const readConfig = await fetch(`${origin}/api/payroll/config`, { headers: { Cookie: cookie } });
    assert.equal(readConfig.status, 200);
    assert.equal(JSON.stringify(await readConfig.json()).includes('test-secret'), false);
    delete process.env.PAYROLL_API_URL;
    process.env.PAYROLL_API_TOKEN = 'changed-env-token';

    const payrollNovelty = await fetch(`${origin}/api/novelties`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'tv',
        employee_id: 'tv_yeseniavera',
        event_date: '2028-02-18',
        category: 'Permiso',
        description: 'Novedad de prueba',
      }),
    });
    assert.equal(payrollNovelty.status, 201);
    const payrollNoveltyRecord = (await payrollNovelty.json()).novelties[0];
    const firstHalf = await payrollRequest({ year: 2027, month: 2, half: 'first' });
    assert.equal(firstHalf.status, 200);
    assert.match((await firstHalf.json()).message, /primera quincena de febrero de 2027/);
    const secondHalf = await payrollRequest({ year: 2028, month: 2, half: 'second' });
    assert.equal(secondHalf.status, 200);
    assert.equal(received[0].authorization, 'Bearer test-secret');
    assert.equal(received[0].payload.periodo_inicio, '2027-02-01');
    assert.equal(received[0].payload.periodo_fin, '2027-02-15');
    assert.equal(received[1].payload.periodo_inicio, '2028-02-16');
    assert.equal(received[1].payload.periodo_fin, '2028-02-29');
    assert.equal(received[1].payload.empleados.length, 20);
    assert.deepEqual(
      received[0].payload.empleados.find(employee => employee.id === 'tv_yeseniavera')
        .turnos.find(shift => shift.fecha === '2027-02-02'),
      {
        fecha: '2027-02-02',
        turno: 'Apertura',
        inicio: '06:00',
        fin: '16:00',
        pausas_min: 30,
        horas: 9.5,
        dominical_festivo: false,
      },
    );
    assert.ok(received[0].payload.empleados.some(employee => employee.turnos.some(shift =>
      shift.turno === 'Cierre extendido' && shift.inicio === '12:00' && shift.fin === '20:00'
      && shift.pausas_min === 45)));
    assert.ok(received[1].payload.empleados.find((employee) => employee.id === 'tv_yeseniavera')
      .novedades.some((novelty) => novelty.fecha === '2028-02-18'
        && novelty.novedad === 'Permiso' && novelty.detalle === 'Novedad de prueba'));

    const stateBeforeShiftRemoval = await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } });
    const rosterState = (await stateBeforeShiftRemoval.json()).state;
    rosterState.ov['tv_lizlemus|2026-12-14'] = {
      k: 'w', t: 'a', s: '06:00', e: '16:00', b: 30, note: 'Nota conservada',
    };
    const saveManualShift = await fetch(`${origin}/api/state`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ emps: rosterState.emps, ov: rosterState.ov }),
    });
    assert.equal(saveManualShift.status, 200);
    const remainingShifts = shifts.filter(({ id }) => id !== 'a');
    const remainingParameters = remainingShifts.flatMap(({ id }) => ['wk', 'sat', 'sun'].map(dayType => {
      const saved = parameterState.shiftParameters[`tv|La 93|${id}|${dayType}`];
      return { shift: id, dayType, start: saved.s, end: saved.e, breaks: saved.b };
    }));
    const removeOpeningShift = await fetch(`${origin}/api/admin/shift-parameters`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'tv', pdv: 'La 93', shifts: remainingShifts, parameters: remainingParameters,
      }),
    });
    assert.equal(removeOpeningShift.status, 200);
    const afterShiftRemoval = (await removeOpeningShift.json()).state;
    assert.deepEqual(afterShiftRemoval.shiftDefinitions['tv|La 93'].map(({ id }) => id),
      ['i', 'c', 'extended']);
    assert.equal(afterShiftRemoval.shiftParameters['tv|La 93|a|wk'], undefined);
    assert.equal(afterShiftRemoval.ov['tv_lizlemus|2026-12-14'].t, 'i');
    assert.equal(afterShiftRemoval.ov['tv_lizlemus|2026-12-14'].note, 'Nota conservada');
    assert.equal(afterShiftRemoval.generated['tv_lizlemus|2026-12-14'].t, 'i');

    const holidayPayroll = await payrollRequest({ year: 2026, month: 12, half: 'second' });
    assert.equal(holidayPayroll.status, 200);
    const holidayShift = received[2].payload.empleados.find(employee => employee.id === 'tv_lizlemus')
      .turnos.find(shift => shift.fecha === '2026-12-25');
    assert.equal(holidayShift.fin, '12:00');
    assert.equal(holidayShift.dominical_festivo, true);

    const removePayrollNovelty = await fetch(`${origin}/api/novelties/${payrollNoveltyRecord.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(removePayrollNovelty.status, 200);

    const createNovelty = await fetch(`${origin}/api/novelties`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'tv',
        employee_id: 'tv_yeseniavera',
        event_date: '2026-12-09',
        category: 'Permiso',
        description: 'Cita médica',
      }),
    });
    assert.equal(createNovelty.status, 201);
    const created = (await createNovelty.json()).novelties[0];
    assert.equal(created.employee_name, 'Yesenia Vera');
    assert.equal(created.created_by, 'admin');
    const televentas = await fetch(`${origin}/api/novelties?role=tv`, { headers: { Cookie: cookie } });
    assert.equal((await televentas.json()).novelties.length, 1);
    const domiciliarios = await fetch(`${origin}/api/novelties?role=dm`, { headers: { Cookie: cookie } });
    assert.equal((await domiciliarios.json()).novelties.length, 0);

    const updateNovelty = await fetch(`${origin}/api/novelties/${created.id}`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'tv',
        employee_id: 'tv_yeseniavera',
        event_date: '2026-12-10',
        category: 'Incapacidad',
        description: 'Certificado recibido',
      }),
    });
    assert.equal(updateNovelty.status, 200);
    assert.equal((await updateNovelty.json()).novelties[0].category, 'Incapacidad');
    const deleteNovelty = await fetch(`${origin}/api/novelties/${created.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(deleteNovelty.status, 200);
    assert.equal((await (await fetch(`${origin}/api/novelties?role=tv`, {
      headers: { Cookie: cookie },
    })).json()).novelties.length, 0);

    const employeeSalt = 'legacy-employee-salt';
    const employeeHash = crypto.scryptSync('42turnos', employeeSalt, 64).toString('hex');
    db.prepare(`INSERT INTO users
      (username, salt, password_hash, role, employee_id, active, must_change, default_password)
      VALUES (?, ?, ?, 'tv', ?, 1, 0, 0)`)
      .run('yesenia.vera', employeeSalt, employeeHash, 'tv_yeseniavera');
    db.prepare('INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)')
      .run('legacy-employee-session', 'yesenia.vera', Date.now() + 60_000);
    const oldEmployeeSession = await fetch(`${origin}/api/session`, {
      headers: { Cookie: 'sid=legacy-employee-session' },
    });
    assert.equal(oldEmployeeSession.status, 401);
    const employeeLogin = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'yesenia.vera', password: '42turnos' }),
    });
    assert.equal(employeeLogin.status, 401);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    if (payrollApi && payrollApi.listening) {
      await new Promise((resolve) => payrollApi.close(resolve));
    }
    if (previousPayrollUrl === undefined) delete process.env.PAYROLL_API_URL;
    else process.env.PAYROLL_API_URL = previousPayrollUrl;
    if (previousPayrollToken === undefined) delete process.env.PAYROLL_API_TOKEN;
    else process.env.PAYROLL_API_TOKEN = previousPayrollToken;
    if (previousPayrollEncryptionKey === undefined) delete process.env.PAYROLL_CONFIG_ENCRYPTION_KEY;
    else process.env.PAYROLL_CONFIG_ENCRYPTION_KEY = previousPayrollEncryptionKey;
    db.close();
  }
});
