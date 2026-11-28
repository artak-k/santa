import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** HTTP hardening shared by main.ts and the tests. The API is tiny: /health and the Telegram webhook. */
export function configureApp(app: INestApplication): void {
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
