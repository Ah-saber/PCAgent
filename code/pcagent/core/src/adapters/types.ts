import type { CompiledSolverBundle, PhysicalModelIR, PhysicalTaskType } from "../types.ts";

export interface CompileSolverOptions {
  remoteBaseConfigPath?: string;
  sequenceRelativePath?: string;
}

export interface SolverAdapter {
  readonly solverId: CompiledSolverBundle["solver"];
  readonly supportedTasks: readonly PhysicalTaskType[];
  supports(model: PhysicalModelIR): boolean;
  compile(model: PhysicalModelIR, outputDir: string, options?: CompileSolverOptions): CompiledSolverBundle;
  validateCompiled(bundle: CompiledSolverBundle): { valid: boolean; errors: string[]; warnings: string[] };
}
