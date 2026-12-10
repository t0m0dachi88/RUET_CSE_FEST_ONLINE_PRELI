import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Express application & HTTP endpoints (offline)', () => {
  const logger = createLogger({ level: 'silent' });
  const app = createApp({ config: { jsonBodyLimit: '1mb' }, logger });

  describe('GET /health', () => {
    it('returns HTTP 200 with exact JSON {"status":"ok"}', async () => {
      const response = await request(app).get('/health');

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.text).toBe('{"status":"ok"}');
      expect(response.body).toEqual({ status: 'ok' });
    });

    it('includes a correlation x-request-id header and omits x-powered-by', async () => {
      const response = await request(app).get('/health');

      expect(response.headers['x-request-id']).toBeTruthy();
      expect(response.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('POST /decide (Sprint 1 placeholder)', () => {
    it('returns HTTP 501 clearly indicating development placeholder for a valid JSON object', async () => {
      const response = await request(app)
        .post('/decide')
        .set('Content-Type', 'application/json')
        .send({ session_id: 'S-001', seq: 1, type: 'SESSION_START' });

      expect(response.status).toBe(501);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.body).toMatchObject({
        error: 'NOT_IMPLEMENTED',
        placeholder: true,
      });
      expect(typeof response.body.message).toBe('string');
    });
  });

  describe('Invalid JSON handling', () => {
    it('returns 400 {"error":"MALFORMED_JSON"} on syntactically invalid JSON', async () => {
      const response = await request(app)
        .post('/decide')
        .set('Content-Type', 'application/json')
        .send('{"session_id": "S-001",');

      expect(response.status).toBe(400);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.body).toEqual({ error: 'MALFORMED_JSON' });
    });

    it('returns 400 {"error":"MALFORMED_JSON"} on JSON arrays instead of JSON objects', async () => {
      const response = await request(app)
        .post('/decide')
        .set('Content-Type', 'application/json')
        .send('[1, 2, 3]');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'MALFORMED_JSON' });
    });

    it('returns 400 {"error":"MALFORMED_JSON"} on JSON primitives', async () => {
      for (const payload of ['"just-a-string"', '12345', 'true', 'null']) {
        const response = await request(app)
          .post('/decide')
          .set('Content-Type', 'application/json')
          .send(payload);

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: 'MALFORMED_JSON' });
      }
    });

    it('returns 400 {"error":"MALFORMED_JSON"} on empty request body', async () => {
      const response = await request(app)
        .post('/decide')
        .set('Content-Type', 'application/json')
        .send('');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'MALFORMED_JSON' });
    });

    it('returns 400 {"error":"MALFORMED_JSON"} when Content-Type is not application/json', async () => {
      const response = await request(app)
        .post('/decide')
        .set('Content-Type', 'text/plain')
        .send('plain text body');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'MALFORMED_JSON' });
    });
  });

  describe('Unknown routes', () => {
    it('returns 404 {"error":"NOT_FOUND"} for undefined endpoints', async () => {
      const response = await request(app).get('/unknown-route');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'NOT_FOUND' });
    });
  });
});
