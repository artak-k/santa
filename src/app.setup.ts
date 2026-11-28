import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** HTTP hardening shared by main.ts and the tests. The API is tiny: /health and the Telegram webhook. */
export function configureApp(app: INestApplication): void {
  // Telegram never compresses update bodies. Refusing Content-Encoding keeps body-parser's
  // decompression path (GHSA-27r3-jxmh-p828, unfixed in the NestJS 10 line) unreachable.
  // Registered before the body parser so it runs first.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const enc = req.headers['content-encoding'];
    if (enc && enc.toLowerCase() !== 'identity') {
      res.status(415).end();
      return;
    }
    next();
  });
  // Telegram updates are a few KB; refuse anything big before parsing it.
  (app as unknown as { useBodyParser: (t: string, o: object) => void }).useBodyParser('json', { limit: '256kb' });
  const http = app.getHttpAdapter().getInstance() as { disable?: (k: string) => void };
  http.disable?.('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
}
