// SPDX-License-Identifier: Apache-2.0
import { json } from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { CountryConfig } from '../core/config/country-config';

/**
 * A larger request body for the two routes that carry a photograph (ADR-0005), and only
 * where a jurisdiction accepts one.
 *
 * Every other route keeps the parser's default limit, and so do these two on a deployment
 * whose portrait mode is `none` everywhere: the allowance exists because a photograph does
 * not fit in 100 kB, not because a larger body is harmless. It is sized from the largest
 * `portrait.maxBytes` a loaded configuration declares, base64-encoded, with room for the rest
 * of the request. The jurisdiction's own limit is applied to the decoded image by the engine.
 *
 * The parser runs before the operator guard, as every body parser does, which is the reason
 * the limit is as tight as the configuration allows and not a round number.
 */
const PORTRAIT_ROUTES = [/^\/residency\/issue\/?$/, /^\/residency\/[^/]+\/capture\/?$/];

/** The body limit in bytes, or 0 when no loaded jurisdiction accepts a photograph. */
export function portraitBodyLimit(configs: CountryConfig[]): number {
  const largest = configs
    .filter((c) => c.enrolment.portrait.mode !== 'none')
    .reduce((max, c) => Math.max(max, c.enrolment.portrait.maxBytes), 0);
  return largest === 0 ? 0 : Math.ceil((largest * 4) / 3) + 64_000;
}

export function portraitBodyParser(configs: () => CountryConfig[]) {
  let parser: ReturnType<typeof json> | undefined;
  let builtFor = -1;
  return (req: Request, res: Response, next: NextFunction): void => {
    if ((req.method !== 'POST' && req.method !== 'PUT') || !PORTRAIT_ROUTES.some((r) => r.test(req.path))) {
      return next();
    }
    // Read at request time: configurations are loaded when the platform starts, which is
    // after this middleware is mounted.
    const limit = portraitBodyLimit(configs());
    if (limit === 0) return next();
    if (!parser || builtFor !== limit) {
      parser = json({ limit });
      builtFor = limit;
    }
    parser(req, res, next);
  };
}
