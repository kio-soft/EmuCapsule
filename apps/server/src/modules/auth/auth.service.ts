import {
  CanActivate,
  ExecutionContext,
  Global,
  Injectable,
  Module,
  SetMetadata,
  createParamDecorator,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { APP_GUARD, Reflector } from "@nestjs/core";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Request } from "express";
import { ApiError } from "../../common/errors";
import type { AppConfig } from "../../config/configuration";
import { PrismaService } from "../../prisma/prisma.service";

export const PUBLIC_ROUTE = "emucapsule:public";
export const SIGNED_ROM_ROUTE = "emucapsule:signed-rom";

export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(PUBLIC_ROUTE, true);
export const SignedRom = (): MethodDecorator =>
  SetMetadata(SIGNED_ROM_ROUTE, true);

export interface AuthIdentity {
  sessionId: string;
  username: string;
  expiresAt: Date;
}

export type AuthRequest = Request & { auth?: AuthIdentity };

export const CurrentAuth = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthIdentity => {
    const req = context.switchToHttp().getRequest<AuthRequest>();
    if (!req.auth) {
      throw new ApiError(401, "UNAUTHORIZED", "请先登录或重新登录");
    }
    return req.auth;
  },
);

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function equal(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  );
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private settings(): AppConfig["auth"] {
    return this.config.getOrThrow<AppConfig["auth"]>("auth");
  }

  private configured(): AppConfig["auth"] {
    const auth = this.settings();
    if (!auth.username || !auth.password || !auth.tokenSecret) {
      throw new ApiError(
        503,
        "AUTH_NOT_CONFIGURED",
        "服务端尚未配置登录账号、密码或令牌密钥",
      );
    }
    return auth;
  }

  private hmac(value: string): string {
    return createHmac("sha256", this.configured().tokenSecret)
      .update(value)
      .digest("base64url");
  }

  private credentialHash(): string {
    const auth = this.configured();
    return this.hmac(JSON.stringify(["credentials", auth.username, auth.password]));
  }

  async login(
    username: string,
    password: string,
  ): Promise<{ token: string; expiresAt: string }> {
    const auth = this.configured();
    const userOk = equal(username, auth.username);
    const passwordOk = equal(password, auth.password);
    if (!userOk || !passwordOk) {
      throw new ApiError(401, "AUTH_INVALID", "用户名或密码错误");
    }
    const nonce = randomBytes(32).toString("base64url");
    const token = `${nonce}.${this.hmac(`session:${nonce}`)}`;
    const expiresAt = new Date(Date.now() + auth.tokenTtlSeconds * 1000);
    await this.prisma.authSession.deleteMany({
      where: { expiresAt: { lte: new Date() } },
    });
    await this.prisma.authSession.create({
      data: {
        tokenHash: digest(token),
        username: auth.username,
        credentialHash: this.credentialHash(),
        expiresAt,
      },
    });
    return { token, expiresAt: expiresAt.toISOString() };
  }

  private async session(where: { tokenHash: string } | { id: string }): Promise<AuthIdentity> {
    const auth = this.settings();
    if (!auth.username || !auth.password || !auth.tokenSecret) {
      throw new ApiError(401, "UNAUTHORIZED", "请先登录或重新登录");
    }
    const session = await this.prisma.authSession.findUnique({ where });
    if (
      !session ||
      session.expiresAt.getTime() <= Date.now() ||
      session.username !== auth.username ||
      !equal(session.credentialHash, this.credentialHash())
    ) {
      throw new ApiError(401, "UNAUTHORIZED", "请先登录或重新登录");
    }
    return {
      sessionId: session.id,
      username: session.username,
      expiresAt: session.expiresAt,
    };
  }

  async authenticate(header: string | undefined): Promise<AuthIdentity> {
    const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (!match?.[1]) {
      throw new ApiError(401, "UNAUTHORIZED", "请先登录或重新登录");
    }
    const token = match[1];
    const parts = token.split(".");
    if (
      parts.length !== 2 ||
      !parts[0] ||
      !parts[1] ||
      !this.settings().tokenSecret ||
      !this.settings().username ||
      !this.settings().password ||
      !equal(parts[1], this.hmac(`session:${parts[0]}`))
    ) {
      throw new ApiError(401, "UNAUTHORIZED", "请先登录或重新登录");
    }
    return this.session({ tokenHash: digest(token) });
  }

  async logout(identity: AuthIdentity): Promise<void> {
    await this.prisma.authSession.deleteMany({
      where: { id: identity.sessionId },
    });
  }

  signDownload(
    romId: string,
    identity: AuthIdentity,
  ): { path: string; expiresAt: string } {
    const ttl = this.config.getOrThrow<number>("downloadUrlTtlSeconds");
    const expires = Math.floor(
      Math.min(Date.now() + ttl * 1000, identity.expiresAt.getTime()) / 1000,
    );
    const signature = this.hmac(
      JSON.stringify(["download", romId, expires, identity.sessionId]),
    );
    const prefix = this.config.getOrThrow<string>("apiPrefix");
    const params = new URLSearchParams({
      expires: String(expires),
      session: identity.sessionId,
      signature,
    });
    return {
      path: `/${prefix}/roms/${encodeURIComponent(romId)}/content?${params.toString()}`,
      expiresAt: new Date(expires * 1000).toISOString(),
    };
  }

  async authenticateDownload(req: Request): Promise<AuthIdentity> {
    const { expires, session, signature } = req.query;
    const romId = req.params.id;
    const invalid = (): ApiError =>
      new ApiError(401, "DOWNLOAD_URL_INVALID", "下载直链无效或已过期");
    if (
      typeof expires !== "string" ||
      !/^\d+$/.test(expires) ||
      typeof session !== "string" ||
      typeof signature !== "string" ||
      typeof romId !== "string"
    ) {
      throw invalid();
    }
    const auth = this.settings();
    if (!auth.username || !auth.password || !auth.tokenSecret) {
      throw invalid();
    }
    const expected = this.hmac(
      JSON.stringify(["download", romId, Number(expires), session]),
    );
    if (!equal(signature, expected)) throw invalid();
    if (Number(expires) * 1000 <= Date.now()) throw invalid();
    return this.session({ id: session });
  }
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets)) {
      return true;
    }
    const req = context.switchToHttp().getRequest<AuthRequest>();
    const signed = this.reflector.getAllAndOverride<boolean>(
      SIGNED_ROM_ROUTE,
      targets,
    );
    if (
      signed &&
      (req.method === "GET" || req.method === "HEAD") &&
      req.headers.authorization === undefined &&
      req.query.signature !== undefined
    ) {
      req.auth = await this.auth.authenticateDownload(req);
      return true;
    }
    req.auth = await this.auth.authenticate(req.headers.authorization);
    return true;
  }
}

@Global()
@Module({
  providers: [
    AuthService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [AuthService],
})
export class AuthCoreModule {}
