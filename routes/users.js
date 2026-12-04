const express = require('express');
const bcrypt = require('bcryptjs');
const { queryAll, queryGet, queryRun, withTransaction } = require('../db/database');
const { authenticateToken, canManageUsers } = require('../middleware/auth');
const { isEmergencyUsername } = require('../utils/emergency-admin');
const { logAudit } = require('../utils/audit');

const router = express.Router();

router.use(authenticateToken);
router.use(canManageUsers);

const ALLOWED_ROLES = ['register', 'admin', 'superadmin'];
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parsePositiveId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function normalizeRole(role) {
  return String(role || '').toLowerCase().trim();
}

function isDuplicateError(err) {
  return Boolean(
    err &&
    (err.code === 'ER_DUP_ENTRY' ||
      err.errno === 1062 ||
      /UNIQUE constraint failed/i.test(String(err.message || '')))
  );
}

router.get('/', async (req, res) => {
  try {
    let query = 'SELECT id, username, email, role, active, password_hint, created_at FROM users';
    if (normalizeRole(req.user.role) !== 'superadmin') {
      query += " WHERE LOWER(TRIM(role)) != 'superadmin'";
    }

    const rows = await queryAll(query);
    const users = rows.map(u => ({
      ...u,
      active: Number(u.active) ? 1 : 0,
      is_emergency: isEmergencyUsername(u.username)
    }));
    res.json({ users });
  } catch (err) {
    console.error('Error al obtener usuarios:', err);
    res.status(500).json({ error: 'Error al obtener usuarios.' });
  }
});

router.post('/', async (req, res) => {
  try {
    let { username, email, password, role, password_hint } = req.body;
    const cleanUsername = typeof username === 'string' ? username.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim() : '';

    if (!cleanUsername || !cleanEmail || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Usuario, email y contraseña son obligatorios.' });
    }
    if (!EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({ error: 'Formato de correo electrónico inválido.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
    }

    role = role ? normalizeRole(role) : 'register';
    if (!ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Rol inválido.' });
    }

    if (normalizeRole(req.user.role) !== 'superadmin' && role === 'superadmin') {
      return res.status(403).json({ error: 'No puedes asignar el rol Superadmin.' });
    }

    const password_hash = await bcrypt.hash(password, 10);
    const result = await queryRun(
      'INSERT INTO users (username, email, password_hash, role, password_hint) VALUES (?, ?, ?, ?, ?)',
      [cleanUsername, cleanEmail, password_hash, role, password_hint ? String(password_hint).trim() : null]
    );
    await logAudit({ req, action: 'CREATE', entity: 'user', entityId: result.lastInsertRowid, details: { username: cleanUsername, role } });
    res.status(201).json({ message: 'Usuario creado con éxito', id: result.lastInsertRowid });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ error: 'Ya existe un usuario con ese nombre o correo.' });
    }
    console.error('Error al crear usuario:', err);
    res.status(500).json({ error: 'Error al crear usuario.' });
  }
});

