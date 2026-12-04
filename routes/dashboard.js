const express = require('express');
const { queryGet, queryAll, expireOverduePolicies } = require('../db/database');
const { authenticateToken, isAdminRole } = require('../middleware/auth');

const router = express.Router();
router.use(authenticateToken);

router.get('/stats', async (req, res) => {
  try {
    await expireOverduePolicies();

    const adminUser = isAdminRole(req.user.role);
    const ownerId = Number(req.user.id);

    const [statsRow, recentClients, recentPolicies] = adminUser
      ? await Promise.all([
          queryGet(`
            SELECT
              (SELECT COUNT(*) FROM clients) AS totalClients,
              SUM(estado = 'activa') AS activePolicies,
              SUM(estado = 'pendiente') AS pendingPolicies,
              SUM(estado = 'vencida') AS expiredPolicies,
              SUM(estado = 'activa' AND fecha_fin BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 15 DAY)) AS expiringPolicies,
              COALESCE(SUM(CASE WHEN estado = 'activa' THEN prima ELSE 0 END), 0) AS totalPrimas,
              COALESCE(SUM(CASE WHEN estado = 'activa' THEN monto ELSE 0 END), 0) AS totalMontos
            FROM policies
          `),
          queryAll(`
            SELECT c.id, c.nombre, c.apellido, c.cedula, c.ciudad, c.created_at, u.username AS created_by_username
            FROM clients c
            LEFT JOIN users u ON c.created_by = u.id
            ORDER BY c.created_at DESC LIMIT 5
          `),
          queryAll(`
            SELECT p.id, p.policy_number, CONCAT(c.nombre, ' ', c.apellido) as client_name, p.tipo_vehiculo, p.placa, p.estado, u.username AS created_by_username
            FROM policies p
            JOIN clients c ON p.client_id = c.id
            LEFT JOIN users u ON p.created_by = u.id
            ORDER BY p.created_at DESC LIMIT 5
          `)
        ])
      : await Promise.all([
          queryGet(
            `
            SELECT
              (SELECT COUNT(*) FROM clients WHERE created_by = ?) AS totalClients,
              SUM(estado = 'activa') AS activePolicies,
              SUM(estado = 'pendiente') AS pendingPolicies,
              SUM(estado = 'vencida') AS expiredPolicies,
              SUM(estado = 'activa' AND fecha_fin BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 15 DAY)) AS expiringPolicies,
              COALESCE(SUM(CASE WHEN estado = 'activa' THEN prima ELSE 0 END), 0) AS totalPrimas,
              COALESCE(SUM(CASE WHEN estado = 'activa' THEN monto ELSE 0 END), 0) AS totalMontos
            FROM policies
            WHERE created_by = ?
            `,
            [ownerId, ownerId]
          ),
          queryAll(
            'SELECT id, nombre, apellido, cedula, ciudad, created_at FROM clients WHERE created_by = ? ORDER BY created_at DESC LIMIT 5',
            [ownerId]
          ),
          queryAll(
            `
            SELECT p.id, p.policy_number, CONCAT(c.nombre, ' ', c.apellido) as client_name, p.tipo_vehiculo, p.placa, p.estado
            FROM policies p
            JOIN clients c ON p.client_id = c.id
            WHERE p.created_by = ?
            ORDER BY p.created_at DESC LIMIT 5
            `,
            [ownerId]
          )
        ]);

    res.json({
      stats: {
        totalClients: Number(statsRow?.totalClients || 0),
        activePolicies: Number(statsRow?.activePolicies || 0),
        pendingPolicies: Number(statsRow?.pendingPolicies || 0),
        expiredPolicies: Number(statsRow?.expiredPolicies || 0),
        expiringPolicies: Number(statsRow?.expiringPolicies || 0),
        totalPrimas: Number(statsRow?.totalPrimas || 0),
        totalMontos: Number(statsRow?.totalMontos || 0)
      },
      recentClients,
      recentPolicies
    });
  } catch (err) {
    console.error('Error obteniendo estadísticas:', err);
    res.status(500).json({ error: 'Error obteniendo estadísticas.' });
  }
});

module.exports = router;
