import { z } from "zod";
import { productionNativeRuntimeCatalog } from "./native-runtime-catalog-data.mjs";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z
  .string()
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  .refine((value) =>
    value.split(".").every((part) => Number.isSafeInteger(Number(part)))
  );
const target = z
  .object({
    platform: z.literal("linux"),
    architecture: z.literal("x64"),
    libc: z
      .object({ family: z.literal("glibc"), minimumVersion: z.literal("2.35") })
      .strict()
  })
  .strict();
const llamaCpp = z
  .object({
    version: z.string().regex(/^b\d+$/),
    revision: z.string().regex(/^[a-f0-9]{40}$/)
  })
  .strict();
const contracts = z
  .object({ layout: z.literal(1), embedding: z.literal(1) })
  .strict();
const shared = {
  recipeId: digest,
  runtimeVersion: version,
  url: z.string(),
  sha256: digest,
  manifestSha256: digest,
  target
};
const size = (maximum: number) => z.number().int().positive().max(maximum);
const retainedUrl = (
  kind: "core" | "cuda",
  pin: { recipeId: string; url: string }
) => {
  const prefix = "https://github.com/koed-labs/koed/releases/download/";
  const [tag, archive, ...extra] = pin.url.slice(prefix.length).split("/");
  return (
    pin.url.startsWith(prefix) &&
    extra.length === 0 &&
    archive === `koed-native-${kind}-${pin.recipeId}-linux-x64.tar.gz` &&
    (tag === `native-${kind}-${pin.recipeId}` ||
      /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? ""))
  );
};
const corePin = z
  .object({
    ...shared,
    archiveBytes: size(50_000_000),
    expandedBytes: size(100_000_000),
    contracts: contracts.extend({ postgres: z.literal(1) }),
    components: z
      .object({
        postgres: z
          .object({
            major: z.literal(17),
            version: z.string().regex(/^17\.\d+$/)
          })
          .strict(),
        pgvector: z.object({ version: z.literal("0.8.3") }).strict(),
        llamaCpp
      })
      .strict()
  })
  .strict()
  .refine(
    (pin) => retainedUrl("core", pin),
    "Native core URL does not identify the retained recipe release."
  );
const cudaPin = z
  .object({
    ...shared,
    archiveBytes: size(750_000_000),
    expandedBytes: size(1_600_000_000),
    contracts,
    llamaCpp,
    cuda: z
      .object({
        toolkitVersion: z.literal("12.4"),
        minimumDriverLinux: z.literal("550.54.14"),
        architectures: z
          .array(
            z.union([
              z.literal(75),
              z.literal(80),
              z.literal(86),
              z.literal(89),
              z.literal(90)
            ])
          )
          .min(1)
          .max(5)
          .refine((values) => new Set(values).size === values.length)
      })
      .strict()
  })
  .strict()
  .refine(
    (pin) => retainedUrl("cuda", pin),
    "Native CUDA URL does not identify the retained recipe release."
  );

export type NativeCudaPin = z.infer<typeof cudaPin>;
export type NativePin = NativeCorePin | NativeCudaPin;
export const nativeKind = (pin: NativePin) =>
  "components" in pin ? "core" : "cuda";
export const compatibleCuda = (core: NativeCorePin, cuda: NativeCudaPin) =>
  core.target.platform === "linux" &&
  "llamaCpp" in core.components &&
  "revision" in core.components.llamaCpp &&
  core.components.llamaCpp.revision === cuda.llamaCpp.revision &&
  core.components.llamaCpp.version === cuda.llamaCpp.version &&
  core.contracts.layout === cuda.contracts.layout &&
  core.contracts.embedding === cuda.contracts.embedding;

export const compareNativeVersions = (left: string, right: string): number => {
  const a = version.parse(left).split(".").map(Number);
  const b = version.parse(right).split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
};

