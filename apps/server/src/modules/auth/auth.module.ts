import {
  Body,
  Controller,
  Get,
  HttpCode,
  Module,
  Post,
} from "@nestjs/common";
import { z } from "zod";
import { parse } from "../../common/validation";
import {
  AuthCoreModule,
  AuthService,
  CurrentAuth,
  Public,
  type AuthIdentity,
} from "./auth.service";

const loginSchema = z
  .object({
    username: z.string().min(1).max(500),
    password: z.string().min(1).max(5000),
  })
  .strict();

@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post("login")
  @HttpCode(200)
  login(@Body() body: unknown): Promise<{ token: string; expiresAt: string }> {
    const input = parse(loginSchema, body);
    return this.auth.login(input.username, input.password);
  }

  @Post("logout")
  @HttpCode(204)
  async logout(@CurrentAuth() identity: AuthIdentity): Promise<void> {
    await this.auth.logout(identity);
  }

  @Get("me")
  me(@CurrentAuth() identity: AuthIdentity): { id: string; name: string } {
    return { id: identity.username, name: identity.username };
  }
}

@Module({
  imports: [AuthCoreModule],
  controllers: [AuthController],
})
export class AuthModule {}
