declare module 'occt-import-js' {
  interface StepResult {
    success: boolean;
    meshes: { attributes: { position: { array: number[] } }; index: { array: number[] } }[];
  }
  export default function occt(options?: { locateFile?: (name: string) => string }): Promise<{
    ReadStepFile(content: Uint8Array, params: Record<string, unknown> | null): StepResult;
  }>;
}
