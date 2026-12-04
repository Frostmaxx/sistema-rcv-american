const crypto = require('crypto');
const bcrypt = require('bcryptjs');

function getEmergencyConfig() {
  const username = (process.env.EMERGENCY_USERNAME || process.env.EMERGENCY_SUPERADMIN_USER || 'superadmin').trim();
  const email = (process.env.EMERGENCY_EMAIL || process.env.EMERGENCY_SUPERADMIN_EMAIL || 'superadmin@rcv.local').trim();
  const password = process.env.EMERGENCY_PASSWORD || process.env.EMERGENCY_SUPERADMIN_PASSWORD || '';
  const passwordHash = process.env.EMERGENCY_SUPERADMIN_PASSWORD_HASH || '';

  return { username, email, password, passwordHash };
}

function isEmergencyUsername(username) {
  const cfg = getEmergencyConfig();
  const target = String(username || '').trim().toLowerCase();
  return Boolean(target && cfg.username && target === cfg.username.toLowerCase());
}

async function verifyEmergencyCredentials(username, password) {
  const u = String(username || '').trim().toLowerCase();
  const p = String(password || '');
  if (!u || !p) return false;

  const cfg = getEmergencyConfig();
  if (!cfg.username || u !== cfg.username.toLowerCase()) {
    return false;
  }

  if (cfg.passwordHash) {
    return bcrypt.compare(p, cfg.passwordHash);
  }

  if (cfg.password) {
    const a = Buffer.from(p, 'utf8');
    const b = Buffer.from(cfg.password, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  return false;
}

async function getEmergencyPasswordHash() {
  const cfg = getEmergencyConfig();
  if (cfg.passwordHash) return cfg.passwordHash;
  if (cfg.password) return bcrypt.hash(cfg.password, 10);
  return null;
}

module.exports = { getEmergencyConfig, isEmergencyUsername, verifyEmergencyCredentials, getEmergencyPasswordHash };
