export type CodexTuiToggle = "false" | "true" | "inherit";

export interface CodexTuiLaunchConfig {
  animations: CodexTuiToggle;
  pet: string;
}

export const DEFAULT_CODEX_TUI_LAUNCH_CONFIG: CodexTuiLaunchConfig = {
  animations: "false",
  pet: "disabled"
};

const SAFE_PET_VALUE = /^(?:inherit|[A-Za-z0-9_.:-]{1,64})$/;

export function normalizeCodexTuiLaunchConfig(input: Partial<CodexTuiLaunchConfig> = {}): CodexTuiLaunchConfig {
  const animations = input.animations ?? DEFAULT_CODEX_TUI_LAUNCH_CONFIG.animations;
  if (animations !== "false" && animations !== "true" && animations !== "inherit") {
    throw new Error("CODEX_MUX_CODEX_TUI_ANIMATIONS must be false, true, or inherit");
  }

  const pet = (input.pet ?? DEFAULT_CODEX_TUI_LAUNCH_CONFIG.pet).trim();
  if (!SAFE_PET_VALUE.test(pet)) {
    throw new Error("CODEX_MUX_CODEX_TUI_PET must be inherit or a safe Codex pet id");
  }

  return { animations, pet };
}

export function applyCodexTuiLaunchOverrides(argv: string[], config?: Partial<CodexTuiLaunchConfig>): string[] {
  const normalized = normalizeCodexTuiLaunchConfig(config);
  const next = [...argv];
  if (normalized.animations !== "inherit") {
    next.push("-c", `tui.animations=${normalized.animations}`);
  }
  if (normalized.pet !== "inherit") {
    next.push("-c", `tui.pet="${normalized.pet}"`);
  }
  return next;
}
