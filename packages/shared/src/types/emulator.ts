/** 第二期预留：模拟器管理与启动。第一期不实现。 */
export interface EmulatorConfig {
  id: string;
  name: string;
  executablePath: string;
  version: string;
  workingDirectory: string;
  defaultArgs: string[];
}

export interface PlatformEmulatorBinding {
  platformId: string;
  emulatorId: string;
}

export interface LaunchFile {
  romId: string;
  path: string;
  discNumber: number | null;
}

export interface LaunchRequest {
  gameId: string;
  platformId: string;
  releaseId: string | null;
  romId: string;
}

export interface LaunchResult {
  processId: number;
}

export interface EmulatorService {
  listEmulators(): Promise<EmulatorConfig[]>;
  saveEmulator(config: EmulatorConfig): Promise<EmulatorConfig>;
  removeEmulator(emulatorId: string): Promise<void>;
  listPlatformBindings(): Promise<PlatformEmulatorBinding[]>;
  setDefaultEmulator(binding: PlatformEmulatorBinding): Promise<void>;
  launch(request: LaunchRequest): Promise<LaunchResult>;
}
