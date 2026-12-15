import { z } from 'zod';

const settingsSchema = z.object({
  features: z.object({ image_generation: z.literal(false) }).strict().optional(),
  skills: z.object({
    bundled: z.object({ enabled: z.literal(false) }).strict(),
  }).strict().optional(),
}).strict();

export type CodexCallerSettings = z.infer<typeof settingsSchema>;

export function parseCodexCallerSettings(value: unknown): CodexCallerSettings | undefined {
  if (value === undefined) return undefined;
  const result = settingsSchema.safeParse(value);
  if (!result.success)
    throw new Error('backends.codex.settings supports only features.image_generation and skills.bundled.enabled, each set to false');
  return result.data;
}
