/**
 * Thin controller for GET /health.
 * Returns the exact competition-required payload: {"status":"ok"} with HTTP 200.
 */
export function getHealth(_req, res) {
  res.status(200).json({ status: 'ok' });
}
