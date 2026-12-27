export type HealthStatus = "ok" | "error";

export interface HealthReport {
  status: HealthStatus;
  checks: {
    database: HealthStatus;
    redis?: HealthStatus;
    storage?: HealthStatus;
  };
  message?: string;
}
