import { Global, Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule } from '@nestjs/config';
import { validateEnv, AppConfig } from './env.schema';

export const APP_CONFIG = 'APP_CONFIG';

@Global()
@Module({
  imports: [NestConfigModule.forRoot({ isGlobal: true })],
  providers: [{ provide: APP_CONFIG, useFactory: (): AppConfig => validateEnv(process.env) }],
  exports: [APP_CONFIG],
})
export class AppConfigModule {}
