import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../../database/entities/user.entity';
import { RedisModule } from '../redis/redis.module';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

// UsersController has to be listed here, not merely written. An unregistered
// controller answers 404 on every one of its paths, and a 404 looks just as
// "rejected" as the 401 the guard produces — so a missing line here can hide a
// missing guard. users.service.spec.ts asserts 401 exactly, and separately
// asserts that a bypassed guard gives 200, so the three cases stay distinct.
// RedisModule is here because Delete Account has to reach the block key space:
// blocks are not in Postgres (the `blocks` table has no writer) and the CASCADE
// therefore misses them entirely. The connection is lazy, so importing this
// module opens no socket until an account is actually deleted.
@Module({
  imports: [TypeOrmModule.forFeature([User]), RedisModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
