/**
 * Type declarations for scripts/resolve-task-pack.mjs (allowJs is off; the
 * resolver stays a plain .mjs shared with the CLI, so its surface is
 * declared here instead).
 */

export interface TaskPack {
  schemaVersion: number;
  kind: string;
  id: string;
  displayName: string;
  adapter: {
    id: string;
    policy: {
      observationAdapterId: string;
      actionAdapterId: string;
      observationSize: number;
      actionSize: number;
      /** Opt-in frame stacking: policy input = frames × observationSize. */
      observationHistory?: { frames: number; order: 'oldest-first' };
    };
    safety: { maxLinear: number; maxAngular: number };
    runtime?: { decisionHz?: number };
  };
  reward: Record<string, number>;
  termination: { goalDistance: number; timeoutSteps: number };
  workspace?: { bound?: number; obstacles?: { count?: number; radius?: number } };
  curriculum: Record<string, unknown>;
  domainRandomization?: Record<string, unknown>;
  evaluationConfig?: Record<string, unknown>;
  qualityGate?: Record<string, unknown>;
  controlHz: number;
  physicsTimestepSeconds: number;
  decimation: number;
  seed?: number;
  provenance?: Record<string, unknown>;
  [key: string]: unknown;
}

export function resolveTaskPack(taskId: string, context?: Record<string, unknown>): TaskPack;

export const EXTERNAL_EVALUATION_TASK_KIND: 'external-evaluation';

/** Whether `taskId` names a declarative task pack (built-in or external), whether or not it resolves. */
export function hasTaskPack(taskId: string): boolean;

export function trainingRequestFor(
  pack: TaskPack,
  context?: Record<string, unknown>,
): Record<string, unknown>;
