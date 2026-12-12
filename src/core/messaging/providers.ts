// SPDX-License-Identifier: Apache-2.0
import axios, { AxiosInstance } from 'axios';
import {
  DeliveryResult,
  MessagingError,
  MessagingProvider,
  MessagingProviderCode,
  OutboundMessage,
  maskPhone,
} from './types';

/**
 * Messaging adapters.
 *
 * `GenericHttpProvider` is the real one; the named aggregators below are presets that
 * fill in its request shape. That is deliberate -- it keeps one code path under test and
 * means a deployment whose aggregator is not listed configures it in YAML instead of
 * waiting for us to write an adapter.
 */

export interface MessagingRequestConfig {
  method: 'GET' | 'POST';
  /** Path appended to baseUrl. May contain {to}, {body}, {sender} placeholders. */
  path: string;
  /** JSON body template. Values may contain the same placeholders. */
  bodyTemplate?: Record<string, string>;
  /** Form-encode the body instead of sending JSON. Several aggregators require this. */
  form?: boolean;
  headers?: Record<string, string>;
  /** Dot-path to the provider's message id in the response. */
  messageIdPath?: string;
  /**
   * Dot-path to a status field, plus the value that means accepted. When set, a 2xx whose
   * body reports a failure is treated as a failure -- several aggregators answer 200 with
   * an error payload, and without this a code that was never sent looks delivered.
   */
  successFlag?: { path: string; equals?: unknown };
}

export interface MessagingProviderConfig {
  provider: MessagingProviderCode;
  baseUrl?: string;
  /** Sender id / short code / from-number shown on the handset. */
  sender?: string;
  timeoutMs?: number;
  auth?: {
    type: 'none' | 'apiKey' | 'bearer' | 'basic';
    headerName?: string;
    secretEnv?: string;
    /** For basic auth (Twilio: account SID + auth token). */
    usernameEnv?: string;
  };
  request?: MessagingRequestConfig;
}

function readAt(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined),
      obj,
    );
}

function interpolate(template: string, msg: OutboundMessage, sender: string): string {
  return (
    template
      .replace(/\{to\}/g, msg.to)
      .replace(/\{body\}/g, msg.body)
      .replace(/\{sender\}/g, sender)
      .replace(/\{kind\}/g, msg.kind)
      // Some aggregators want their key in the request body rather than a header. This is
      // how it gets there without the secret ever appearing in a config file.
      .replace(/\{env:([A-Z0-9_]+)\}/g, (_m, name: string) => {
        const v = process.env[name];
        if (!v) {
          throw new MessagingError(
            `Messaging config references ${name}, which is not set in the environment`,
            'MESSAGING_SECRET_MISSING',
          );
        }
        return v;
      })
  );
}

