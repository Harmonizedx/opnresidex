// SPDX-License-Identifier: Apache-2.0
import {
  Allow,
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { IsStringRecord } from '../../common/dto/is-string-record.validator';
import { AddressCheckDto, LocationSampleDto } from '../../common/dto/address-check.dto';
import { ApplicantBinding } from '../../core/proofing/binding';
import { RESIDENCE_MODES, ResidenceEvidence, ResidenceMode } from '../../core/proofing/residence';

const COUNTRY = /^[A-Za-z]{2}$/;
const UNIT = /^[A-Za-z0-9_-]{1,32}$/;
/** `APP-XXXX-XXXX-XXXX-XXXX-XXXX`, tolerant of case and of the dashes being left out. */
const REFERENCE = /^[A-Za-z]{3}-?([0-9A-Za-z]{4}-?){5}$/;

/** An address as the applicant claims it. Never parsed here; see core/proofing/address.ts. */
export class ApplicationAddressDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  lines!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(32)
  postalCode?: string;

  @IsOptional()
  @IsString()
  @Matches(UNIT, { message: 'adminUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  adminUnit?: string;
}

/**
 * Request body for `POST /enrolment/applications` (ADR-0021).
 *
 * What an applicant may say, and nothing an officer would have to vouch for: there is no
 * `binding`, `residenceEvidence`, `proofOfResidence` or `decidedBy`, and with the global
 * ValidationPipe running `forbidNonWhitelisted` a body carrying one is rejected. Those
 * arrive later, from the officer, on the approval route.
 */
export class SubmitApplicationDto {
  @IsString()
  @Matches(COUNTRY, { message: 'countryCode must be a 2-letter code' })
  countryCode!: string;

  @IsString()
  @Matches(UNIT, { message: 'subnationalUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  subnationalUnit!: string;

  /** The required, non-secret inputs the jurisdiction declared, and nothing else. */
  @IsStringRecord()
  identifiers!: Record<string, string>;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'residenceSince must be an ISO date (YYYY-MM-DD)' })
  residenceSince?: string;

  @IsOptional()
  @IsBoolean()
  intentToReside?: boolean;

  /** How the applicant says they reside. Whether it is accepted is the officer's and the policy's. */
  @IsOptional()
  @IsIn(RESIDENCE_MODES as readonly string[])
  residenceMode?: ResidenceMode;

  @IsOptional()
  @ValidateNested()
  @Type(() => ApplicationAddressDto)
  address?: ApplicationAddressDto;

  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9]{6,20}$/, { message: 'phone must be digits, optionally +-prefixed' })
  phone?: string;
}

/** Body for the routes the holder of a reference may call, and for an officer finding one. */
export class ApplicationReferenceDto {
  @IsString()
  @Matches(COUNTRY, { message: 'countryCode must be a 2-letter code' })
  countryCode!: string;

  @IsString()
  @Matches(REFERENCE, { message: 'reference is not well-formed' })
  reference!: string;
}

export class RequestEvidenceDto {
  /** What the applicant should bring. Shown to them; keep identifiers out of it. */
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

/**
 * Body for `POST /enrolment/applications/{id}/approve`: the officer's part of an enrolment.
 *
 * The claims come from the application. This carries what only an operator may supply, and
 * `binding` and `residenceEvidence` are whitelisted here for the same reason they are on
 * `POST /residency/issue`: this route is operator-guarded.
 */
export class ApproveApplicationDto {
  /** The identifier, presented again by the applicant. Must match the application. */
  @IsStringRecord()
  identifiers!: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  challengeRef?: string;

  @IsOptional()
  @Allow()
  binding?: ApplicantBinding;

  @IsOptional()
  @Allow()
  residenceEvidence?: ResidenceEvidence[];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  proofOfResidence?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  holderId?: string;

  @IsOptional()
  @IsBoolean()
  offline?: boolean;

  /**
   * Ask the jurisdiction's address authorities about the applicant (ADR-0022). May be empty.
   * A reference and a sample only: the answer is the authority's, never the officer's.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressCheckDto)
  addressVerification?: AddressCheckDto;
}

/**
 * Body for `POST /enrolment/applications/{id}/address-check`: begin an address check that
 * takes time (ADR-0025). The same proof an approval needs, because beginning a check asks an
 * outside authority about the applicant: the identifier presented again, and what binds the
 * applicant to it.
 */
export class StartAddressCheckDto {
  /** The identifier, presented again by the applicant. Must match the application. */
  @IsStringRecord()
  identifiers!: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  challengeRef?: string;

  @IsOptional()
  @Allow()
  binding?: ApplicantBinding;

  /** A location capture, for an authority whose check begins from one. Stored nowhere. */
  @IsOptional()
  @ValidateNested()
  @Type(() => LocationSampleDto)
  location?: LocationSampleDto;
}

export class RejectApplicationDto {
  /** Machine-readable where possible (`APPLICANT_DID_NOT_ATTEND`), recorded on the refusal. */
  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{2,63}$/, { message: 'reason must be an UPPER_SNAKE code of 3-64 characters' })
  reason!: string;
}