router.patch('/:id/status', async (req, res) => {
  try {
    const targetUserId = parsePositiveId(req.params.id);
    if (!targetUserId) return res.status(400).json({ error: 'ID de usuario inválido.' });

    const { active } = req.body || {};
    if (active === undefined || active === null) {
      return res.status(400).json({ error: 'El estado activo es obligatorio.' });
    }
    const nextActive = active === true || active === 1 || active === '1' ? 1 : 0;

    const targetUser = await queryGet('SELECT id, username, role, active FROM users WHERE id = ?', [targetUserId]);
    if (!targetUser) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const actorId = Number(req.user.id);
    const actorRole = normalizeRole(req.user.role);
    const currentTargetRole = normalizeRole(targetUser.role);

    if (actorId === targetUserId && !nextActive) {
      return res.status(400).json({ error: 'No puedes desactivar tu propia cuenta.' });
    }

    if (actorRole !== 'superadmin' && currentTargetRole !== 'register') {
      return res.status(403).json({ error: 'No tienes permisos para activar o desactivar a este usuario.' });
    }

    if (isEmergencyUsername(targetUser.username) && !nextActive) {
      return res.status(400).json({ error: 'No se puede desactivar la cuenta superadmin de emergencia.' });
    }

    if (currentTargetRole === 'superadmin' && Number(targetUser.active) === 1 && !nextActive) {
      const saCount = await queryGet("SELECT COUNT(*) as total FROM users WHERE LOWER(TRIM(role)) = 'superadmin' AND active = 1");
      if (saCount && Number(saCount.total) <= 1) {
        return res.status(400).json({ error: 'Debe existir al menos un superadmin activo en el sistema.' });
      }
    }

    await queryRun('UPDATE users SET active = ? WHERE id = ?', [nextActive, targetUserId]);
    await logAudit({
      req,
      action: nextActive ? 'ACTIVATE' : 'DEACTIVATE',
      entity: 'user',
      entityId: targetUserId,
      details: { username: targetUser.username, active: nextActive }
    });
    res.json({
      message: nextActive ? 'Usuario activado correctamente' : 'Usuario desactivado correctamente',
      active: nextActive
    });
  } catch (err) {
    console.error('Error al cambiar estado del usuario:', err);
    res.status(500).json({ error: 'Error al cambiar estado del usuario.' });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const { username, email, role, active, password, password_hint } = req.body;
    const targetUserId = parsePositiveId(req.params.id);
    if (!targetUserId) return res.status(400).json({ error: 'ID de usuario inválido.' });

    const targetUser = await queryGet('SELECT * FROM users WHERE id = ?', [targetUserId]);
    if (!targetUser) return res.status(404).json({ error: 'Usuario no encontrado' });

    const actorId = Number(req.user.id);
    const actorRole = normalizeRole(req.user.role);
    const currentTargetRole = normalizeRole(targetUser.role);
    const isSelf = actorId === targetUserId;
    const isEmergencyTarget = isEmergencyUsername(targetUser.username);

    const nextRole = role !== undefined ? normalizeRole(role) : currentTargetRole;
    if (!ALLOWED_ROLES.includes(nextRole)) {
      return res.status(400).json({ error: 'Rol inválido.' });
    }

    if (actorRole !== 'superadmin') {
      if (currentTargetRole !== 'register' && !isSelf) {
        return res.status(403).json({ error: 'No tienes permisos para modificar a este usuario.' });
      }
      if (nextRole !== currentTargetRole) {
        return res.status(403).json({ error: 'Solo un usuario Superadmin puede cambiar el rol de un usuario.' });
      }
    }

    const nextUsername = typeof username === 'string' && username.trim() ? username.trim() : targetUser.username;
    const nextEmail = typeof email === 'string' && email.trim() ? email.trim() : targetUser.email;
    if (!EMAIL_REGEX.test(nextEmail)) {
      return res.status(400).json({ error: 'Formato de correo electrónico inválido.' });
    }

    const currentActive = Number(targetUser.active) ? 1 : 0;
    const nextActive = active !== undefined
      ? (active === true || active === 1 || active === '1' ? 1 : 0)
      : currentActive;
    const nextHint = password_hint !== undefined
      ? (password_hint ? String(password_hint).trim() : null)
      : targetUser.password_hint;

    if (isSelf && !nextActive) {
      return res.status(400).json({ error: 'No puedes desactivar tu propia cuenta.' });
    }
    if (nextActive !== currentActive && actorRole !== 'superadmin' && currentTargetRole !== 'register') {
      return res.status(403).json({ error: 'No tienes permisos para activar o desactivar a este usuario.' });
    }

    if (isEmergencyTarget) {
      if (nextUsername.toLowerCase() !== String(targetUser.username || '').trim().toLowerCase()) {
        return res.status(400).json({ error: 'No se puede cambiar el nombre de la cuenta superadmin de emergencia.' });
      }
      if (nextRole !== 'superadmin' || !nextActive) {
        return res.status(400).json({ error: 'No se puede degradar ni desactivar la cuenta superadmin de emergencia.' });
      }
    }

    const wantsPasswordChange = typeof password === 'string' && password.length > 0;
    if (wantsPasswordChange) {
      if (isEmergencyTarget) {
        return res.status(403).json({ error: 'No se puede cambiar la contraseña del usuario de emergencia desde el sistema.' });
      }
      if (actorRole !== 'superadmin' && !isSelf && currentTargetRole !== 'register') {
        return res.status(403).json({ error: 'No tienes permisos para cambiar la contraseña de este usuario.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
      }
    }

    if (currentTargetRole === 'superadmin' && currentActive === 1 && (nextRole !== 'superadmin' || !nextActive)) {
      const saCount = await queryGet("SELECT COUNT(*) as total FROM users WHERE LOWER(TRIM(role)) = 'superadmin' AND active = 1");
      if (saCount && Number(saCount.total) <= 1) {
        return res.status(400).json({ error: 'Debe existir al menos un superadmin activo en el sistema.' });
      }
    }

    let updateQuery = 'UPDATE users SET username = ?, email = ?, role = ?, active = ?, password_hint = ? WHERE id = ?';
    let params = [nextUsername, nextEmail, nextRole, nextActive, nextHint, targetUserId];

    if (wantsPasswordChange) {
      const password_hash = await bcrypt.hash(password, 10);
      updateQuery = 'UPDATE users SET username = ?, email = ?, role = ?, active = ?, password_hash = ?, password_hint = ? WHERE id = ?';
      params = [nextUsername, nextEmail, nextRole, nextActive, password_hash, nextHint, targetUserId];
    }

    await queryRun(updateQuery, params);
    await logAudit({
      req,
      action: 'UPDATE',
      entity: 'user',
      entityId: targetUserId,
      details: { username: nextUsername, role: nextRole, active: nextActive, passwordChanged: wantsPasswordChange }
    });
    res.json({ message: 'Usuario actualizado correctamente' });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ error: 'Ya existe un usuario con ese nombre o correo.' });
    }
    console.error('Error al actualizar usuario:', err);
    res.status(500).json({ error: 'Error al actualizar usuario.' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const targetUserId = parsePositiveId(req.params.id);
    if (!targetUserId) return res.status(400).json({ error: 'ID de usuario inválido.' });
    if (targetUserId === Number(req.user.id)) return res.status(400).json({ error: 'No puedes eliminar tu propia cuenta' });

    const targetUser = await queryGet('SELECT username, role, active FROM users WHERE id = ?', [targetUserId]);
    if (!targetUser) return res.status(404).json({ error: 'Usuario no encontrado' });

    if (isEmergencyUsername(targetUser.username)) {
      return res.status(400).json({ error: 'No se puede eliminar el usuario superadmin de emergencia.' });
    }

    const currentTargetRole = normalizeRole(targetUser.role);
    if (normalizeRole(req.user.role) !== 'superadmin' && currentTargetRole !== 'register') {
      return res.status(403).json({ error: 'No tienes permitido eliminar a un Admin o Super Admin.' });
    }

    if (currentTargetRole === 'superadmin' && Number(targetUser.active) === 1) {
      const saCount = await queryGet("SELECT COUNT(*) as total FROM users WHERE LOWER(TRIM(role)) = 'superadmin' AND active = 1");
      if (saCount && Number(saCount.total) <= 1) {
        return res.status(400).json({ error: 'No se puede eliminar el último superadmin activo.' });
      }
    }

    await withTransaction(async (tx) => {
      await tx.queryRun('UPDATE clients SET created_by = NULL WHERE created_by = ?', [targetUserId]);
      await tx.queryRun('UPDATE policies SET created_by = NULL WHERE created_by = ?', [targetUserId]);
      await tx.queryRun('DELETE FROM users WHERE id = ?', [targetUserId]);
    });

    await logAudit({ req, action: 'DELETE', entity: 'user', entityId: targetUserId, details: { username: targetUser.username } });
    res.json({ message: 'Usuario eliminado exitosamente' });
  } catch (err) {
    console.error('Error al eliminar usuario:', err);
    res.status(500).json({ error: 'Error al eliminar usuario.' });
  }
});

module.exports = router;
