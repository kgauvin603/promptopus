import type { CodexContextStatus, PromptThresholdConfiguration, PromptWarningSeverity } from "@promptopus/shared/protocol";

export interface PromptMetrics {
  normalizedText: string;
  characters: number;
  bytes: number;
  lines: number;
  estimatedTokens: number;
  tokenEstimateApproximate: boolean;
}

export interface PromptRiskWarning {
  severity: PromptWarningSeverity;
  message: string;
}

export interface PromptRiskEvaluation {
  warnings: PromptRiskWarning[];
  confirmationRequired: boolean;
  promptPercentOfRemainingContext?: number;
}

export const DEFAULT_PROMPT_THRESHOLDS: PromptThresholdConfiguration = {
  advisoryTokenThreshold: 8_000,
  strongWarningTokenThreshold: 16_000,
  confirmationRequiredTokenThreshold: 32_000,
  contextRiskWarningPercent: 20,
  contextRiskCriticalPercent: 50,
  requireConfirmation: true,
  defaultSpecificationDirectory: ".codex/specifications",
  preferredSpecificationExtension: "md"
};

export const DEFAULT_CODEX_CONTEXT_STATUS: CodexContextStatus = {
  state: "unavailable",
  message: "Context remaining: unavailable",
  source: "codex-cli"
};

const encoder = new TextEncoder();

export function promptMetrics(text: string): PromptMetrics {
  const normalizedText = text.replace(/\r\n?/g, "\n");
  const characters = normalizedText.length;
  const bytes = encoder.encode(normalizedText).byteLength;
  const lines = normalizedText.length === 0 ? 0 : normalizedText.split("\n").length;
  return {
    normalizedText,
    characters,
    bytes,
    lines,
    estimatedTokens: estimatePromptTokens(normalizedText),
    tokenEstimateApproximate: true
  };
}

export function estimatePromptTokens(text: string): number {
  if (text.length === 0) return 0;
  const nonAsciiCount = (text.match(/[^\x00-\x7F]/g) ?? []).length;
  const codeSignalCount = (text.match(/[{}\[\]();=<>]|=>|::|&&|\|\|/g) ?? []).length;
  const lineCount = text.split("\n").length;
  const codeHeavy = codeSignalCount > text.length / 18 || lineCount > Math.max(12, text.length / 80);
  const divisor = codeHeavy ? 3.3 : 4;
  const unicodeAdjustment = Math.ceil(nonAsciiCount / 3);
  return Math.max(1, Math.ceil(text.length / divisor) + unicodeAdjustment);
}

export function normalizePromptThresholds(input: PromptThresholdConfiguration | null | undefined): PromptThresholdConfiguration {
  const candidate = input ?? DEFAULT_PROMPT_THRESHOLDS;
  const advisory = positiveInt(candidate.advisoryTokenThreshold, DEFAULT_PROMPT_THRESHOLDS.advisoryTokenThreshold);
  const strong = Math.max(advisory, positiveInt(candidate.strongWarningTokenThreshold, DEFAULT_PROMPT_THRESHOLDS.strongWarningTokenThreshold));
  const confirmation = Math.max(strong, positiveInt(candidate.confirmationRequiredTokenThreshold, DEFAULT_PROMPT_THRESHOLDS.confirmationRequiredTokenThreshold));
  const warningPercent = percent(candidate.contextRiskWarningPercent, DEFAULT_PROMPT_THRESHOLDS.contextRiskWarningPercent);
  const criticalPercent = Math.max(warningPercent, percent(candidate.contextRiskCriticalPercent, DEFAULT_PROMPT_THRESHOLDS.contextRiskCriticalPercent));
  return {
    advisoryTokenThreshold: advisory,
    strongWarningTokenThreshold: strong,
    confirmationRequiredTokenThreshold: confirmation,
    contextRiskWarningPercent: warningPercent,
    contextRiskCriticalPercent: criticalPercent,
    requireConfirmation: typeof candidate.requireConfirmation === "boolean" ? candidate.requireConfirmation : DEFAULT_PROMPT_THRESHOLDS.requireConfirmation,
    defaultSpecificationDirectory: safeRelativeDirectory(candidate.defaultSpecificationDirectory, DEFAULT_PROMPT_THRESHOLDS.defaultSpecificationDirectory),
    preferredSpecificationExtension: safeExtension(candidate.preferredSpecificationExtension, DEFAULT_PROMPT_THRESHOLDS.preferredSpecificationExtension)
  };
}

