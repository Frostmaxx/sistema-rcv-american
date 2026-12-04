const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { signPolicyVerification, verifyPolicySignature } = require('../utils/qr-signature');
const { createRateLimiter } = require('../utils/rate-limiter');
const { extractCoverageItems } = require('../utils/coverages');
const { verifyEmergencyCredentials, getEmergencyConfig } = require('../utils/emergency-admin');
const { securityHeaders } = require('../middleware/security');

const BASE = process.env.TEST_BASE_URL || `http://127.0.0.1:${process.env.PORT || 4000}`;

test('securityHeaders sets X-Robots-Tag to block search engine indexing', () => {
  const headers = {};
  const req = { secure: false, headers: {} };
  const res = {
    setHeader(key, val) {
      headers[key.toLowerCase()] = val;
    }
  };
  let nextCalled = false;
  securityHeaders(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(headers['x-robots-tag'], 'noindex, nofollow, noarchive, nosnippet');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
});

test('QR HMAC signature verifies valid, rejects tampered, allows legacy', () => {
  const sig = signPolicyVerification('00000422');
  assert.match(sig, /^[0-9a-f]{16}$/);
  assert.equal(verifyPolicySignature('00000422', sig), 'valid');
  assert.equal(verifyPolicySignature('00000422', '0000000000000000'), 'invalid');
  assert.equal(verifyPolicySignature('00000422', ''), 'legacy');
});

test('Rate limiter blocks after max hits and resets cleanly', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 3 });
  assert.equal(limiter.isBlocked('k1'), false);
  limiter.recordFailure('k1');
  limiter.recordFailure('k1');
  limiter.recordFailure('k1');
  assert.equal(limiter.isBlocked('k1'), true);
  limiter.resetKey('k1');
  assert.equal(limiter.isBlocked('k1'), false);
});

test('extractCoverageItems aggregates items and totals numerically', () => {
  const res = extractCoverageItems({
    prima: '33.00',
    cob_1_nombre: 'Daños a cosas',
    cob_1_monto: '2000.00',
    cob_2_nombre: 'Daños a personas',
    cob_2_monto: '2505.50'
  });
  assert.equal(res.prima, 33);
  assert.equal(res.totalMonto, 4505.5);
  assert.equal(res.items.length, 2);
});

test('Emergency superadmin credentials verify against .env configuration', async () => {
  const cfg = getEmergencyConfig();
  assert.ok(cfg.username);
  if (cfg.password) {
    assert.equal(await verifyEmergencyCredentials(cfg.username, cfg.password), true);
    assert.equal(await verifyEmergencyCredentials(cfg.username, 'wrong_pass'), false);
  }
});

test('Live server endpoints: health, emergency login, signed QR, CSV export & audit', async (t) => {
  let healthRes;
  try {
    healthRes = await fetch(`${BASE}/api/health`);
  } catch {
    t.skip('Servidor local no está activo en ' + BASE);
    return;
  }
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.db, 'connected');

  const cfg = getEmergencyConfig();
  if (!cfg.password) {
    t.skip('EMERGENCY_SUPERADMIN_PASSWORD no definido en .env');
    return;
  }

  // Login as emergency superadmin
  const loginRes = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cfg.username, password: cfg.password })
  });
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.user.role, 'superadmin');
  const hdr = { Authorization: `Bearer ${loginJson.token}` };

  // Fetch policy 448 and verify signed QR vs tampered QR
  const polRes = await fetch(`${BASE}/api/policies/448`, { headers: hdr });
  assert.equal(polRes.status, 200);
  const polJson = await polRes.json();
  assert.ok(polJson.policy.qr_sig);

  const validQr = await fetch(`${BASE}/api/verify/${polJson.policy.policy_number}?sig=${polJson.policy.qr_sig}`);
  assert.equal(validQr.status, 200);
  const validQrJson = await validQr.json();
  assert.equal(validQrJson.policy.signature_status, 'valid');

  const badQr = await fetch(`${BASE}/api/verify/${polJson.policy.policy_number}?sig=deadbeefdeadbeef`);
  assert.equal(badQr.status, 403);

  // CSV export
  const csvRes = await fetch(`${BASE}/api/policies/export`, { headers: hdr });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);

  // Audit logs accessible by superadmin
  const auditRes = await fetch(`${BASE}/api/audit?limit=5`, { headers: hdr });
  assert.equal(auditRes.status, 200);
  const auditJson = await auditRes.json();
  assert.ok(Array.isArray(auditJson.logs) && auditJson.logs.length > 0);
});

