import { Controller, Get, Res } from "@nestjs/common";
import type { Response } from "express";
import type { HealthReport } from "@emucapsule/shared";
import { Public } from "../auth/auth.service";
import { SystemService } from "./system.service";

@Public()
@Controller("health")
export class SystemController {
  constructor(private readonly systemService: SystemService) {}

  @Get()
  async health(
    @Res({ passthrough: true }) response: Response,
  ): Promise<HealthReport> {
    const report = await this.systemService.health();
    if (report.status !== "ok") {
      response.status(503);
    }
    return report;
  }
}