export function evaluatePromptRisk(
  metrics: PromptMetrics,
  thresholds: PromptThresholdConfiguration,
  context: CodexContextStatus
): PromptRiskEvaluation {
  const warnings: PromptRiskWarning[] = [];
  if (metrics.estimatedTokens >= thresholds.confirmationRequiredTokenThreshold) {
    warnings.push({
      severity: "critical",
      message: `This prompt is approximately ${formatNumber(metrics.estimatedTokens)} tokens. It exceeds the confirmation threshold of ${formatNumber(thresholds.confirmationRequiredTokenThreshold)} tokens.`
    });
  } else if (metrics.estimatedTokens >= thresholds.strongWarningTokenThreshold) {
    warnings.push({
      severity: "warning",
      message: `This prompt is approximately ${formatNumber(metrics.estimatedTokens)} tokens. It exceeds the strong-warning threshold of ${formatNumber(thresholds.strongWarningTokenThreshold)} tokens.`
    });
  } else if (metrics.estimatedTokens >= thresholds.advisoryTokenThreshold) {
    warnings.push({
      severity: "advisory",
      message: `This prompt is approximately ${formatNumber(metrics.estimatedTokens)} tokens. It exceeds the advisory threshold of ${formatNumber(thresholds.advisoryTokenThreshold)} tokens.`
    });
  }

  let promptPercentOfRemainingContext: number | undefined;
  if (context.state !== "unavailable" && Number.isFinite(context.remainingTokens) && (context.remainingTokens ?? 0) > 0) {
    promptPercentOfRemainingContext = (metrics.estimatedTokens / (context.remainingTokens as number)) * 100;
    if (promptPercentOfRemainingContext >= thresholds.contextRiskCriticalPercent) {
      warnings.push({
        severity: "critical",
        message: `This prompt may consume approximately ${Math.round(promptPercentOfRemainingContext)}% of the remaining Codex context.`
      });
    } else if (promptPercentOfRemainingContext >= thresholds.contextRiskWarningPercent) {
      warnings.push({
        severity: "warning",
        message: `This prompt may consume approximately ${Math.round(promptPercentOfRemainingContext)}% of the remaining Codex context.`
      });
    }
    if (metrics.estimatedTokens > (context.remainingTokens as number)) {
      warnings.push({
        severity: "critical",
        message: "This prompt is larger than the estimated remaining Codex context."
      });
    }
  } else if (metrics.estimatedTokens >= thresholds.advisoryTokenThreshold) {
    warnings.push({
      severity: "info",
      message: "Codex context usage could not be detected. Prompt-size warnings are based only on estimated prompt tokens."
    });
  }

  if (warnings.length > 0) {
    warnings.push({
      severity: "info",
      message: "Large prompts reduce room for repository inspection, command output, implementation work, tests, and follow-up corrections."
    });
  }

  return {
    warnings,
    ...(promptPercentOfRemainingContext === undefined ? {} : { promptPercentOfRemainingContext }),
    confirmationRequired: thresholds.requireConfirmation && metrics.estimatedTokens >= thresholds.confirmationRequiredTokenThreshold
  };
}

export function defaultSpecificationFilename(now: Date, prompt: string, extension: string): string {
  const stamp = now.toISOString().slice(0, 16).replace("T", "-").replace(":", "");
  const firstMeaningfulLine = prompt
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0) ?? "codex-specification";
  const title = sanitizeFilenameStem(firstMeaningfulLine).slice(0, 48) || "codex-specification";
  return `${stamp}-${title}.${safeExtension(extension, DEFAULT_PROMPT_THRESHOLDS.preferredSpecificationExtension)}`;
}

export function buildReferencePrompt(relativePath: string): string {
  return [
    "Read the complete specification at:",
    "",
    relativePath,
    "",
    "Treat that file as the authoritative task specification. Review it fully before making changes, then implement the requirements, run appropriate validation and tests, and report any unresolved issues."
  ].join("\n");
}

export function joinProjectRelativePath(directory: string, filename: string): string {
  const cleanDirectory = safeRelativeDirectory(directory, DEFAULT_PROMPT_THRESHOLDS.defaultSpecificationDirectory);
  return `${cleanDirectory.replace(/\/+$/g, "")}/${filename.trim()}`.replace(/\/{2,}/g, "/");
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function percent(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100 ? value : fallback;
}

function safeRelativeDirectory(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\u0000") || trimmed.includes("\n") || trimmed.includes("\r")) return fallback;
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return fallback;
  return segments.join("/");
}

function safeExtension(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,12}$/.test(value) ? value : fallback;
}

function sanitizeFilenameStem(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}