test('User management hierarchy: status toggle, password rules, role change & safe delete', async (t) => {
  try {
    const h = await fetch(`${BASE}/api/health`);
    if (h.status !== 200) return t.skip('Servidor local no saludable');
  } catch {
    return t.skip('Servidor local no está activo en ' + BASE);
  }

  const cfg = getEmergencyConfig();
  if (!cfg.password) {
    return t.skip('EMERGENCY_SUPERADMIN_PASSWORD no definido en .env');
  }

  const login = async (username, password) => {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    return { status: r.status, body: await r.json() };
  };

  const api = async (method, pathUrl, token, body) => {
    const r = await fetch(`${BASE}${pathUrl}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    return { status: r.status, body: await r.json() };
  };

  const saLogin = await login(cfg.username, cfg.password);
  assert.equal(saLogin.status, 200);
  const saToken = saLogin.body.token;
  const saId = saLogin.body.user.id;

  const suffix = Date.now().toString().slice(-6);
  const createdIds = [];

  try {
    // Create adminA, adminB, registerA as superadmin
    const rAdminA = await api('POST', '/api/users', saToken, {
      username: `adm_a_${suffix}`,
      email: `adm_a_${suffix}@rcv.test`,
      password: 'Password123',
      role: 'admin'
    });
    assert.equal(rAdminA.status, 201);
    const adminAId = rAdminA.body.id;
    createdIds.push(adminAId);

    const rAdminB = await api('POST', '/api/users', saToken, {
      username: `adm_b_${suffix}`,
      email: `adm_b_${suffix}@rcv.test`,
      password: 'Password123',
      role: 'admin'
    });
    assert.equal(rAdminB.status, 201);
    const adminBId = rAdminB.body.id;
    createdIds.push(adminBId);

    const rReg = await api('POST', '/api/users', saToken, {
      username: `reg_a_${suffix}`,
      email: `reg_a_${suffix}@rcv.test`,
      password: 'Password123',
      role: 'register'
    });
    assert.equal(rReg.status, 201);
    const regId = rReg.body.id;
    createdIds.push(regId);

    const adminALogin = await login(`adm_a_${suffix}`, 'Password123');
    assert.equal(adminALogin.status, 200);
    const adminAToken = adminALogin.body.token;

    const regLogin = await login(`reg_a_${suffix}`, 'Password123');
    assert.equal(regLogin.status, 200);
    const regToken = regLogin.body.token;

    // 1. Register user cannot toggle status
    const regToggle = await api('PATCH', `/api/users/${adminBId}/status`, regToken, { active: 0 });
    assert.equal(regToggle.status, 403);

    // 2. Admin can deactivate/activate register user, and deactivated session is immediately revoked
    const deactReg = await api('PATCH', `/api/users/${regId}/status`, adminAToken, { active: 0 });
    assert.equal(deactReg.status, 200);
    assert.equal(deactReg.body.active, 0);

    const revokedCheck = await api('GET', '/api/dashboard/stats', regToken);
    assert.equal(revokedCheck.status, 401);

    const reactReg = await api('PATCH', `/api/users/${regId}/status`, adminAToken, { active: 1 });
    assert.equal(reactReg.status, 200);
    assert.equal(reactReg.body.active, 1);

    // 3. Admin cannot deactivate another admin or self
    const deactOtherAdmin = await api('PATCH', `/api/users/${adminBId}/status`, adminAToken, { active: 0 });
    assert.equal(deactOtherAdmin.status, 403);

    const deactSelf = await api('PATCH', `/api/users/${adminAId}/status`, adminAToken, { active: 0 });
    assert.equal(deactSelf.status, 400);

    // 4. Admin can change own password and lower-hierarchy (register) password, NOT another admin's
    const ownPass = await api('PUT', `/api/users/${adminAId}`, adminAToken, { password: 'NewPassOwn123' });
    assert.equal(ownPass.status, 200);
    assert.equal((await login(`adm_a_${suffix}`, 'NewPassOwn123')).status, 200);

    const regPass = await api('PUT', `/api/users/${regId}`, adminAToken, { password: 'NewPassReg123' });
    assert.equal(regPass.status, 200);
    assert.equal((await login(`reg_a_${suffix}`, 'NewPassReg123')).status, 200);

    const otherAdminPass = await api('PUT', `/api/users/${adminBId}`, adminAToken, { password: 'HackedPass123' });
    assert.equal(otherAdminPass.status, 403);

    // 5. Role change strictly restricted to superadmin
    const adminRoleChangeReg = await api('PUT', `/api/users/${regId}`, adminAToken, { role: 'admin' });
    assert.equal(adminRoleChangeReg.status, 403);

    const adminRoleChangeSelf = await api('PUT', `/api/users/${adminAId}`, adminAToken, { role: 'register' });
    assert.equal(adminRoleChangeSelf.status, 403);

    const saRoleChange = await api('PUT', `/api/users/${regId}`, saToken, { role: 'admin' });
    assert.equal(saRoleChange.status, 200);
    const saRoleRestore = await api('PUT', `/api/users/${regId}`, saToken, { role: 'register' });
    assert.equal(saRoleRestore.status, 200);

    // 6. Superadmin can change any user's password EXCEPT emergency user
    const saChangeAdminB = await api('PUT', `/api/users/${adminBId}`, saToken, { password: 'SuperChanged123' });
    assert.equal(saChangeAdminB.status, 200);
    assert.equal((await login(`adm_b_${suffix}`, 'SuperChanged123')).status, 200);

    const saChangeEmergencyPass = await api('PUT', `/api/users/${saId}`, saToken, { password: 'TryChangeEmg123' });
    assert.equal(saChangeEmergencyPass.status, 403);

    const saDeactEmergency = await api('PATCH', `/api/users/${saId}/status`, saToken, { active: 0 });
    assert.equal(saDeactEmergency.status, 400);

    // 7. Superadmin can deactivate/reactivate another admin
    const saDeactAdminB = await api('PATCH', `/api/users/${adminBId}/status`, saToken, { active: 0 });
    assert.equal(saDeactAdminB.status, 200);
    const saReactAdminB = await api('PATCH', `/api/users/${adminBId}/status`, saToken, { active: 1 });
    assert.equal(saReactAdminB.status, 200);
  } finally {
    for (const uid of createdIds) {
      await api('DELETE', `/api/users/${uid}`, saToken).catch(() => {});
    }
  }
});

test('Client & policy visibility and permissions: superadmin/admin see all, register sees only own', async (t) => {
  try {
    const h = await fetch(`${BASE}/api/health`);
    if (h.status !== 200) return t.skip('Servidor local no saludable');
  } catch {
    return t.skip('Servidor local no está activo en ' + BASE);
  }

  const cfg = getEmergencyConfig();
  if (!cfg.password) return t.skip('EMERGENCY_SUPERADMIN_PASSWORD no definido en .env');

  const login = async (username, password) => {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    return { status: r.status, body: await r.json() };
  };

  const api = async (method, pathUrl, token, body) => {
    const r = await fetch(`${BASE}${pathUrl}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    return { status: r.status, body: await r.json() };
  };

  const saToken = (await login(cfg.username, cfg.password)).body.token;
  const suffix = Date.now().toString().slice(-6);
  const cleanup = { policies: [], clients: [], users: [] };

  try {
    const uAdmin = await api('POST', '/api/users', saToken, { username: `vis_adm_${suffix}`, email: `vis_adm_${suffix}@rcv.test`, password: 'Password123', role: 'admin' });
    const uReg1 = await api('POST', '/api/users', saToken, { username: `vis_r1_${suffix}`, email: `vis_r1_${suffix}@rcv.test`, password: 'Password123', role: 'register' });
    const uReg2 = await api('POST', '/api/users', saToken, { username: `vis_r2_${suffix}`, email: `vis_r2_${suffix}@rcv.test`, password: 'Password123', role: 'register' });
    cleanup.users.push(uAdmin.body.id, uReg1.body.id, uReg2.body.id);

    const adminToken = (await login(`vis_adm_${suffix}`, 'Password123')).body.token;
    const reg1Token = (await login(`vis_r1_${suffix}`, 'Password123')).body.token;
    const reg2Token = (await login(`vis_r2_${suffix}`, 'Password123')).body.token;

    // Fresh register sees 0 clients, 0 policies, 0 dashboard stats
    const r1ClientsInit = await api('GET', '/api/clients', reg1Token);
    assert.equal(r1ClientsInit.status, 200);
    assert.equal(r1ClientsInit.body.pagination.total, 0);

    const r1PoliciesInit = await api('GET', '/api/policies', reg1Token);
    assert.equal(r1PoliciesInit.status, 200);
    assert.equal(r1PoliciesInit.body.pagination.total, 0);

    const r1StatsInit = await api('GET', '/api/dashboard/stats', reg1Token);
    assert.equal(r1StatsInit.status, 200);
    assert.equal(r1StatsInit.body.stats.totalClients, 0);

    // Get an active coverage name
    const covs = await api('GET', '/api/coverages', saToken);
    const covName = covs.body.coverages[0].nombre;

    // reg1 creates client1 & policy1; reg2 creates client2 & policy2
    const c1 = await api('POST', '/api/clients', reg1Token, { cedula: `V-81${suffix}`, nombre: 'RegUno', apellido: 'Cliente' });
    assert.equal(c1.status, 201);
    cleanup.clients.push(c1.body.client.id);

    const c2 = await api('POST', '/api/clients', reg2Token, { cedula: `V-82${suffix}`, nombre: 'RegDos', apellido: 'Cliente' });
    assert.equal(c2.status, 201);
    cleanup.clients.push(c2.body.client.id);

    const today = new Date().toISOString().slice(0, 10);
    const nextYr = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);

    const p1 = await api('POST', '/api/policies', reg1Token, {
      client_id: c1.body.client.id, tipo_vehiculo: 'Sedán', placa: `R1${suffix.slice(-4)}`,
      marca: 'Toyota', modelo: 'Yaris', anio: 2022, cobertura: covName, fecha_inicio: today, fecha_fin: nextYr
    });
    assert.equal(p1.status, 201);
    cleanup.policies.push(p1.body.policy.id);

    const p2 = await api('POST', '/api/policies', reg2Token, {
      client_id: c2.body.client.id, tipo_vehiculo: 'Sedán', placa: `R2${suffix.slice(-4)}`,
      marca: 'Ford', modelo: 'Fiesta', anio: 2021, cobertura: covName, fecha_inicio: today, fecha_fin: nextYr
    });
    assert.equal(p2.status, 201);
    cleanup.policies.push(p2.body.policy.id);

    // reg1 sees ONLY client1 and policy1
    const r1Clients = await api('GET', '/api/clients', reg1Token);
    assert.equal(r1Clients.body.pagination.total, 1);
    assert.equal(r1Clients.body.clients[0].id, c1.body.client.id);

    const r1Policies = await api('GET', '/api/policies', reg1Token);
    assert.equal(r1Policies.body.pagination.total, 1);
    assert.equal(r1Policies.body.policies[0].id, p1.body.policy.id);

    // reg1 CANNOT view/edit reg2's client or policy, nor issue policy for reg2's client
    assert.equal((await api('GET', `/api/clients/${c2.body.client.id}`, reg1Token)).status, 403);
    assert.equal((await api('PUT', `/api/clients/${c2.body.client.id}`, reg1Token, { nombre: 'Hack' })).status, 403);
    assert.equal((await api('GET', `/api/policies/${p2.body.policy.id}`, reg1Token)).status, 403);
    assert.equal((await api('PUT', `/api/policies/${p2.body.policy.id}`, reg1Token, { marca: 'Hack' })).status, 403);
    assert.equal((await api('POST', `/api/policies/${p2.body.policy.id}/renew`, reg1Token)).status, 403);
    assert.equal((await api('POST', '/api/policies', reg1Token, {
      client_id: c2.body.client.id, tipo_vehiculo: 'Sedán', placa: 'HACK99',
      marca: 'Ford', modelo: 'Ka', anio: 2020, cobertura: covName, fecha_inicio: today, fecha_fin: nextYr
    })).status, 403);

    // reg1 CAN modify own client & own policy, CANNOT change status or delete
    assert.equal((await api('PUT', `/api/clients/${c1.body.client.id}`, reg1Token, { ciudad: 'Valencia' })).status, 200);
    assert.equal((await api('PUT', `/api/policies/${p1.body.policy.id}`, reg1Token, { color: 'Azul' })).status, 200);
    assert.equal((await api('PUT', `/api/policies/${p1.body.policy.id}`, reg1Token, { estado: 'cancelada' })).status, 403);
    assert.equal((await api('PATCH', `/api/policies/${p1.body.policy.id}/status`, reg1Token, { estado: 'cancelada' })).status, 403);
    assert.equal((await api('DELETE', `/api/policies/${p1.body.policy.id}`, reg1Token)).status, 403);
    assert.equal((await api('DELETE', `/api/clients/${c1.body.client.id}`, reg1Token)).status, 403);

    // admin CAN see both with created_by_username, edit both, change status, and delete
    const admClient1 = await api('GET', `/api/clients/${c1.body.client.id}`, adminToken);
    assert.equal(admClient1.status, 200);
    assert.equal(admClient1.body.client.created_by_username, `vis_r1_${suffix}`);
    assert.equal((await api('GET', `/api/clients/${c2.body.client.id}`, adminToken)).status, 200);
    const admPolicy1 = await api('GET', `/api/policies/${p1.body.policy.id}`, adminToken);
    assert.equal(admPolicy1.status, 200);
    assert.equal(admPolicy1.body.policy.created_by_username, `vis_r1_${suffix}`);
    assert.equal((await api('GET', `/api/policies/${p2.body.policy.id}`, adminToken)).status, 200);
    assert.equal((await api('PUT', `/api/policies/${p1.body.policy.id}`, adminToken, { estado: 'pendiente' })).status, 200);
    assert.equal((await api('PATCH', `/api/policies/${p2.body.policy.id}/status`, adminToken, { estado: 'cancelada' })).status, 200);
    assert.equal((await api('DELETE', `/api/policies/${p1.body.policy.id}`, adminToken)).status, 200);
    cleanup.policies = cleanup.policies.filter(id => id !== p1.body.policy.id);

    // superadmin CAN see, edit, change status, and delete everything
    assert.equal((await api('PATCH', `/api/policies/${p2.body.policy.id}/status`, saToken, { estado: 'activa' })).status, 200);
    assert.equal((await api('DELETE', `/api/policies/${p2.body.policy.id}`, saToken)).status, 200);
    cleanup.policies = cleanup.policies.filter(id => id !== p2.body.policy.id);
    assert.equal((await api('DELETE', `/api/clients/${c1.body.client.id}`, adminToken)).status, 200);
    cleanup.clients = cleanup.clients.filter(id => id !== c1.body.client.id);
    assert.equal((await api('DELETE', `/api/clients/${c2.body.client.id}`, saToken)).status, 200);
    cleanup.clients = cleanup.clients.filter(id => id !== c2.body.client.id);
  } finally {
    for (const pid of cleanup.policies) await api('DELETE', `/api/policies/${pid}`, saToken).catch(() => {});
    for (const cid of cleanup.clients) await api('DELETE', `/api/clients/${cid}`, saToken).catch(() => {});
    for (const uid of cleanup.users) await api('DELETE', `/api/users/${uid}`, saToken).catch(() => {});
  }
});
