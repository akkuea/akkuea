import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as prettier from "prettier";

const STELLAR_CLI_VERSION = "30.1.0";
const sharedDir = resolve(import.meta.dir, "..");
const contractsDir = resolve(sharedDir, "../contracts");
const wasmPath = join(
  contractsDir,
  "target/wasm32v1-none/release/rwa_defi_contract.wasm",
);
const targetPath = join(sharedDir, "src/contracts/generated/rwaDefi.ts");

const checkOnly = process.argv.includes("--check");

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited with ${result.status}`,
    );
  }
  return result.stdout;
}

const versionOutput = run("stellar", ["--version"], sharedDir);
if (!versionOutput.startsWith(`stellar ${STELLAR_CLI_VERSION} `)) {
  throw new Error(
    `This script needs stellar CLI ${STELLAR_CLI_VERSION}, found: ${versionOutput.trim()}`,
  );
}

run(
  "cargo",
  [
    "build",
    "--package",
    "rwa-defi-contract",
    "--target",
    "wasm32v1-none",
    "--release",
  ],
  contractsDir,
);

const tempRoot = mkdtempSync(join(tmpdir(), "defi-bindings-"));
const tempDir = join(tempRoot, "rwa-defi");
let generated: string;
try {
  run(
    "stellar",
    [
      "contract",
      "bindings",
      "typescript",
      "--wasm",
      wasmPath,
      "--output-dir",
      tempDir,
      "--overwrite",
    ],
    sharedDir,
  );
  generated = readFileSync(join(tempDir, "src/index.ts"), "utf8");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

// Keep the repository's documented post-processing for generated bindings:
// a single file, type-only imports, no wildcard SDK re-exports, a globalThis
// Buffer guard, and `override` on the ContractClient members.
generated = generated.replace(
  'import { Address } from "@stellar/stellar-sdk";\n',
  "",
);
generated = generated.replace(
  `import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";
`,
  `import {
  AssembledTransaction,
  Client as ContractClient,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
`,
);
generated = generated.replace(
  `if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}`,
  `const browserWindow = globalThis as typeof globalThis & {
  window?: { Buffer?: typeof Buffer };
};

if (browserWindow.window) {
  browserWindow.window.Buffer = browserWindow.window.Buffer || Buffer;
}`,
);
generated = generated.replace(
  "  static async deploy<T = Client>(",
  "  static override async deploy<T = Client>(",
);
generated = generated.replace(
  "  constructor(public readonly options: ContractClientOptions) {",
  "  constructor(public override readonly options: ContractClientOptions) {",
);

const formatted = await prettier.format(generated, { filepath: targetPath });

if (checkOnly) {
  const current = readFileSync(targetPath, "utf8");
  if (current !== formatted) {
    console.error(
      "apps/shared/src/contracts/generated/rwaDefi.ts is out of date with the defi-rwa contract.",
    );
    console.error(
      "Run `bun run generate:defi-bindings` in apps/shared and commit the result.",
    );
    process.exit(1);
  }
  console.log("defi-rwa bindings match the contract.");
} else {
  writeFileSync(targetPath, formatted);
  console.log(`Wrote ${targetPath}`);
}
