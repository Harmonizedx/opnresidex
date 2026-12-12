// SPDX-License-Identifier: Apache-2.0
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { IsStringRecord } from '../../common/dto/is-string-record.validator';
import { AddressCheckDto } from '../../common/dto/address-check.dto';

/**
 * Request bodies for the self-enrolment routes (ADR-0019).
 *
 * What is ABSENT from these classes is the control. There is no `binding`,
 * `residenceEvidence`, `proofOfResidence`, `residenceMode`, `decidedBy` or `offline`, and the
 * global ValidationPipe runs `forbidNonWhitelisted`, so a body carrying any of them is
 * rejected with a 400 rather than accepted with the field quietly dropped. An applicant
 * supplies claims; evidence is what this deployment obtains from the identity source.
 *
 * Do not add one of those fields here to "support" a desk feature. The desk has its own route.
 *
 * `addressVerification` is not one of them. It carries a reference and a location capture,
 * which are samples: what counts is what the jurisdiction's address authority answers about
 * them, and only where the jurisdiction listed that method for this channel (ADR-0022 s.6).
 */
export class SelfEnrolmentStartDto {
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter code' })
  countryCode!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,32}$/, { message: 'subnationalUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  subnationalUnit!: string;

  /**
   * The required inputs the jurisdiction declared, and nothing else. Empty for a source the
   * applicant signs in at. Which keys are acceptable is the engine's decision.
   */
  @IsStringRecord()
  identifiers!: Record<string, string>;
}

/** An address as the applicant claims it. Never parsed here; see core/proofing/address.ts. */
export class SelfEnrolmentAddressDto {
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
  @Matches(/^[A-Za-z0-9_-]{1,32}$/, { message: 'adminUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  adminUnit?: string;
}

export class SelfEnrolmentCompleteDto {
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter code' })
  countryCode!: string;

  /** The reference `start` returned. Opaque, single-use. */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{16,128}$/, { message: 'reference is not well-formed' })
  reference!: string;

  /** The same identifiers as at start, plus the proof: the one-time code or auth code. */
  @IsStringRecord()
  identifiers!: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  holderId?: string;

  // Declarations, not evidence: whether they count is the engine's decision under the
  // jurisdiction's policy (duration rule, intent).
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'residenceSince must be an ISO date (YYYY-MM-DD)' })
  residenceSince?: string;

  @IsOptional()
  @IsBoolean()
  intentToReside?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => SelfEnrolmentAddressDto)
  address?: SelfEnrolmentAddressDto;

  /** A reference and a sample for the address authority. Never evidence; see above. */
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressCheckDto)
  addressVerification?: AddressCheckDto;

  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9]{6,20}$/, { message: 'phone must be digits, optionally +-prefixed' })
  phone?: string;

  /**
   * A live face capture, where the jurisdiction requires a match. A sample for the biometric
   * authority: never stored, logged or audited. There is no field for what the device thinks
   * of the capture -- no match flag, no liveness flag -- because only the authority's
   * verdict is read. Bounded so the request stays within the JSON body limit; a client
   * reduces the image before sending it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(90_000)
  faceCapture?: string;
}
