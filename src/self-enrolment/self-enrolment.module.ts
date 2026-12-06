// SPDX-License-Identifier: Apache-2.0
import { Module } from '@nestjs/common';
import { SelfEnrolmentController } from './self-enrolment.controller';

@Module({ controllers: [SelfEnrolmentController] })
export class SelfEnrolmentModule {}
