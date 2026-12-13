// SPDX-License-Identifier: Apache-2.0
import { IsBoolean, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { IsStringRecord } from '../../common/dto/is-string-record.validator';

/**
 * Body for the residentId-only auth-start endpoints (`otp/start`,
 * `webauthn/authenticate/start`).
 *
 * `residentId` is deliberately OPTIONAL: these endpoints answer identically whether or not
 * a residency id was supplied or exists (residency ids are semi-public), so requiring it and
 * returning a 400 on absence would leak that a well-formed id was expected. Shape and length
 * are still constrained, and unknown properties are rejected.
 */
export class AuthStartDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  residentId?: string;
}

/** Body for `otp/verify`. Both fields optional: a missing one is a code that does not verify. */
export class OtpVerifyDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  residentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  code?: string;
}

/**
 * Bodies for enrolment from a service's sign-in page (ADR-0019 s.8).
 *
 * The same shape as the self-enrolment bodies, and with the same thing absent: no binding,
 * no residence evidence, no proof-of-residence label, no decider. There is also no client,
 * return address or country: those come from the authorization request the interaction
 * belongs to, never from this body, so a caller cannot name a different service to be sent
 * back to.
 */
export class EntryEnrolStartDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,32}$/, { message: 'subnationalUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  subnationalUnit!: string;

  @IsStringRecord()
  identifiers!: Record<string, string>;
}

export class EntryEnrolCompleteDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{16,128}$/, { message: 'reference is not well-formed' })
  reference!: string;

  /** The identifiers given at start, plus the one-time code. */
  @IsStringRecord()
  identifiers!: Record<string, string>;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'residenceSince must be an ISO date (YYYY-MM-DD)' })
  residenceSince?: string;

  @IsOptional()
  @IsBoolean()
  intentToReside?: boolean;

  /** A live face capture for the biometric authority. Never stored, logged or audited. */
  @IsOptional()
  @IsString()
  @MaxLength(90_000)
  faceCapture?: string;
}