const catalog = z
  .object({
    schemaVersion: z.literal(1),
    minimumCoreVersion: version,
    core: corePin,
    cuda: cudaPin.nullable()
  })
  .strict()
  .refine(
    (value) => !value.cuda || compatibleCuda(value.core, value.cuda),
    "Pinned CUDA add-on does not match the core revision and contracts."
  )
  .refine(
    (value) =>
      compareNativeVersions(
        value.core.runtimeVersion,
        value.minimumCoreVersion
      ) >= 0,
    "Pinned native core is below the compiled minimum runtime version."
  );

const macComponents = z
  .object({
    postgres: z
      .object({ major: z.literal(17), version: z.string().regex(/^17\.\d+$/) })
      .strict(),
    pgvector: z.object({ version: z.literal("0.8.3") }).strict()
  })
  .strict();
const macTarget = z
  .object({
    platform: z.literal("macos"),
    architecture: z.literal("arm64"),
    minimumVersion: z.literal("14.0")
  })
  .strict();
const macCorePin = z
  .union([
    z
      .object({
        ...corePin.shape,
        target: macTarget,
        components: macComponents.extend({
          llamaCpp: z.object({ version: z.string().regex(/^b\d+$/) }).strict()
        })
      })
      .strict(),
    z
      .object({
        ...corePin.shape,
        archiveBytes: size(250_000_000),
        expandedBytes: size(500_000_000),
        target: macTarget.extend({ minimumVersion: z.literal("26.0") }),
        components: macComponents.extend({
          swiftMlx: z
            .object({
              version: z.literal("0.33.0"),
              embedders: z.literal("3.33.0"),
              shaderSha256: digest
            })
            .strict()
        })
      })
      .strict()
  ])
  .refine((pin) => {
    const prefix = "https://github.com/koed-labs/koed/releases/download/";
    const [tag, archive, ...extra] = pin.url.slice(prefix.length).split("/");
    return (
      pin.url.startsWith(prefix) &&
      extra.length === 0 &&
      archive === `koed-native-core-${pin.recipeId}-macos-arm64.tar.gz` &&
      (tag === `native-core-${pin.recipeId}` ||
        /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? ""))
    );
  }, "Native macOS core URL does not identify the retained recipe release.");

