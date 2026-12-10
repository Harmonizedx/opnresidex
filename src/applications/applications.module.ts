// SPDX-License-Identifier: Apache-2.0
import { Module } from '@nestjs/common';
import { ApplicationsController } from './applications.controller';

@Module({ controllers: [ApplicationsController] })
export class ApplicationsModule {}
