// SPDX-License-Identifier: Apache-2.0
import { MessagingPreset } from '../../core/messaging/providers';

/**
 * Request presets for particular SMS aggregators (ADR-0024).
 *
 * Each fills in the core's generic HTTP adapter for one company's API. A configuration may
 * override any field, and an aggregator with no preset here is configured as GENERIC_HTTP
 * with its own request block. They live outside `src/core`, which names no vendor.
 */

/**
 * https://africastalking.com -- apiKey header plus a username field in the form body.
 */
export const africasTalkingPreset: MessagingPreset = {
  baseUrl: 'https://api.africastalking.com',
  auth: { type: 'apiKey', headerName: 'apiKey', secretEnv: 'AFRICASTALKING_API_KEY' },
  request: {
    method: 'POST',
    path: '/version1/messaging',
    form: true,
    headers: { accept: 'application/json' },
    bodyTemplate: { username: '{sender}', to: '{to}', message: '{body}' },
    messageIdPath: 'SMSMessageData.Recipients.0.messageId',
  },
};

/**
 * Twilio: account SID + auth token as HTTP basic; the SID also appears in the path.
 */
export const twilioPreset: MessagingPreset = {
  baseUrl: 'https://api.twilio.com',
  auth: {
    type: 'basic',
    usernameEnv: 'TWILIO_ACCOUNT_SID',
    secretEnv: 'TWILIO_AUTH_TOKEN',
  },
  request: {
    method: 'POST',
    path: '/2010-04-01/Accounts/{sender}/Messages.json',
    form: true,
    bodyTemplate: { To: '{to}', Body: '{body}' },
    messageIdPath: 'sid',
  },
};

/**
 * Termii: api key travels in the JSON body rather than a header.
 */
export const termiiPreset: MessagingPreset = {
  baseUrl: 'https://api.ng.termii.com',
  auth: { type: 'none' },
  request: {
    method: 'POST',
    path: '/api/sms/send',
    bodyTemplate: {
      to: '{to}',
      from: '{sender}',
      sms: '{body}',
      type: 'plain',
      channel: 'generic',
      api_key: '{env:TERMII_API_KEY}',
    },
    messageIdPath: 'message_id',
    successFlag: { path: 'code', equals: 'ok' },
  },
};

/** The presets this repository ships, by the provider code a configuration names. */
export const SHIPPED_MESSAGING_PRESETS: ReadonlyArray<readonly [string, MessagingPreset]> = [
  ['AFRICASTALKING', africasTalkingPreset],
  ['TWILIO', twilioPreset],
  ['TERMII', termiiPreset],
];
