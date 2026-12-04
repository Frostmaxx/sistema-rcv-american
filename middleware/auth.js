const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { queryGet } = require('../db/database');

let fallbackJwtSecret = null;

function getJwtSecret() {
  const configured = process.env.JWT_SECRET && process.env.JWT_SECRET.trim();
  if (configured && configured !== 'secret') {
    return configured;
  }
  if (!fallbackJwtSecret) {
    fallbackJwtSecret = crypto.randomBytes(32).toString('hex');
    console.warn(
      '⚠️  JWT_SECRET no está configurado (o usa el valor inseguro por defecto). Se generó un secreto temporal para esta ejecución.'
    );
  }
  return fallbackJwtSecret;
}

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) return res.status(401).json({ error: 'Acceso denegado, token faltante.' });

  jwt.verify(token, getJwtSecret(), async (err, decoded) => {
    if (err) return res.status(401).json({ error: 'Token inválido o expirado.' });

    try {
      if (decoded.isEmergency && String(decoded.role || '').toLowerCase().trim() === 'superadmin') {
        if (Number(decoded.id) > 0) {
          try {
            const dbUser = await queryGet('SELECT id, username, role, active FROM users WHERE id = ?', [decoded.id]);
            if (dbUser && dbUser.active) {
              req.user = { id: dbUser.id, username: dbUser.username, role: dbUser.role, isEmergency: true };
              return next();
            }
          } catch {}
        }
        req.user = { id: decoded.id || 0, username: decoded.username, role: 'superadmin', isEmergency: true };
        return next();
      }

      const dbUser = await queryGet('SELECT id, username, role, active FROM users WHERE id = ?', [decoded.id]);
      if (!dbUser || !dbUser.active) {
        return res.status(401).json({ error: 'Cuenta inactiva o inexistente. Inicie sesión nuevamente.' });
      }

      req.user = { id: dbUser.id, username: dbUser.username, role: dbUser.role };
      next();
    } catch (dbErr) {
      console.error('Error validando sesión de usuario:', dbErr.message);
      return res.status(503).json({ error: 'Error validando la sesión del usuario.' });
    }
  });
}

function requireRoles(...roles) {
  const allowed = roles.map(r => String(r).toLowerCase().trim());
  return (req, res, next) => {
    const userRole = req.user && String(req.user.role || '').toLowerCase().trim();
    if (userRole && allowed.includes(userRole)) {
      return next();
    }
    return res.status(403).json({ error: 'Acceso denegado. No tienes permisos suficientes.' });
  };
}

function isAdminRole(role) {
  const normalized = String(role || '').toLowerCase().trim();
  return normalized === 'superadmin' || normalized === 'admin';
}

const requireAdmin = requireRoles('superadmin', 'admin');
const canManageUsers = requireAdmin;

module.exports = { authenticateToken, canManageUsers, requireAdmin, requireRoles, isAdminRole, getJwtSecret };