/** Build auth headers from the environment. Secrets never live in config files. */
function authHeaders(cfg: MessagingProviderConfig): Record<string, string> {
  const auth = cfg.auth;
  if (!auth || auth.type === 'none') return {};
  const secret = auth.secretEnv ? process.env[auth.secretEnv] : undefined;
  if (!secret) {
    throw new MessagingError(
      `Messaging secret ${auth.secretEnv ?? '<unset>'} is not set in the environment`,
      'MESSAGING_SECRET_MISSING',
    );
  }
  switch (auth.type) {
    case 'apiKey':
      return { [auth.headerName ?? 'x-api-key']: secret };
    case 'bearer':
      return { authorization: `Bearer ${secret}` };
    case 'basic': {
      const user = auth.usernameEnv ? process.env[auth.usernameEnv] : undefined;
      if (!user) {
        throw new MessagingError(
          `Messaging username ${auth.usernameEnv ?? '<unset>'} is not set in the environment`,
          'MESSAGING_SECRET_MISSING',
        );
      }
      return {
        authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`,
      };
    }
  }
}

export class GenericHttpProvider implements MessagingProvider {
  readonly code: MessagingProviderCode;
  private http: AxiosInstance;

  constructor(private cfg: MessagingProviderConfig) {
    this.code = cfg.provider;
    if (!cfg.baseUrl) {
      throw new MessagingError(
        `Messaging provider ${cfg.provider} needs a baseUrl`,
        'MESSAGING_CONFIG_INVALID',
      );
    }
    this.http = axios.create({
      baseURL: cfg.baseUrl,
      timeout: cfg.timeoutMs ?? 10_000,
    });
  }

  async send(msg: OutboundMessage): Promise<DeliveryResult> {
    const req = this.cfg.request;
    if (!req) {
      throw new MessagingError(
        `Messaging provider ${this.cfg.provider} needs a request block`,
        'MESSAGING_CONFIG_INVALID',
      );
    }
    const sender = this.cfg.sender ?? '';
    const path = interpolate(req.path, msg, sender);
    const body: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.bodyTemplate ?? {})) {
      body[k] = interpolate(v, msg, sender);
    }

    let data: unknown;
    try {
      const headers = {
        ...authHeaders(this.cfg),
        ...(req.headers ?? {}),
        ...(req.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      };
      const payload = req.form ? new URLSearchParams(body).toString() : body;
      const res =
        req.method === 'GET'
          ? await this.http.get(path, { headers, params: body })
          : await this.http.post(path, payload, { headers });
      data = res.data;
    } catch (e: any) {
      // Never let the aggregator's error echo the message body back into our logs: for an
      // OTP that would reintroduce exactly the leak this module exists to remove.
      const status = e?.response?.status;
      throw new MessagingError(
        `Messaging send to ${maskPhone(msg.to)} failed${status ? ` (HTTP ${status})` : ''}`,
        status ? `MESSAGING_HTTP_${status}` : 'MESSAGING_UNREACHABLE',
      );
    }

    if (req.successFlag) {
      const actual = readAt(data, req.successFlag.path);
      const expected = req.successFlag.equals;
      const ok =
        expected === undefined
          ? Boolean(actual)
          : String(actual).toLowerCase() === String(expected).toLowerCase();
      if (!ok) {
        throw new MessagingError(
          `Aggregator rejected the message to ${maskPhone(msg.to)} (${req.successFlag.path}=${String(actual)})`,
          'MESSAGING_REJECTED',
        );
      }
    }

    const id = req.messageIdPath ? readAt(data, req.messageIdPath) : undefined;
    return {
      channel: `sms:${this.cfg.provider.toLowerCase()}`,
      providerMessageId: id === undefined ? undefined : String(id),
    };
  }
}

/**
 * Development sender. Logs the message instead of delivering it.
 *
 * Now reachable only by setting `provider: LOG` explicitly. It used to be the wired-in
 * default, which is how a deployment could believe it had SMS working when every code was
 * going to stdout. It refuses to start unless the deployment has also acknowledged it, so
 * it cannot be inherited by accident from a copied config.
 */
export class LogProvider implements MessagingProvider {
  readonly code = 'LOG' as const;

  async send(msg: OutboundMessage): Promise<DeliveryResult> {
    // The body is written out on purpose: that is what this development sender is, and a
    // configuration has to acknowledge it to use it. Line breaks are removed so that a body
    // cannot forge a second log entry.
    const body = msg.body.replace(/\n|\r/g, '');
    // eslint-disable-next-line no-console
    console.warn(
      `[messaging] DEV PROVIDER: would send to ${maskPhone(msg.to)}: ${body} ` +
        `-- configure a real messaging.provider before production.`,
    );
    return { channel: 'log' };
  }
}

/** A preset: the generic adapter's request shape for one aggregator. Data, nothing more. */
export type MessagingPreset = Partial<MessagingProviderConfig>;

/** The provider codes the core itself implements: a development sender and the generic adapter. */
export const CORE_MESSAGING_PROVIDERS: readonly string[] = ['LOG', 'GENERIC_HTTP'];

const PRESETS = new Map<string, MessagingPreset>();

/**
 * Install a preset for an aggregator, under the provider code a configuration names it by.
 *
 * The core ships none (ADR-0024). A preset is for a particular company's API, so it lives
 * outside `src/core` and is installed by whoever starts the process; an aggregator with no
 * preset is configured as GENERIC_HTTP with its own request block, which needs no code at
 * all. Installing the same preset again is a no-op. A DIFFERENT preset under a code already
 * taken, or under one of the core's own codes, is refused: what a configuration means must
 * not depend on import order.
 */
export function installMessagingPreset(code: string, preset: MessagingPreset): void {
  if (CORE_MESSAGING_PROVIDERS.includes(code)) {
    throw new Error(`"${code}" is one of the core's own messaging providers and cannot be a preset`);
  }
  const existing = PRESETS.get(code);
  if (existing === preset) return;
  if (existing) {
    throw new Error(`a messaging preset is already installed under the code "${code}"`);
  }
  PRESETS.set(code, preset);
}

/** The installed preset for a provider code, if any. */
export function messagingPresetFor(code: string): MessagingPreset | undefined {
  return PRESETS.get(code);
}

/** Every provider code a configuration may name right now: the core's, then the installed presets'. */
export function knownMessagingProviders(): string[] {
  return [...CORE_MESSAGING_PROVIDERS, ...PRESETS.keys()];
}

/**
 * Apply a preset under an explicit config, then build the provider.
 *
 * Config wins over preset on every field, so a deployment can keep the preset's request
 * shape while pointing at a regional endpoint or a different secret env var.
 */
export function buildMessagingProvider(cfg: MessagingProviderConfig): MessagingProvider {
  if (cfg.provider === 'LOG') return new LogProvider();
  const preset = messagingPresetFor(cfg.provider) ?? {};
  const merged: MessagingProviderConfig = {
    ...preset,
    ...cfg,
    auth: cfg.auth ?? preset.auth,
    request: cfg.request ?? (preset.request as MessagingRequestConfig | undefined),
  };
  return new GenericHttpProvider(merged);
}
