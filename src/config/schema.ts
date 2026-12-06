import { z } from 'zod';
import { CONFIG_SCHEMA_VERSION, ID_RE, SUPPORTED_TARGETS } from '../core/constants.js';
import { userOwnedPathProblem } from '../guidance/directory.js';

/**
 * One configured target. `active` selects profile mode: exactly that persona is
 * live and owns the workspace. Its existence is checked against the loaded
 * source tree (F001) because the config loader does not read personas; the
 * per-target filter field `exclude` is not implemented, so it is rejected rather
 * than accepted and ignored.
 */
const targetConfigSchema = z.strictObject({
  active: z.string().regex(ID_RE, 'a persona id uses lower-case kebab-case').optional(),
});

/**
 * A user-owned `AGENTS.md` the compiler did not write. The inventory fails an
 * unrecorded `AGENTS.md` unless the source declares it here with the exact
 * digest, so a repository may keep its own review instructions without the
 * guidance gate calling them drift.
 */
const userOwnedGuidanceSchema = z.strictObject({
  path: z.string().min(1).max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'must be a lower-case SHA-256 hex digest'),
});

const guidanceConfigSchema = z.strictObject({
  userOwned: z.array(userOwnedGuidanceSchema).max(256).optional(),
});

export const configSchema = z
  .strictObject({
    $schema: z.string().optional(),
    schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
    targets: z
      .record(z.string(), targetConfigSchema)
      .refine((targets) => Object.keys(targets).length >= 1, 'at least one target is required')
      .refine((targets) => Object.keys(targets).length <= 8, 'at most eight targets are allowed')
      .refine(
        (targets) =>
          Object.keys(targets).every((id) => (SUPPORTED_TARGETS as readonly string[]).includes(id)),
        `this slice supports only: ${SUPPORTED_TARGETS.join(', ')}`,
      ),
    models: z.record(z.string(), z.record(z.string(), z.string().min(1))).optional(),
    guidance: guidanceConfigSchema.optional(),
  })
  .superRefine((config, ctx) => {
    for (const modelClass of Object.keys(config.models ?? {})) {
      if (!ID_RE.test(modelClass)) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', modelClass],
          message: 'model class names use lower-case kebab-case',
        });
      }
    }
    for (const [modelClass, mapping] of Object.entries(config.models ?? {})) {
      for (const target of Object.keys(mapping)) {
        if (!(target in config.targets)) {
          ctx.addIssue({
            code: 'custom',
            path: ['models', modelClass, target],
            message: `target "${target}" is not configured`,
          });
        }
      }
    }
    const seenUserOwned = new Set<string>();
    for (const [index, declaration] of (config.guidance?.userOwned ?? []).entries()) {
      const problem = userOwnedPathProblem(declaration.path);
      if (problem !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['guidance', 'userOwned', index, 'path'],
          message: problem,
        });
      }
      if (seenUserOwned.has(declaration.path)) {
        ctx.addIssue({
          code: 'custom',
          path: ['guidance', 'userOwned', index, 'path'],
          message: `duplicate user-owned path "${declaration.path}"`,
        });
      }
      seenUserOwned.add(declaration.path);
    }
  });

export type Config = z.infer<typeof configSchema>;
export type TargetConfig = z.infer<typeof targetConfigSchema>;
