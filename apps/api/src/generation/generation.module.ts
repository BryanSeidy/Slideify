import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { GenerationController } from './generation.controller';
import { GenerationService, STORAGE_ADAPTER } from './generation.service';
import { createStorageAdapter } from '@slideify/renderer';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    BullModule.registerQueue({
      name: 'generation',
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 86400, count: 50 },
      },
    }),
  ],
  controllers: [GenerationController],
  providers: [
    GenerationService,
    {
      // Private storage (M008). Creation fails fast if a Supabase provider is
      // explicitly configured but incomplete — API startup refuses to run.
      provide: STORAGE_ADAPTER,
      useFactory: () => createStorageAdapter(),
    },
  ],
  exports: [GenerationService],
})
export class GenerationModule {}
