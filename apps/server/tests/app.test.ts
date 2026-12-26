import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createTestApp(readinessProbe: () => Promise<boolean> = async () => true) {
  return createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe,
  });
}

describe('HTTP surface', () => {
  it('returns 200 with the exact health body', async () => {
    const response = await request(createTestApp()).get('/api/health').expect(200);

    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['x-request-id']).toMatch(UUID_PATTERN);
  });

  it('returns the 404 envelope for an unknown /api route', async () => {
    const response = await request(createTestApp()).get('/api/does-not-exist').expect(404);

    expect(response.body).toEqual({
      error: 'Not found',
      code: 'NOT_FOUND',
      requestId: expect.stringMatching(UUID_PATTERN),
    });
    expect(Object.keys(response.body).sort()).toEqual(['code', 'error', 'requestId']);
    expect(response.body.requestId).toBe(response.headers['x-request-id']);
    expect(JSON.stringify(response.body)).not.toContain('stack');
  });

  it('returns the 400 INVALID_JSON envelope for malformed JSON', async () => {
    const response = await request(createTestApp())
      .post('/api/health')
      .set('content-type', 'application/json')
      .set('x-request-id', 'malformed-json-request')
      .send('{"broken":')
      .expect(400);

    expect(response.body).toEqual({
      error: 'Malformed JSON body',
      code: 'INVALID_JSON',
      requestId: 'malformed-json-request',
    });
    expect(Object.keys(response.body).sort()).toEqual(['code', 'error', 'requestId']);
    expect(response.headers['x-request-id']).toBe('malformed-json-request');
    expect(JSON.stringify(response.body)).not.toContain('stack');
  });

  it('sets baseline security headers and disables the powered-by header', async () => {
    const response = await request(createTestApp()).get('/api/health').expect(200);

    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(response.headers['permissions-policy']).toContain('camera=()');
    expect(response.headers['strict-transport-security']).toContain('max-age=63072000');
    expect(response.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.headers['pragma']).toBe('no-cache');
  });

  it('returns 404 for missing static assets instead of serving the SPA shell', async () => {
    const webDistDir = mkdtempSync(path.join(tmpdir(), 'krikbuzz-web-assets-'));
    writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>test</title>');
    const app = createApp({ corsOrigin: TEST_CORS_ORIGIN, webDistDir });

    try {
      await request(app).get('/missing.js').expect(404);
      await request(app).get('/robots.txt').expect(404);
      await request(app).get('/favicon.ico').expect(404);
      await request(app).get('/manifest.webmanifest').expect(404);
      await request(app).get('/client-route').expect(200);
    } finally {
      rmSync(webDistDir, { recursive: true, force: true });
    }
  });

  it('reuses a sane incoming request id and replaces an invalid one', async () => {
    const reused = await request(createTestApp())
      .get('/api/health')
      .set('x-request-id', 'client-request-123')
      .expect(200);

    expect(reused.headers['x-request-id']).toBe('client-request-123');

    const replaced = await request(createTestApp())
      .get('/api/health')
      .set('x-request-id', 'invalid request id')
      .expect(200);

    expect(replaced.headers['x-request-id']).toMatch(UUID_PATTERN);
  });

  it('returns 200 ready when the readiness probe succeeds', async () => {
    const response = await request(createTestApp(async () => true))
      .get('/api/readiness')
      .expect(200);

    expect(response.body).toEqual({ status: 'ready' });
  });

  it('returns 503 unavailable when the readiness probe fails', async () => {
    const response = await request(createTestApp(async () => false))
      .get('/api/readiness')
      .expect(503);

    expect(response.body).toEqual({ status: 'unavailable' });
  });

  it('returns 503 unavailable when the readiness probe throws', async () => {
    const response = await request(
      createTestApp(async () => {
        throw new Error('database unavailable');
      }),
    )
      .get('/api/readiness')
      .expect(503);

    expect(response.body).toEqual({ status: 'unavailable' });
  });

  it('returns the 404 envelope for non-API routes when no web build is present', async () => {
    const response = await request(createTestApp()).get('/').expect(404);

    expect(response.body).toEqual({
      error: 'Not found',
      code: 'NOT_FOUND',
      requestId: expect.stringMatching(UUID_PATTERN),
    });
  });

  it('returns the 500 INTERNAL envelope and logs one structured line for an unhandled error', async () => {
    const webDistDir = mkdtempSync(path.join(tmpdir(), 'krikbuzz-web-'));
    const indexPath = path.join(webDistDir, 'index.html');
    writeFileSync(indexPath, '<!doctype html><title>test</title>');
    const app = createApp({
      corsOrigin: TEST_CORS_ORIGIN,
      readinessProbe: async () => true,
      webDistDir,
    });
    rmSync(indexPath);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await request(app)
        .get('/client-route')
        .set('x-request-id', 'unhandled-error-request')
        .expect(500);

      expect(response.body).toEqual({
        error: 'Internal server error',
        code: 'INTERNAL',
        requestId: 'unhandled-error-request',
      });
      expect(Object.keys(response.body).sort()).toEqual(['code', 'error', 'requestId']);
      expect(response.headers['x-request-id']).toBe('unhandled-error-request');
      expect(JSON.stringify(response.body)).not.toContain('stack');

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const loggedLine = errorSpy.mock.calls[0]?.[0];
      expect(typeof loggedLine).toBe('string');
      expect(JSON.parse(loggedLine as string)).toMatchObject({
        level: 'error',
        event: 'unhandled_error',
        requestId: 'unhandled-error-request',
        method: 'GET',
        path: '/client-route',
      });
    } finally {
      errorSpy.mockRestore();
      rmSync(webDistDir, { recursive: true, force: true });
    }
  });
});
