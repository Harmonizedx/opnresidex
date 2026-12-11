// SPDX-License-Identifier: Apache-2.0
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { IsStringRecord } from './is-string-record.validator';

/**
 * A location capture, as a request may carry one (ADR-0022).
 *
 * A SAMPLE: forwarded to the jurisdiction's address authority and kept nowhere. Do not add it
 * to an audit entry, a log line or a response to make debugging easier.
 */
export class LocationSampleDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  accuracyMeters?: number;

  @IsOptional()
  @IsISO8601()
  capturedAt?: string;
}

/**
 * What a channel may hand an address authority: a reference and a sample, never evidence.
 *
 * There is deliberately no `matched`, `method` or `level` here. Whether residence is
 * established is what the authority answers and the residence policy decides; a caller able
 * to supply the answer would be attesting their own residence.
 */
export class AddressCheckDto {
  /** The authority's own reference for an observation or capture it already holds. */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,256}$/, { message: 'reference is not well-formed' })
  reference?: string;

  /**
   * References per authority, keyed by the authority's `id`, where more than one check is
   * under way (ADR-0025). One here wins over `reference`.
   */
  @IsOptional()
  @IsStringRecord()
  references?: Record<string, string>;

  @IsOptional()
  @ValidateNested()
  @Type(() => LocationSampleDto)
  location?: LocationSampleDto;
}

/** An address as it is claimed. Never parsed here; see core/proofing/address.ts. */
export class ResidenceAddressDto {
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
