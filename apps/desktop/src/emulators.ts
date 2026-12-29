import type { EmulatorService } from "@emucapsule/shared";

function unavailable<T>(): Promise<T> {
  return Promise.reject(new Error("模拟器管理与启动将在第二期提供"));
}

/** 第二期占位实现，不读取配置，也不启动任何进程。 */
export const emulatorService: EmulatorService = {
  listEmulators: () => unavailable(),
  saveEmulator: () => unavailable(),
  removeEmulator: () => unavailable(),
  listPlatformBindings: () => unavailable(),
  setDefaultEmulator: () => unavailable(),
  launch: () => unavailable(),
};