// This policy is compiled into the same reviewed catalog as the payload.
// Missing policy means no new MLX installs. An exclusion matches all fields supplied.
const freshMlxInstall = z
  .object({
    enabled: z.boolean(),
    exclusions: z
      .array(
        z
          .object({
            cpu: z
              .string()
              .regex(/^Apple [A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/)
              .max(100)
              .optional(),
            darwin: version.optional()
          })
          .strict()
          .refine(
            ({ cpu, darwin }) => !!cpu || !!darwin,
            "Specify a CPU or Darwin release to exclude."
          )
      )
      .max(128)
  })
  .strict();

const macCatalog = z
  .object({
    schemaVersion: z.literal(1),
    minimumCoreVersion: version,
    core: macCorePin,
    mlx: z
      .object({
        core: macCorePin,
        freshInstall: freshMlxInstall.optional(),
        // Optional restrictions for older or limited catalogs. Without a
        // list the paired cores use the compiled local compatibility policy.
        switches: z
          .array(
            z
              .object({
                cpu: z.string().regex(/^Apple M[0-9]+(?: (?:Pro|Max|Ultra))?$/),
                darwin: z.string().regex(/^\d+\.\d+\.\d+$/),
                sourceRecipeId: digest,
                targetRecipeId: digest,
                target: z.enum(["mlx-metal", "gguf-metal", "gguf-cpu"]),
                rule: digest
              })
              .strict()
          )
          .max(384)
          .optional(),
        // Legacy one-way migration grants only. Never use these host pairs
        // as authority for fresh installation or bidirectional switching.
        qualifiedHosts: z
          .array(
            z
              .object({
                cpu: z.string().regex(/^Apple M[0-9]+(?: (?:Pro|Max|Ultra))?$/),
                darwin: z.string().regex(/^\d+\.\d+\.\d+$/),
                // Separate sign-off for this precise source and directional rule.
                migration: z
                  .object({ sourceRecipeId: digest, rule: digest })
                  .strict()
                  .optional()
              })
              .strict()
          )
          .max(128)
      })
      .strict()
      .optional(),
    cuda: z.null()
  })
  .strict()
  .refine(
    ({ core, mlx, minimumCoreVersion }) =>
      !mlx ||
      ("llamaCpp" in core.components &&
        "swiftMlx" in mlx.core.components &&
        core.recipeId !== mlx.core.recipeId &&
        compareNativeVersions(mlx.core.runtimeVersion, minimumCoreVersion) >=
          0 &&
        core.components.postgres.version ===
          mlx.core.components.postgres.version &&
        (mlx.switches ?? []).every(
          (entry) =>
            Number(entry.darwin.split(".")[0]) >= 25 &&
            entry.sourceRecipeId ===
              (entry.target === "mlx-metal" ? core : mlx.core).recipeId &&
            entry.targetRecipeId ===
              (entry.target === "mlx-metal" ? mlx.core : core).recipeId
        ) &&
        mlx.qualifiedHosts.every(
          (host) => Number(host.darwin.split(".")[0]) >= 25
        )),
    "Swift MLX requires a distinct, compatible GGUF core and supported Apple silicon hosts."
  )
  .refine(
    (value) =>
      compareNativeVersions(
        value.core.runtimeVersion,
        value.minimumCoreVersion
      ) >= 0
  );
const compiledCatalog = z
  .object({
    schemaVersion: z.literal(2),
    linux: catalog.nullable(),
    macos: macCatalog.nullable()
  })
  .strict();

export type NativeCorePin =
  | z.infer<typeof corePin>
  | z.infer<typeof macCorePin>;
export type NativeRuntimeCatalog =
  | z.infer<typeof catalog>
  | z.infer<typeof macCatalog>;
export type MacNativeRuntimeCatalog = z.infer<typeof macCatalog>;
export type CompiledNativeRuntimeCatalog = z.infer<typeof compiledCatalog>;

export function validateCompiledNativeRuntimeCatalog(
  value: unknown
): CompiledNativeRuntimeCatalog {
  const result = compiledCatalog.safeParse(value);
  if (!result.success)
    throw new Error(
      `Invalid compiled native runtime catalog: ${result.error.message}`
    );
  return result.data;
}

export function selectNativeRuntimeCatalog(
  value: unknown,
  platform: string,
  architecture: string
): NativeRuntimeCatalog | MacNativeRuntimeCatalog {
  if (
    !(
      (platform === "linux" && architecture === "x64") ||
      (platform === "darwin" && architecture === "arm64")
    )
  )
    throw new Error(
      "Unsupported release runtime host. Requires Linux x64 or macOS arm64."
    );
  const isLegacy =
    typeof value === "object" &&
    value !== null &&
    "schemaVersion" in value &&
    value.schemaVersion === 1;
  const compiled = isLegacy
    ? { linux: validateNativeRuntimeCatalog(value), macos: null }
    : validateCompiledNativeRuntimeCatalog(value);
  const selected = platform === "linux" ? compiled.linux : compiled.macos;
  if (!selected)
    throw new Error(
      "This Control Plane has no reviewed native runtime pin for this host. Use a trusted release with native runtime support."
    );
  return selected;
}

export const validateNativeRuntimeCatalog = (
  value: unknown
): z.infer<typeof catalog> => {
  const parsed = catalog.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `Invalid compiled native runtime catalog: ${parsed.error.message}`
    );
  return parsed.data;
};

export const getNativeRuntimeCatalog = (): NativeRuntimeCatalog => {
  if (productionNativeRuntimeCatalog === null)
    throw new Error(
      "This Control Plane has no reviewed native runtime pin. Use a trusted release with native runtime support."
    );
  return selectNativeRuntimeCatalog(
    productionNativeRuntimeCatalog,
    process.platform,
    process.arch
  );
};
